import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { githubSyncConfigService } from '../lib/githubSync/configService.js';
import { githubSyncCron } from '../lib/githubSync/cronManager.js';
import { githubSyncEvents } from '../lib/githubSync/events.js';
import { hasActiveRun, isRunning, runSync, stopSync } from '../lib/githubSync/syncService.js';
import { pageResponse, parsePageQuery } from '../lib/pagination.js';
import { CronService } from '../lib/service/cron.js';
import { openSseStream } from '../lib/sse.js';
import { authorize } from './auth.js';

const ConfigBodySchema = z.object({
  name: z.string().min(1, 'name is required'),
  enabled: z.boolean().optional(),
  repo: z
    .string()
    .min(1)
    .regex(/^[^\s/]+\/[^\s/]+$/, 'repo must be in "owner/name" format'),
  workflow: z.string().min(1, 'workflow is required'),
  token: z.string().optional(),
  startDate: z
    .string()
    .regex(
      /^\d{4}-\d{2}-\d{2}/,
      'startDate must be an ISO date or datetime (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)'
    ),
  artifactPattern: z.string().min(1, 'artifactPattern is required'),
  projectTemplate: z.string().min(1, 'projectTemplate is required'),
  titleTemplate: z.string().optional(),
  cronSchedule: z.string().min(1, 'cronSchedule is required'),
});

const UpdateBodySchema = ConfigBodySchema.partial();
const EnabledBodySchema = z.object({ enabled: z.boolean() });
const SyncParamsSchema = z.object({ id: z.string().min(1) });
const RunsQuerySchema = z.looseObject({
  page: z.string().optional(),
  limit: z.string().optional(),
  includeEmpty: z.string().optional(),
});
const DeleteQuerySchema = z.looseObject({ clearState: z.string().optional() });

const syncErrorResponse = {
  type: 'object',
  required: ['error'],
  properties: { error: { type: 'string' } },
} as const;
const syncNotFoundResponse = {
  type: 'object',
  required: ['success', 'error'],
  properties: { success: { type: 'boolean', const: false }, error: { type: 'string' } },
} as const;
const syncRunResponse = {
  type: 'object',
  required: [
    'id',
    'syncConfigId',
    'status',
    'trigger',
    'startedAt',
    'uploaded',
    'skipped',
    'failed',
  ],
  properties: {
    id: { type: 'string' },
    syncConfigId: { type: 'string' },
    status: { type: 'string', enum: ['running', 'success', 'partial', 'failed', 'cancelled'] },
    trigger: { type: 'string', enum: ['cron', 'manual'] },
    startedAt: { type: 'string' },
    finishedAt: { type: 'string' },
    uploaded: { type: 'integer' },
    skipped: { type: 'integer' },
    failed: { type: 'integer' },
    message: { type: 'string' },
  },
} as const;
const syncConfigResponse = {
  type: 'object',
  required: [
    'id',
    'name',
    'enabled',
    'repo',
    'workflow',
    'tokenSet',
    'startDate',
    'artifactPattern',
    'projectTemplate',
    'titleTemplate',
    'cronSchedule',
    'createdAt',
    'updatedAt',
  ],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    enabled: { type: 'boolean' },
    repo: { type: 'string' },
    workflow: { type: 'string' },
    tokenSet: { type: 'boolean' },
    startDate: { type: 'string' },
    artifactPattern: { type: 'string' },
    projectTemplate: { type: 'string' },
    titleTemplate: { type: 'string' },
    cronSchedule: { type: 'string' },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
} as const;
const syncStatusResponse = {
  type: 'object',
  required: [
    'configId',
    'isRunning',
    'syncedArtifacts',
    'pendingArtifacts',
    'abandonedArtifacts',
    'consecutiveFailures',
  ],
  properties: {
    configId: { type: 'string' },
    isRunning: { type: 'boolean' },
    lastRun: syncRunResponse,
    nextRun: { type: 'string' },
    syncedArtifacts: { type: 'integer' },
    pendingArtifacts: { type: 'integer' },
    abandonedArtifacts: { type: 'integer' },
    consecutiveFailures: { type: 'integer' },
    failingSince: { type: 'string' },
    progress: {
      type: 'object',
      required: ['phase', 'total', 'current', 'uploaded', 'failed', 'skipped', 'startedAt'],
      properties: {
        phase: { type: 'string', enum: ['scanning', 'downloading', 'uploading'] },
        total: { type: 'integer' },
        current: { type: 'integer' },
        download: {
          type: 'object',
          required: ['artifact', 'done', 'total'],
          properties: {
            artifact: { type: 'string' },
            done: { type: 'integer' },
            total: { type: 'integer' },
          },
        },
        upload: {
          type: 'object',
          required: ['artifact', 'done', 'total'],
          properties: {
            artifact: { type: 'string' },
            done: { type: 'integer' },
            total: { type: 'integer' },
          },
        },
        uploaded: { type: 'integer' },
        failed: { type: 'integer' },
        skipped: { type: 'integer' },
        startedAt: { type: 'string' },
      },
    },
  },
} as const;

