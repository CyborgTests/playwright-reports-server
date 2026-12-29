import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { LLM_PROVIDER_TYPES, type LLMProviderType } from '@playwright-reports/shared';
import { createProvider, llmService } from '../index.js';
import type { LLMProviderConfig, SegmentedPrompt } from '../types/index.js';
import { AnthropicProvider } from './anthropic.js';
import { BedrockProvider } from './bedrock.js';
import { CursorProvider } from './cursor.js';
import { OpenAIProvider } from './openai.js';

interface Call {
  method: string;
  redirect: RequestInit['redirect'];
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Replace fetch with a router keyed by "METHOD url"; records every call. */
function mockFetch(routes: Record<string, () => Response>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const url = String(input);
    calls.push({
      method,
      redirect: init.redirect,
      url,
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const handler = routes[`${method} ${url}`];
    return handler ? handler() : json({ error: 'not mocked' }, 404);
  }) as typeof fetch;
  return calls;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function config(provider: LLMProviderType, baseUrl: string, model = 'm'): LLMProviderConfig {
  return {
    provider,
    baseUrl,
    apiKey: 'secret',
    model,
    requestTimeoutMs: 5_000,
    maxRetries: 0,
    retryDelayMs: 0,
  };
}

const okChat = () =>
  json({ model: 'm', choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }] });

const prompt: SegmentedPrompt = {
  segments: [
    { id: 'sys', role: 'system', stable: true, content: 'You are a test analyst.' },
    {
      id: 'u',
      role: 'user',
      stable: false,
      content: 'Why did it fail?',
      images: [{ data: 'aGk=', mediaType: 'image/png' }],
    },
  ],
};

describe('createProvider', () => {
  const expected: Record<LLMProviderType, unknown> = {
    openai: OpenAIProvider,
    anthropic: AnthropicProvider,
    bedrock: BedrockProvider,
    cursor: CursorProvider,
  };

  for (const type of LLM_PROVIDER_TYPES) {
    it(`builds ${type}`, () => {
      const provider = createProvider(config(type, 'https://x'));
      assert.equal(provider.constructor, expected[type]);
    });
  }

  it('throws on an unknown provider instead of falling back to OpenAI', () => {
    assert.throws(
      () => createProvider(config('nope' as LLMProviderType, 'https://x')),
      /Unknown LLM provider: nope/
    );
  });
});

describe('OpenAI-compatible (regression)', () => {
  it('test-connection GETs /models then pings /chat/completions with Bearer only', async () => {
    const base = 'https://openrouter.ai/api/v1';
    const calls = mockFetch({
      [`GET ${base}/models`]: () => json({ data: [{ id: 'm' }] }),
      [`POST ${base}/chat/completions`]: okChat,
    });
    const res = await llmService.testConnection(config('openai', base));
    assert.equal(res.success, true, res.error);
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [`GET ${base}/models`, `POST ${base}/chat/completions`]
    );
    assert.deepEqual(calls[1].body, {
      model: 'm',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      temperature: 0,
    });
    assert.equal(calls[1].headers['api-key'], undefined);
  });
});

