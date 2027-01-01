import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import fastifyMultipart from '@fastify/multipart';
import fastifyResponseValidation from '@fastify/response-validation';
import { LLM_PROVIDER_TYPES } from '@playwright-reports/shared';
import addFormats from 'ajv-formats';
import Fastify, { type FastifyInstance } from 'fastify';

// The data folder is resolved from the working directory on import.
const originalCwd = process.cwd();
const dir = mkdtempSync(path.join(tmpdir(), 'request-schemas-'));

describe('request schemas', () => {
  let fastify: FastifyInstance;

  before(async () => {
    process.chdir(dir);
    process.env.API_TOKEN = '';
    const { registerApiRoutes } = await import('./index.js');
    const { initStorage } = await import('../lib/storage/index.js');
    await initStorage();
    const { getKysely } = await import('../lib/service/db/kysely.js');
    const { migrateToLatest } = await import('../lib/service/db/migrations/index.js');
    await migrateToLatest(getKysely());
    fastify = Fastify({ logger: false });
    await fastify.register(fastifyResponseValidation, {
      ajv: { plugins: [addFormats], strict: false },
    });
    await fastify.register(fastifyMultipart);
    await registerApiRoutes(fastify);
  });

  after(async () => {
    await fastify.close();
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  const multipartRoutes = [
    ['PUT', '/api/result/upload', /No file received/],
    ['POST', '/api/report/upload', /No file uploaded/],
    ['PATCH', '/api/config', /failed to parse header links/],
  ] as const;

  for (const [method, url, error] of multipartRoutes) {
    it(`${method} ${url} lets multipart requests reach the handler`, async () => {
      const form = new FormData();
      form.append('headerLinks', '{');
      const request = new Request('http://localhost', { method: 'POST', body: form });
      const response = await fastify.inject({
        method,
        url,
        headers: { 'content-type': request.headers.get('content-type') ?? '' },
        payload: Buffer.from(await request.arrayBuffer()),
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, error);
    });
  }

  it('returns cleanup cron schedules in the public config response', async () => {
    const response = await fastify.inject('/api/config');
    assert.equal(response.statusCode, 200, response.body);
    const { cron } = response.json();
    assert.equal(typeof cron.reportExpireCronSchedule, 'string');
    assert.equal(typeof cron.resultExpireCronSchedule, 'string');
  });

  for (const provider of LLM_PROVIDER_TYPES) {
    it(`returns models of provider ${provider}`, async () => {
      // Bedrock only accepts its own runtime URL.
      const baseUrl =
        provider === 'bedrock'
          ? 'https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1'
          : 'https://example.com';
      const created = await fastify.inject({
        method: 'POST',
        url: '/api/config/llm-models',
        payload: { label: provider, provider, baseUrl, model: 'm', apiKey: 'key' },
      });
      assert.equal(created.statusCode, 201, created.body);
      assert.equal(created.json().provider, provider);
    });
  }

  it('lists queued LLM tasks', async () => {
    const { llmTasksDb } = await import('../lib/service/db/index.js');
    const task = llmTasksDb.createTask('project_summary', { project: 'p' });
    const response = await fastify.inject('/api/llm/tasks');
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().data[0].id, task.id);
    assert.equal(response.json().data[0].childCount, 0);
  });

  const invalidRequests = [
    ['GET', '/api/analytics/run-health?limit=501', undefined],
    ['GET', '/api/test/some-test/runs?limit=0', undefined],
    ['POST', '/api/cli/project/p/summary', { summary: 1 }],
  ] as const;

  for (const [method, url, payload] of invalidRequests) {
    it(`${method} ${url} answers 400 to invalid input`, async () => {
      const response = await fastify.inject({ method, url, ...(payload && { payload }) });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(response.json().success, false);
    });
  }

  it('keeps field-level issues on invalid quality dashboards', async () => {
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/quality/dashboards',
      payload: {},
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error, 'Invalid input');
    assert.ok(response.json().issues.length > 0);
  });
});
