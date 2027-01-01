import { join, resolve } from 'node:path';
import fastifyCompress from '@fastify/compress';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import fastifyResponseValidation from '@fastify/response-validation';
import fastifyStatic from '@fastify/static';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import addFormats from 'ajv-formats';
import Fastify from 'fastify';
import { env } from './config/env.js';
import { SESSION_COOKIE } from './lib/auth/resolve.js';
import { llmAnalysisQueue } from './lib/llm/queue/index.js';
import { documentApiRoute, openApiComponents } from './lib/openapi.js';
import { lifecycle } from './lib/service/lifecycle.js';
import { closeAllSseStreams } from './lib/sse.js';
import { perFileStepSchema } from './routes/cli.js';
import { registerAllApiRoutes } from './routes/index.js';
import { qualityNodeSnapshotSchema } from './routes/quality.js';
import { APP_VERSION } from './version.js';

const logByEnv = {
  dev: {
    transport: {
      target: 'pino-pretty',
      options: {
        translateTime: 'HH:MM:ss Z',
        ignore: 'pid,hostname',
      },
    },
  },
  prod: {
    level: process.env.LOG_LEVEL || 'info',
  },
};

function resolveCorsOrigin(): false | string[] {
  const configured = process.env.CORS_ORIGIN?.trim();
  if (!configured) return false;
  return configured
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

async function start() {
  const fastify = Fastify({
    logger: logByEnv[env.isDev ? 'dev' : 'prod'],
    bodyLimit: 4294967294, // ~4GB, effectively unlimited
  });

  await fastify.register(fastifyResponseValidation, {
    ajv: {
      plugins: [addFormats],
      removeAdditional: false,
      strict: false,
      useDefaults: false,
    },
  });

  await fastify.register(fastifySwagger, {
    openapi: {
      info: {
        title: 'Playwright Reports Server API',
        version: APP_VERSION,
      },
      tags: [
        { name: 'Administration', description: 'Administrative server operations' },
        { name: 'API Keys', description: 'API key management' },
        { name: 'Authentication', description: 'Authentication and account sessions' },
        { name: 'Audit', description: 'Audit event history' },
        { name: 'CLI', description: 'Endpoints consumed by the command-line client' },
        { name: 'Configuration', description: 'Server and integration configuration' },
        { name: 'Events', description: 'Server-sent events' },
        { name: 'Invites', description: 'User invitation management' },
        { name: 'LLM', description: 'LLM analysis, tasks, and feedback' },
        { name: 'Notifications', description: 'Notification configuration and delivery history' },
        { name: 'Quality', description: 'Quality dashboards and project health' },
        { name: 'Report content', description: 'Access to generated report files' },
        { name: 'Tests', description: 'Test inventory and run history' },
        { name: 'Reports', description: 'Playwright report history and metadata' },
        { name: 'Results', description: 'Uploaded Playwright result archives' },
        { name: 'Analytics', description: 'Report, test-run, and failure analytics' },
        { name: 'Server', description: 'Server health and information' },
        { name: 'Static assets', description: 'Public static and branding assets' },
        { name: 'Users', description: 'User account management' },
      ],
      components: {
        schemas: openApiComponents({
          PerFileStep: perFileStepSchema,
          QualityNodeSnapshot: qualityNodeSnapshotSchema,
        }),
        securitySchemes: {
          sessionCookie: {
            type: 'apiKey',
            in: 'cookie',
            name: SESSION_COOKIE,
          },
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
          },
        },
      },
    },
    transform: documentApiRoute,
    hideUntagged: true,
  });
  await fastify.register(fastifySwaggerUi, { routePrefix: '/documentation' });

  await fastify.register(fastifyCompress, { global: true, threshold: 1024 });

  const corsOrigin = resolveCorsOrigin();
  console.log(
    corsOrigin === false
      ? '[server] CORS: same-origin only (set CORS_ORIGIN to allow cross-origin clients)'
      : `[server] CORS: allowing origins ${corsOrigin.join(', ')}`
  );
  await fastify.register(fastifyCors, {
    origin: corsOrigin,
    credentials: true,
  });

  await fastify.register(fastifyCookie, {
    secret: env.AUTH_SECRET || 'playwright-reports-server-default-dev-key',
  });

  await fastify.register(fastifyMultipart, {
    limits: {
      // 0 disables the file-size limit entirely.
      fileSize: 0,
      files: 1,
    },
    attachFieldsToBody: false,
  });

  await registerAllApiRoutes(fastify);

  if (process.env.NODE_ENV === 'production') {
    const frontendDistPath = resolve(
      process.env.FRONTEND_DIST || join(process.cwd(), '..', '..', 'apps', 'frontend', 'dist')
    );

    await fastify.register(fastifyStatic, {
      root: frontendDistPath,
      decorateReply: true,
    });

    // add cache header for assets
    fastify.addHook('onSend', async (request, reply) => {
      if (request.url.startsWith('/assets/')) {
        reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      }
    });

    // SPA fallback: serve index.html for any non-/api, non-/data path so the React router can take over.
    fastify.setNotFoundHandler(async (request, reply) => {
      if (!request.url.startsWith('/api') && !request.url.startsWith('/data')) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not Found' });
    });
  }

  console.log('[server] Initializing databases and services...');
  await lifecycle.initialize();
  llmAnalysisQueue.start();
  console.log('[server] Initialization complete');

  const closeGracefully = async (signal: string) => {
    fastify.log.info(`Received signal to terminate: ${signal}`);
    llmAnalysisQueue.stop();
    await lifecycle.cleanup();
    closeAllSseStreams();
    await fastify.close();
    process.exit(0);
  };

  process.on('SIGINT', () => closeGracefully('SIGINT'));
  process.on('SIGTERM', () => closeGracefully('SIGTERM'));

  try {
    await fastify.listen({ port: env.PORT, host: env.HOST });
    fastify.log.info(`Server listening on http://${env.HOST}:${env.PORT}`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}

await start();