describe('Amazon Bedrock Runtime', () => {
  const base = 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1';
  const model = 'openai.gpt-oss-20b-1:0';
  const cfg = config('bedrock', base, model);
  const chat = `POST ${base}/chat/completions`;

  it('never probes /models or starts inference on initialization or discovery', async () => {
    const calls = mockFetch({});
    const provider = createProvider(cfg);
    assert.equal(await provider.validateConfig(), true);
    assert.equal(await provider.getContextWindow(), null);
    assert.deepEqual(await provider.getAvailableModels(), []);
    assert.deepEqual(await llmService.discoverModels(cfg), { success: true, models: [] });
    assert.deepEqual(calls, []);
  });

  it('accepts a one-token length stop with no text on an explicit test', async () => {
    const calls = mockFetch({
      [chat]: () =>
        json({
          choices: [{ message: { role: 'assistant', content: null }, finish_reason: 'length' }],
        }),
    });
    const res = await llmService.testConnection({ ...cfg, baseUrl: `${base}/` });
    assert.equal(res.success, true, res.error);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].redirect, 'error');
    assert.equal(calls[0].headers.Authorization, 'Bearer secret');
    assert.deepEqual(calls[0].body, {
      model,
      messages: [{ role: 'user', content: 'ping' }],
      max_completion_tokens: 1,
    });
  });

  for (const [status, hint] of [
    [401, /key/],
    [403, /permissions/],
    [400, /model ID/],
    [404, /model ID/],
    [429, /429/],
    [200, /invalid/],
  ] as const) {
    it(`rejects HTTP ${status} error bodies without exposing them`, async () => {
      const calls = mockFetch({ [chat]: () => json({ error: { message: 'secret' } }, status) });
      const res = await llmService.testConnection(cfg);
      assert.equal(res.success, false);
      assert.match(res.error ?? '', hint);
      assert.doesNotMatch(res.error ?? '', /secret/);
      assert.equal(calls.length, 1);
    });
  }

  it('rejects invalid configurations before a test or an analysis can send the key', async () => {
    const calls = mockFetch({});
    for (const bad of [
      { apiKey: ' ' },
      { apiKey: 'secret\nvalue' },
      { model: ' ' },
      { baseUrl: base.replace('https:', 'http:') },
      { baseUrl: base.replace('.com/', '.com.example.org/') },
      { baseUrl: base.replace('.com/', '.com@other.example/') },
      { baseUrl: `${base}?other` },
    ]) {
      const input = { ...cfg, ...bad };
      assert.equal((await llmService.testConnection(input)).success, false);
      await assert.rejects(createProvider(input).sendSegmentedMessage(prompt), /Bedrock/);
    }
    assert.deepEqual(calls, []);
  });

  it('requires a real assistant message even for a one-token length stop', async () => {
    for (const message of [[], {}, { role: 'user', content: 'echo' }, { role: 'assistant' }]) {
      mockFetch({ [chat]: () => json({ choices: [{ message, finish_reason: 'length' }] }) });
      assert.equal((await llmService.testConnection(cfg)).success, false);
    }
  });

  it('never logs or exposes the contents of a failed Bedrock analysis', async (t) => {
    const log = t.mock.method(console, 'error', () => undefined);
    for (const status of [400, 401, 403, 429, 500, 200]) {
      mockFetch({ [chat]: () => new Response('private-marker', { status }) });
      await assert.rejects(createProvider(cfg).sendSegmentedMessage(prompt), (error: Error) => {
        assert.doesNotMatch(error.message, /private-marker/);
        return true;
      });
    }
    for (const call of log.mock.calls) {
      assert.doesNotMatch(call.arguments.join(' '), /private-marker/);
    }
  });

  it('rejects incomplete, filtered, tool and echoed user messages as report answers', async () => {
    for (const [role, reason] of [
      ['assistant', 'length'],
      ['assistant', 'content_filter'],
      ['assistant', 'tool_calls'],
      ['assistant', undefined],
      ['user', 'stop'],
    ]) {
      mockFetch({
        [chat]: () =>
          json({ choices: [{ message: { role, content: 'partial' }, finish_reason: reason }] }),
      });
      await assert.rejects(createProvider(cfg).sendSegmentedMessage(prompt), /Bedrock/);
    }
  });

  it('preserves the profile ID, images, token limit, temperature and usage', async () => {
    const profile = 'us.openai.gpt-5.4';
    const calls = mockFetch({
      [chat]: () =>
        json({
          choices: [{ message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 },
        }),
    });
    const result = await llmService.sendViaModel({ ...cfg, model: profile }, prompt, {
      maxTokens: 512,
      temperature: 0.3,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.Authorization, 'Bearer secret');
    assert.equal(calls[0].redirect, 'error');
    assert.deepEqual(calls[0].body, {
      model: profile,
      messages: [
        { role: 'system', content: 'You are a test analyst.' },
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'data:image/png;base64,aGk=' } },
            { type: 'text', text: 'Why did it fail?' },
          ],
        },
      ],
      max_completion_tokens: 512,
      temperature: 0.3,
    });
    assert.equal(result.content, 'answer');
    assert.equal(result.finishReason, 'stop');
    assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 3, totalTokens: 23 });
  });

  it('keeps inline reasoning out of reports, including when the answer is truncated', async () => {
    const provider = createProvider(cfg);
    let content = '<reasoning>one</reasoning>\n<reasoning>two</reasoning>answer <reasoning>';
    mockFetch({
      [chat]: () =>
        json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }),
    });
    assert.equal((await provider.sendSegmentedMessage(prompt)).content, 'answer <reasoning>');
    content = '<reasoning>one</reasoning><reasoning>truncated';
    await assert.rejects(provider.sendSegmentedMessage(prompt), /no answer/);
  });
});

