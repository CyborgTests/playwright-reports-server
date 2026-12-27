import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildS3ReplicaLines, type S3ReplicaOptions } from './litestream.js';

const base: S3ReplicaOptions = {
  bucket: 'reports',
  path: 'litestream',
  region: 'us-west-2',
  endpointUrl: '',
};

const lines = (options: Partial<S3ReplicaOptions>) =>
  buildS3ReplicaLines({ ...base, ...options }).join('\n');

describe('buildS3ReplicaLines', () => {
  it('keeps writing keys and endpoint when static keys are set', () => {
    assert.deepEqual(
      buildS3ReplicaLines({
        ...base,
        endpointUrl: 'https://minio.internal:9000',
        accessKeyId: 'AKIA',
        secretAccessKey: 'secret',
      }),
      [
        '      - url: "s3://reports/litestream/metadata.db"',
        '        access-key-id: "AKIA"',
        '        secret-access-key: "secret"',
        '        region: "us-west-2"',
        '        endpoint: "https://minio.internal:9000"',
        '        force-path-style: true',
        '        sync-interval: 1s',
        '        snapshot-interval: 3h',
        '        retention: 24h',
        '        retention-check-interval: 1h',
      ]
    );
  });

  it('keeps an AWS endpoint when static keys are set (behavior unchanged)', () => {
    const out = lines({
      endpointUrl: 'https://s3.us-west-2.amazonaws.com',
      accessKeyId: 'AKIA',
      secretAccessKey: 'secret',
    });
    assert.match(out, /endpoint: "https:\/\/s3\.us-west-2\.amazonaws\.com"/);
  });

  it('writes no key lines without static keys so Litestream uses its default credential chain', () => {
    const out = lines({ endpointUrl: 'https://minio.internal:9000' });
    assert.doesNotMatch(out, /access-key-id/);
    assert.doesNotMatch(out, /secret-access-key/);
    assert.match(out, /region: "us-west-2"/);
  });

  it('omits the endpoint for AWS S3 without static keys, so STS is not routed to S3', () => {
    for (const endpointUrl of [
      'https://s3.us-west-2.amazonaws.com',
      'https://s3.amazonaws.com',
      's3.us-west-2.amazonaws.com',
    ]) {
      const out = lines({ endpointUrl });
      assert.doesNotMatch(out, /endpoint:/, endpointUrl);
      assert.match(out, /region: "us-west-2"/, endpointUrl);
    }
  });

  it('keeps the endpoint of S3-compatible services without static keys', () => {
    const out = lines({ endpointUrl: 'https://storage.googleapis.com' });
    assert.match(out, /endpoint: "https:\/\/storage\.googleapis\.com"/);
  });

  it('writes no endpoint when none is configured', () => {
    assert.doesNotMatch(lines({ accessKeyId: 'AKIA', secretAccessKey: 'secret' }), /endpoint:/);
  });

  it('rejects a lone access key or secret key', () => {
    assert.throws(() => lines({ accessKeyId: 'AKIA' }), /S3_SECRET_KEY is required/);
    assert.throws(() => lines({ secretAccessKey: 'secret' }), /S3_ACCESS_KEY is required/);
  });

  it('escapes values for YAML', () => {
    const out = lines({ accessKeyId: 'a"b', secretAccessKey: 'c\\d' });
    assert.match(out, /access-key-id: "a\\"b"/);
    assert.match(out, /secret-access-key: "c\\\\d"/);
  });
});
