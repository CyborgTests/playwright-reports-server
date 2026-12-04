import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isAwsS3Endpoint, resolveStaticS3Credentials } from './s3Credentials.js';

describe('resolveStaticS3Credentials', () => {
  it('returns the static keys when both are set', () => {
    assert.deepEqual(resolveStaticS3Credentials('AKIA', 'secret'), {
      accessKeyId: 'AKIA',
      secretAccessKey: 'secret',
    });
  });

  it('returns undefined when neither is set, so the SDK default chain is used', () => {
    assert.equal(resolveStaticS3Credentials(undefined, undefined), undefined);
  });

  it('treats empty strings as unset', () => {
    assert.equal(resolveStaticS3Credentials('', ''), undefined);
  });

  it('rejects a lone access key', () => {
    assert.throws(() => resolveStaticS3Credentials('AKIA', undefined), /S3_SECRET_KEY is required/);
    assert.throws(() => resolveStaticS3Credentials('AKIA', ''), /S3_SECRET_KEY is required/);
  });

  it('rejects a lone secret key', () => {
    assert.throws(
      () => resolveStaticS3Credentials(undefined, 'secret'),
      /S3_ACCESS_KEY is required/
    );
    assert.throws(() => resolveStaticS3Credentials('', 'secret'), /S3_ACCESS_KEY is required/);
  });
});

describe('isAwsS3Endpoint', () => {
  it('matches the standard AWS S3 hosts, with or without a scheme', () => {
    for (const endpoint of [
      's3.amazonaws.com',
      's3.us-west-2.amazonaws.com',
      's3-us-west-2.amazonaws.com',
      's3.cn-north-1.amazonaws.com.cn',
      'https://s3.us-west-2.amazonaws.com',
      'https://S3.US-WEST-2.AMAZONAWS.COM/',
    ]) {
      assert.equal(isAwsS3Endpoint(endpoint), true, endpoint);
    }
  });

  it('does not match S3-compatible services', () => {
    for (const endpoint of [
      'storage.googleapis.com',
      'minio.internal',
      'localhost',
      'play.min.io',
      'abc123.r2.cloudflarestorage.com',
      'http://127.0.0.1',
    ]) {
      assert.equal(isAwsS3Endpoint(endpoint), false, endpoint);
    }
  });

  it('does not match look-alike hosts', () => {
    for (const endpoint of [
      's3.amazonaws.com.evil.example',
      'evil.example/s3.amazonaws.com',
      'my-s3.amazonaws.com',
      'bucket.s3.us-west-2.amazonaws.com',
    ]) {
      assert.equal(isAwsS3Endpoint(endpoint), false, endpoint);
    }
  });

  it('keeps explicit dual-stack and FIPS endpoints, which the SDK would not pick by default', () => {
    assert.equal(isAwsS3Endpoint('s3.dualstack.us-west-2.amazonaws.com'), false);
    assert.equal(isAwsS3Endpoint('s3-fips.us-west-2.amazonaws.com'), false);
  });

  it('does not match an AWS host on a custom port', () => {
    assert.equal(isAwsS3Endpoint('https://s3.us-west-2.amazonaws.com:8443'), false);
  });

  it('does not throw on unparsable input', () => {
    assert.equal(isAwsS3Endpoint(''), false);
    assert.equal(isAwsS3Endpoint('http://'), false);
  });
});