describe('Cursor', () => {
  const api = 'https://api.cursor.com';
  CursorProvider.pollIntervalMs = 0;

  it('discovers models from items[] and does not double /v1', async () => {
    mockFetch({
      [`GET ${api}/v1/models`]: () =>
        json({ items: [{ id: 'auto-smart', displayName: 'Auto' }, { id: 'composer-2.5' }] }),
    });
    const res = await llmService.discoverModels({
      provider: 'cursor',
      baseUrl: `${api}/v1/`,
      apiKey: 'crsr_x',
    });
    assert.equal(res.success, true, res.error);
    assert.deepEqual(res.models, [
      { id: 'auto-smart', name: 'Auto' },
      { id: 'composer-2.5', name: undefined },
    ]);
  });

  it('test-connection checks /v1/me and the model id, never /chat/completions', async () => {
    const calls = mockFetch({
      [`GET ${api}/v1/me`]: () => json({ apiKeyName: 'k', createdAt: '2026-01-01' }),
      [`GET ${api}/v1/models`]: () => json({ items: [{ id: 'auto-smart' }] }),
    });
    const ok = await llmService.testConnection(config('cursor', api, 'auto-smart'));
    assert.equal(ok.success, true, ok.error);
    const bad = await llmService.testConnection(config('cursor', api, 'gpt-nope'));
    assert.equal(bad.success, false);
    assert.ok(calls.every((c) => !c.url.includes('chat/completions')));
  });

  it('fails test-connection closed on 401', async () => {
    mockFetch({ [`GET ${api}/v1/me`]: () => json({ code: 'unauthorized' }, 401) });
    const res = await llmService.testConnection(config('cursor', api, 'auto-smart'));
    assert.equal(res.success, false);
  });

  it('runs a no-repo agent, returns run.result, and deletes the agent', async () => {
    let polls = 0;
    const calls = mockFetch({
      [`POST ${api}/v1/agents`]: () =>
        json(
          { agent: { id: 'bc-1' }, run: { id: 'run-1', agentId: 'bc-1', status: 'CREATING' } },
          201
        ),
      [`GET ${api}/v1/agents/bc-1/runs/run-1`]: () =>
        json(
          ++polls < 2
            ? { id: 'run-1', status: 'RUNNING' }
            : { id: 'run-1', status: 'FINISHED', result: 'Selector changed.' }
        ),
      [`DELETE ${api}/v1/agents/bc-1`]: () => json({ id: 'bc-1' }),
    });

    const res = await createProvider(config('cursor', api, 'auto-smart')).sendSegmentedMessage(
      prompt
    );

    assert.equal(res.content, 'Selector changed.');
    assert.ok(res.usage.inputTokens > 0);
    assert.deepEqual(calls[0].body, {
      prompt: {
        text: 'You are a test analyst.\n\nWhy did it fail?',
        images: [{ data: 'aGk=', mimeType: 'image/png' }],
      },
      model: { id: 'auto-smart' },
    });
    assert.equal(calls[0].headers.Authorization, 'Bearer secret');
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url.replace(api, '')}`),
      [
        'POST /v1/agents',
        'GET /v1/agents/bc-1/runs/run-1',
        'GET /v1/agents/bc-1/runs/run-1',
        'DELETE /v1/agents/bc-1',
      ]
    );
  });

  it('throws when the run ends without FINISHED', async () => {
    mockFetch({
      [`POST ${api}/v1/agents`]: () =>
        json({ agent: { id: 'bc-2' }, run: { id: 'run-2', status: 'ERROR' } }, 201),
    });
    await assert.rejects(
      createProvider(config('cursor', api)).sendSegmentedMessage(prompt),
      /status ERROR/
    );
  });
  it('fails on an HTTP error from POST /v1/agents', async () => {
    mockFetch({ [`POST ${api}/v1/agents`]: () => json({ code: 'unauthorized' }, 401) });
    await assert.rejects(createProvider(config('cursor', api)).sendSegmentedMessage(prompt), {
      code: 'authentication',
    });
  });

  it('throws when the run is FINISHED but has no result', async () => {
    mockFetch({
      [`POST ${api}/v1/agents`]: () =>
        json({ agent: { id: 'bc-3' }, run: { id: 'run-3', status: 'FINISHED' } }, 201),
    });
    await assert.rejects(
      createProvider(config('cursor', api)).sendSegmentedMessage(prompt),
      /status FINISHED and no result/
    );
  });

  it('omits images and model when absent, trims images to 5, sums tokens', async () => {
    const finished = () =>
      json({ agent: { id: 'bc-4' }, run: { id: 'r', status: 'FINISHED', result: 'ok' } }, 201);
    const calls = mockFetch({ [`POST ${api}/v1/agents`]: finished });
    const provider = createProvider(config('cursor', `${api}//`, ''));

    const res = await provider.sendSegmentedMessage({ segments: [prompt.segments[0]] });
    assert.deepEqual(calls[0].body, { prompt: { text: 'You are a test analyst.' } });
    assert.equal(calls[0].url, `${api}/v1/agents`);
    assert.equal(res.model, 'cursor-default');
    assert.equal(res.usage.totalTokens, res.usage.inputTokens + res.usage.outputTokens);

    const img = { data: 'aGk=', mediaType: 'image/png' };
    await provider.sendSegmentedMessage({
      segments: [
        { id: 'u', role: 'user', stable: false, content: 'x', images: Array(6).fill(img) },
      ],
    });
    const body = calls.find((c, i) => i > 0 && c.method === 'POST')?.body as {
      prompt: { images: unknown[] };
    };
    assert.equal(body.prompt.images.length, 5);
  });

  it('checkConnection: empty model is fine, a display name gets the id hint, unknown fails', async () => {
    const calls = mockFetch({
      [`GET ${api}/v1/models`]: () =>
        json({ items: [{ id: 'grok-4.6', displayName: 'Grok 4.6' }] }),
    });
    const check = (model: string) =>
      new CursorProvider(config('cursor', api, model)).checkConnection();
    assert.equal(await check(''), null);
    assert.equal(calls.length, 0);
    assert.equal(await check('grok-4.6'), null);
    assert.match(String(await check('grok 4.6')), /Use the model id "grok-4.6"/);
    assert.match(String(await check('gpt-nope')), /does not list model "gpt-nope"/);
  });

  it('test-connection passes with no model (Cursor picks its default)', async () => {
    mockFetch({
      [`GET ${api}/v1/me`]: () => json({ apiKeyName: 'k' }),
      [`GET ${api}/v1/models`]: () => json({ items: [] }),
    });
    const res = await llmService.testConnection(config('cursor', api, ''));
    assert.equal(res.success, true, res.error);
  });

  it('maps a network failure on send to a network error', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await assert.rejects(createProvider(config('cursor', api)).sendSegmentedMessage(prompt), {
      code: 'network',
      message: /fetch failed/,
    });
  });

  it('skips /v1/models items without a string id', async () => {
    mockFetch({
      [`GET ${api}/v1/models`]: () =>
        json({ items: [{ displayName: 'x' }, { id: 7 }, { id: 'ok' }] }),
    });
    assert.deepEqual(
      (await new CursorProvider(config('cursor', api)).discoverModels()).map((m) => m.id),
      ['ok']
    );
    mockFetch({ [`GET ${api}/v1/models`]: () => json({ items: 'nope' }) });
    assert.deepEqual(await new CursorProvider(config('cursor', api)).discoverModels(), []);
  });

  it('validateConfig returns false on a network error', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    assert.equal(await new CursorProvider(config('cursor', api)).validateConfig(), false);
  });
});
