import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { createClient as CreateClient } from './s3.js';

// env.ts validates process.env once at import; these tests pass an explicit
// config to createClient instead, so only the AWS_* variables the SDK reads
// itself need to be set up here.
let createClient: typeof CreateClient;

const AWS_ENV_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'] as const;
const saved: Partial<Record<(typeof AWS_ENV_KEYS)[number], string>> = {};

const config = (overrides: Partial<Parameters<typeof CreateClient>[0]> = {}) => ({
  S3_ENDPOINT: 's3.us-west-2.amazonaws.com',
  S3_ACCESS_KEY: undefined,
  S3_SECRET_KEY: undefined,
  S3_PORT: undefined,
  S3_REGION: 'us-west-2',
  S3_USE_SSL: true,
  ...overrides,
});

describe('S3 createClient credentials', () => {
  beforeEach(async () => {
    for (const key of AWS_ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.AWS_EC2_METADATA_DISABLED = 'true';
    ({ createClient } = await import('./s3.js'));
  });

  afterEach(() => {
    for (const key of AWS_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('uses the configured static keys when both are set', async () => {
    const client = createClient(config({ S3_ACCESS_KEY: 'AKIASTATIC', S3_SECRET_KEY: 'static' }));
    const credentials = await client.config.credentials();
    assert.equal(credentials.accessKeyId, 'AKIASTATIC');
    assert.equal(credentials.secretAccessKey, 'static');
  });

  it('prefers static keys over AWS_* environment variables', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIAFROMENV';
    process.env.AWS_SECRET_ACCESS_KEY = 'from-env';
    const client = createClient(config({ S3_ACCESS_KEY: 'AKIASTATIC', S3_SECRET_KEY: 'static' }));
    assert.equal((await client.config.credentials()).accessKeyId, 'AKIASTATIC');
  });

  it('falls back to the SDK default credential chain when no keys are set', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIAFROMENV';
    process.env.AWS_SECRET_ACCESS_KEY = 'from-env';
    const client = createClient(config());
    const credentials = await client.config.credentials();
    assert.equal(credentials.accessKeyId, 'AKIAFROMENV');
    assert.equal(credentials.secretAccessKey, 'from-env');
  });

  it('still points at the configured endpoint and region without static keys', async () => {
    const client = createClient(config());
    assert.equal(await client.config.region(), 'us-west-2');
    const endpoint = await client.config.endpoint?.();
    assert.equal(endpoint?.hostname, 's3.us-west-2.amazonaws.com');
    assert.equal(client.config.forcePathStyle, true);
  });

  it('rejects a lone access key or secret key', () => {
    assert.throws(
      () => createClient(config({ S3_ACCESS_KEY: 'AKIA' })),
      /S3_SECRET_KEY is required/
    );
    assert.throws(
      () => createClient(config({ S3_SECRET_KEY: 'secret' })),
      /S3_ACCESS_KEY is required/
    );
  });

  it('still requires an endpoint', () => {
    assert.throws(
      () => createClient(config({ S3_ENDPOINT: undefined })),
      /S3_ENDPOINT is required/
    );
  });
});
