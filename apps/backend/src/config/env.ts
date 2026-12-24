import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STORAGE_TYPES } from '@playwright-reports/shared';
import { config } from 'dotenv';
import { bool, cleanEnv, num, str } from 'envalid';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

const envPaths = [
  join(__dirname, '../../../../.env'), //backend dist folder
  join(process.cwd(), '.env'), // working directory
  '/app/.env', // app root in Docker
];

for (const envPath of envPaths) {
  const { error } = config({ path: envPath });
  if (!error) break;
}

export const env = cleanEnv(process.env, {
  PORT: num({ desc: 'Port to run the server on', default: 3001 }),
  HOST: str({ desc: 'Host to run the server on', default: '0.0.0.0' }),
  API_BASE_PATH: str({ desc: 'Base path for the API', default: '' }),
  API_TOKEN: str({ desc: 'API token for authorization', default: undefined }),
  UI_AUTH_EXPIRE_HOURS: str({
    desc: 'Idle session lifetime in hours (sliding; bounded by a 30-day absolute cap)',
    default: '12',
  }),
  AUTH_SECRET: str({
    desc: 'Encryption key for stored secrets. Set a stable value in production.',
    default: undefined,
  }),
  COOKIE_SECURE: bool({
    desc: 'Set the Secure flag on auth cookies. Default true; set false only for LAN/HTTP deployments.',
    default: true,
  }),
  ROOT_USERNAME: str({
    desc: 'Emergency admin username (recovery only). Enables root login when set with ROOT_PASSWORD.',
    default: undefined,
  }),
  ROOT_PASSWORD: str({
    desc: 'Emergency admin password (recovery only).',
    default: undefined,
  }),
  DATA_STORAGE: str({
    desc: 'Where to store data',
    default: 'fs',
    choices: Object.values(STORAGE_TYPES),
  }),
  FAILURE_CLUSTER_WINDOW_DAYS: num({
    desc: 'Default lookback window (days) for failure clustering when no explicit date range is given',
    default: 90,
  }),
  STORAGE_GUARD_EMERGENCY_CLEANUP: bool({
    desc: 'Let a boot blocked by a full data volume remove old traces even when the storage guard is disabled',
    default: false,
  }),
  // s3
  S3_ENDPOINT: str({ desc: 'S3 endpoint', default: undefined }),
  S3_ACCESS_KEY: str({
    desc: 'S3 access key. Optional: leave it and S3_SECRET_KEY unset to use the AWS default credential chain (e.g. IRSA, instance role, AWS_* env vars).',
    default: undefined,
  }),
  S3_SECRET_KEY: str({
    desc: 'S3 secret key. Set together with S3_ACCESS_KEY, or leave both unset.',
    default: undefined,
  }),
  S3_PORT: num({ desc: 'S3 port', default: undefined }),
  S3_REGION: str({ desc: 'S3 region', default: undefined }),
  S3_USE_SSL: bool({
    desc: 'Whether to use HTTPS when talking to the S3 endpoint. Set to false for local MinIO over plain HTTP.',
    default: true,
  }),
  S3_BUCKET: str({ desc: 'S3 bucket', default: 'playwright-reports-server' }),
  S3_BATCH_SIZE: num({ desc: 'S3 batch size', default: 10 }),
  S3_MULTIPART_CHUNK_SIZE_MB: num({
    desc: 'S3 multipart upload chunk size in MB',
    default: 25,
  }),
  // azure blob storage
  AZURE_ACCOUNT_NAME: str({ desc: 'Azure Storage account name', default: undefined }),
  AZURE_ACCOUNT_KEY: str({ desc: 'Azure Storage account key', default: undefined }),
  AZURE_CONTAINER: str({
    desc: 'Azure Storage container name',
    default: 'playwright-reports-server',
  }),
  AZURE_BATCH_SIZE: num({ desc: 'Azure batch size', default: 10 }),
});
