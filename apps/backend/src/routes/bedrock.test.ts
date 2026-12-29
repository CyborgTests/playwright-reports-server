import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import Fastify from 'fastify';

it('tests the saved Bedrock key and never transfers it to another provider', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pwrs-bedrock-'));
  process.env.DATA_FOLDER = dir;
  process.env.API_TOKEN = '';
  const { registerLlmModelsRoutes } = await import('./llmModels.js');
  const { getKysely } = await import('../lib/service/db/kysely.js');
  const { migrateToLatest } = await import('../lib/service/db/migrations/index.js');
  const { closeDatabase } = await import('../lib/service/db/db.js');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    closeDatabase();
    rmSync(dir, { recursive: true });
  });
  await migrateToLatest(getKysely());
  await registerLlmModelsRoutes(app);

  const url = '/api/config/llm-models';
  const baseUrl = 'https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1';
  const model = 'openai.gpt-oss-20b-1:0';
  const payload = { label: 'Test', provider: 'bedrock', baseUrl, model, apiKey: 'test-key' };
  const send = t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    assert.equal(input, `${baseUrl}/chat/completions`);
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer test-key');
    assert.equal(JSON.parse(String(init.body)).model, model);
    return Response.json({
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    });
  });
  const created = await app.inject({ method: 'POST', url, payload });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().apiKey, '********');
  const path = `${url}/${created.json().id}`;
  const update = (body: Record<string, string>) =>
    app.inject({ method: 'PATCH', url: path, payload: body });
  for (const method of ['POST', 'PATCH'] as const) {
    await t.test(`${method} rejects malformed keys before saving`, async () => {
      for (const apiKey of ['invalid key', 'invalid\nkey', 'invalid-π']) {
        const result =
          method === 'POST'
            ? await app.inject({ method, url, payload: { ...payload, apiKey } })
            : await update({ apiKey });
        assert.equal(result.statusCode, 400);
        assert.deepEqual(result.json(), { error: 'Enter a valid Bedrock API key.' });
      }
    });
  }
  const masked = await update({ label: 'Renamed', apiKey: created.json().apiKey });
  assert.equal(masked.statusCode, 200);
  assert.equal(masked.json().apiKey, '********');
  const inherited = await app.inject({
    method: 'POST',
    url,
    payload: { ...payload, apiKey: '********', sourceModelId: created.json().id },
  });
  assert.equal(inherited.statusCode, 201);
  assert.equal(inherited.json().apiKey, '********');
  await t.test('an old probe cannot verify a replacement Bedrock key', async () => {
    const copy = `${url}/${inherited.json().id}`;
    let release!: (value: Response) => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    send.mock.mockImplementationOnce(async () => {
      started();
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    const pending = app.inject({ method: 'POST', url: `${copy}/test-connection` }).then((r) => r);
    await waiting;
    const edited = await app.inject({
      method: 'PATCH',
      url: copy,
      payload: { apiKey: 'replacement' },
    });
    assert.equal(edited.statusCode, 200);
    release(
      Response.json({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      })
    );
    assert.equal((await pending).statusCode, 409);
    const enabled = await app.inject({ method: 'PATCH', url: copy, payload: { enabled: true } });
    assert.equal(enabled.statusCode, 400);
  });
  send.mock.resetCalls();
  assert.equal((await update({ baseUrl: 'https://example.org/v1' })).statusCode, 400);
  assert.equal(send.mock.callCount(), 0);
  const tested = await app.inject({ method: 'POST', url: `${path}/test-connection` });
  assert.equal(tested.json().success, true);
  assert.equal(send.mock.callCount(), 1);
  const switched = await update({ provider: 'openai', baseUrl: 'https://example.org/v1' });
  assert.equal(switched.json().apiKey, '');
  assert.equal(switched.json().lastTestedAt, undefined);
  assert.equal((await update({ provider: 'bedrock', baseUrl })).statusCode, 400);
});
