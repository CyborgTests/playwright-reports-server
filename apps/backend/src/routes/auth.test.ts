import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import fastifyResponseValidation from '@fastify/response-validation';
import addFormats from 'ajv-formats';
import Fastify, { type FastifyInstance } from 'fastify';

// The data folder is resolved from the working directory on import.
const originalCwd = process.cwd();
const dir = mkdtempSync(path.join(tmpdir(), 'auth-routes-'));

describe('auth request errors', () => {
  let fastify: FastifyInstance;

  before(async () => {
    process.chdir(dir);
    process.env.API_TOKEN = 'server-token';
    const { registerAuthRoutes } = await import('./auth.js');
    const { getKysely } = await import('../lib/service/db/kysely.js');
    const { migrateToLatest } = await import('../lib/service/db/migrations/index.js');
    await migrateToLatest(getKysely());
    fastify = Fastify({ logger: false });
    await fastify.register(fastifyResponseValidation, {
      ajv: { plugins: [addFormats], strict: false },
    });
    await registerAuthRoutes(fastify);
  });

  after(async () => {
    await fastify.close();
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  const valid = { apiToken: 'server-token', username: 'admin', password: 'long-enough' };
  const cases = [
    ['setup', { ...valid, apiToken: '' }, 400, 'Server API token is required', 'apiToken'],
    [
      'setup',
      { ...valid, username: 'a' },
      400,
      'Username must be at least 3 characters',
      'username',
    ],
    [
      'setup',
      { ...valid, password: 'x' },
      400,
      'Password must be at least 8 characters',
      'password',
    ],
    ['setup', { ...valid, apiToken: 'wrong' }, 403, 'Invalid setup token', 'apiToken'],
    [
      'register',
      { ...valid, password: 'x' },
      400,
      'Password must be at least 8 characters',
      undefined,
    ],
    ['signin', { username: '' }, 400, 'Username and password are required', undefined],
  ] as const;

  for (const [route, payload, status, error, field] of cases) {
    it(`${route} answers ${status} "${error}"`, async () => {
      const response = await fastify.inject({ method: 'POST', url: `/api/auth/${route}`, payload });
      assert.equal(response.statusCode, status, response.body);
      assert.deepEqual(response.json(), { success: false, error, ...(field && { field }) });
    });
  }
});