const pageResponseSchema = (items: object) => ({
  type: 'object',
  required: ['data', 'pagination'],
  properties: {
    data: { type: 'array', items },
    pagination: {
      type: 'object',
      required: ['page', 'limit', 'total', 'totalPages', 'hasMore'],
      properties: {
        page: { type: 'integer' },
        limit: { type: 'integer' },
        total: { type: 'integer' },
        totalPages: { type: 'integer' },
        hasMore: { type: 'boolean' },
      },
    },
  },
});

function validateRuntime(body: z.infer<typeof ConfigBodySchema>): string | undefined {
  try {
    new RegExp(body.artifactPattern);
  } catch (e) {
    return `artifactPattern is not a valid regex: ${e instanceof Error ? e.message : String(e)}`;
  }
  const cronCheck = CronService.validateExpression(body.cronSchedule);
  if (!cronCheck.valid) return `cronSchedule is invalid: ${cronCheck.error}`;
  if (Number.isNaN(Date.parse(body.startDate))) return 'startDate is not a valid date';
  return undefined;
}

export async function registerGithubSyncRoutes(fastify: FastifyInstance) {
  await fastify.register(async (fastify) => {
    fastify.addHook('preHandler', authorize(CAPABILITIES.view));
    // Editing sync configs is admin-only; viewing and running/stopping a sync are
    // operational actions allowed for any user.
    const cfgGuard = { preHandler: authorize(CAPABILITIES.configGithubSync) };
    const runGuard = { preHandler: authorize(CAPABILITIES.runGithubSync) };

    fastify.get(
      '/api/config/github-sync',
      {
        schema: {
          response: {
            200: {
              type: 'array',
              items: {
                ...syncConfigResponse,
                properties: {
                  ...syncConfigResponse.properties,
                  status: syncStatusResponse,
                },
                required: [...syncConfigResponse.required, 'status'],
              },
            },
          },
        },
      },
      async () => {
        return githubSyncConfigService.listWithStatus((id) => githubSyncCron.nextRun(id));
      }
    );

    fastify.get(
      '/api/config/github-sync/events',
      {
        schema: { response: { 200: { type: 'string' } } },
      },
      async (request, reply) => {
        // Custom cadence: poll every 1s while a sync is running, otherwise a
        // 30s comment heartbeat - so the helper's fixed keepalive is opted out.
        const stream = openSseStream(fastify, request, reply, 'github-sync events', {
          keepaliveMs: null,
        });
        const onChange = () => stream.event('changed', {});

        let idleTicks = 0;
        const tick = setInterval(() => {
          if (stream.closed) return;
          if (hasActiveRun()) {
            idleTicks = 0;
            stream.event('changed', {});
          } else if (++idleTicks >= 30) {
            idleTicks = 0;
            stream.write(': keepalive\n\n');
          }
        }, 1_000);

        stream.onClose(() => {
          clearInterval(tick);
          githubSyncEvents.off('changed', onChange);
        });

        if (!stream.event('changed', {})) return;
        githubSyncEvents.on('changed', onChange);
      }
    );

    fastify.post(
      '/api/config/github-sync',
      {
        ...cfgGuard,
        schema: {
          body: z.toJSONSchema(ConfigBodySchema, { target: 'openapi-3.0', io: 'input' }),
          response: { 200: syncConfigResponse, 400: syncErrorResponse },
        },
      },
      async (request, reply) => {
        const parsed = ConfigBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid' });
        }
        const runtimeError = validateRuntime(parsed.data);
        if (runtimeError) return reply.status(400).send({ error: runtimeError });

        const cfg = githubSyncConfigService.create(parsed.data);
        githubSyncCron.scheduleIfEnabled(cfg.id);
        return cfg;
      }
    );

    fastify.patch<{ Params: { id: string } }>(
      '/api/config/github-sync/:id',
      {
        ...cfgGuard,
        schema: {
          params: z.toJSONSchema(SyncParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          body: z.toJSONSchema(UpdateBodySchema, { target: 'openapi-3.0', io: 'input' }),
          response: { 200: syncConfigResponse, 400: syncErrorResponse, 404: syncErrorResponse },
        },
      },
      async (request, reply) => {
        const parsed = UpdateBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid' });
        }
        if (parsed.data.artifactPattern !== undefined) {
          try {
            new RegExp(parsed.data.artifactPattern);
          } catch (e) {
            return reply.status(400).send({
              error: `artifactPattern is not a valid regex: ${e instanceof Error ? e.message : String(e)}`,
            });
          }
        }
        if (parsed.data.cronSchedule !== undefined) {
          const cronCheck = CronService.validateExpression(parsed.data.cronSchedule);
          if (!cronCheck.valid) {
            return reply.status(400).send({ error: `cronSchedule is invalid: ${cronCheck.error}` });
          }
        }
        if (
          parsed.data.startDate !== undefined &&
          Number.isNaN(Date.parse(parsed.data.startDate))
        ) {
          return reply.status(400).send({ error: 'startDate is not a valid date' });
        }

        const cfg = githubSyncConfigService.update(request.params.id, parsed.data);
        if (!cfg) return reply.status(404).send({ error: 'sync config not found' });
        githubSyncCron.scheduleIfEnabled(cfg.id);
        return cfg;
      }
    );

    fastify.patch<{ Params: { id: string } }>(
      '/api/config/github-sync/:id/enabled',
      {
        ...cfgGuard,
        schema: {
          params: z.toJSONSchema(SyncParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          body: z.toJSONSchema(EnabledBodySchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['id', 'enabled'],
              properties: { id: { type: 'string' }, enabled: { type: 'boolean' } },
            },
            400: syncErrorResponse,
            404: syncErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const parsed = EnabledBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({ error: 'enabled must be boolean' });
        }
        const ok = githubSyncConfigService.setEnabled(request.params.id, parsed.data.enabled);
        if (!ok) return reply.status(404).send({ error: 'sync config not found' });
        githubSyncCron.scheduleIfEnabled(request.params.id);
        return { id: request.params.id, enabled: parsed.data.enabled };
      }
    );

    fastify.delete<{ Params: { id: string }; Querystring: { clearState?: string } }>(
      '/api/config/github-sync/:id',
      {
        ...cfgGuard,
        schema: {
          params: z.toJSONSchema(SyncParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          querystring: z.toJSONSchema(DeleteQuerySchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['id', 'clearState'],
              properties: { id: { type: 'string' }, clearState: { type: 'boolean' } },
            },
            400: syncErrorResponse,
            404: syncErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const clearState = request.query.clearState === 'true';
        if (isRunning(request.params.id)) {
          stopSync(request.params.id);
        }
        githubSyncCron.unschedule(request.params.id);
        const ok = githubSyncConfigService.delete(request.params.id, { clearState });
        if (!ok) return reply.status(404).send({ error: 'sync config not found' });
        return { id: request.params.id, clearState };
      }
    );

    fastify.post<{ Params: { id: string } }>(
      '/api/config/github-sync/:id/run',
      {
        ...runGuard,
        schema: {
          params: z.toJSONSchema(SyncParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['status', 'id'],
              properties: { status: { type: 'string', const: 'started' }, id: { type: 'string' } },
            },
            400: syncErrorResponse,
            404: syncErrorResponse,
            409: syncErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const cfg = githubSyncConfigService.getResolved(request.params.id);
        if (!cfg) return reply.status(404).send({ error: 'sync config not found' });
        if (isRunning(cfg.id)) {
          return reply.status(409).send({ error: 'sync already running' });
        }
        runSync(cfg, 'manual').catch((err) => {
          console.error(`[github-sync] manual run for ${cfg.name} crashed:`, err);
        });
        return { status: 'started', id: cfg.id };
      }
    );

    fastify.get<{
      Params: { id: string };
      Querystring: { page?: string; limit?: string; includeEmpty?: string };
    }>(
      '/api/config/github-sync/:id/runs',
      {
        schema: {
          params: z.toJSONSchema(SyncParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          querystring: z.toJSONSchema(RunsQuerySchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: pageResponseSchema(syncRunResponse),
            400: syncErrorResponse,
            404: syncNotFoundResponse,
          },
        },
      },
      async (request, reply) => {
        if (!githubSyncConfigService.get(request.params.id)) {
          return reply.status(404).send({ success: false, error: 'sync config not found' });
        }
        const { page, limit, offset } = parsePageQuery(request.query);
        const { runs, total } = githubSyncConfigService.listRuns(request.params.id, {
          limit,
          offset,
          includeEmpty: request.query.includeEmpty === 'true',
        });
        return pageResponse(runs, total, page, limit);
      }
    );

    fastify.get<{ Params: { id: string } }>(
      '/api/config/github-sync/:id/failures',
      {
        schema: {
          params: z.toJSONSchema(SyncParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'array',
              items: {
                type: 'object',
                required: [
                  'artifactId',
                  'runId',
                  'artifactName',
                  'phase',
                  'attempts',
                  'lastAttemptAt',
                ],
                properties: {
                  artifactId: { type: 'string' },
                  runId: { type: 'string' },
                  artifactName: { type: 'string' },
                  runDate: { type: 'string' },
                  phase: { type: 'string', enum: ['download', 'upload'] },
                  attempts: { type: 'integer' },
                  lastError: { type: 'string' },
                  lastAttemptAt: { type: 'string' },
                  abandonedReason: { type: 'string', const: 'expired' },
                },
              },
            },
            400: syncErrorResponse,
            404: syncNotFoundResponse,
          },
        },
      },
      async (request, reply) => {
        if (!githubSyncConfigService.get(request.params.id)) {
          return reply.status(404).send({ success: false, error: 'sync config not found' });
        }
        return githubSyncConfigService.listFailedArtifacts(request.params.id);
      }
    );

    fastify.post<{ Params: { id: string } }>(
      '/api/config/github-sync/:id/rescan',
      {
        ...runGuard,
        schema: {
          params: z.toJSONSchema(SyncParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['status', 'id', 'fullScan'],
              properties: {
                status: { type: 'string', const: 'started' },
                id: { type: 'string' },
                fullScan: { type: 'boolean', const: true },
              },
            },
            400: syncErrorResponse,
            404: syncNotFoundResponse,
            409: syncNotFoundResponse,
          },
        },
      },
      async (request, reply) => {
        const cfg = githubSyncConfigService.getResolved(request.params.id);
        if (!cfg) return reply.status(404).send({ success: false, error: 'sync config not found' });
        if (isRunning(cfg.id)) {
          return reply.status(409).send({ success: false, error: 'sync already running' });
        }
        runSync(cfg, 'manual', { fullScan: true }).catch((err) => {
          console.error(`[github-sync] rescan for ${cfg.name} crashed:`, err);
        });
        return { status: 'started', id: cfg.id, fullScan: true };
      }
    );

    fastify.post<{ Params: { id: string } }>(
      '/api/config/github-sync/:id/stop',
      {
        ...runGuard,
        schema: {
          params: z.toJSONSchema(SyncParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['id', 'stopped'],
              properties: { id: { type: 'string' }, stopped: { type: 'boolean' } },
            },
            400: syncErrorResponse,
            404: syncErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const cfg = githubSyncConfigService.get(request.params.id);
        if (!cfg) return reply.status(404).send({ error: 'sync config not found' });
        const stopped = stopSync(cfg.id);
        return { id: cfg.id, stopped };
      }
    );
  });
}
