import type { NotificationsConfig } from '@playwright-reports/shared';
import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  NotificationLogDeleteSchema,
  NotificationLogQuerySchema,
  NotificationsConfigSchema,
  NotificationTestRequestSchema,
} from '../lib/schemas/index.js';
import { notificationLogDb } from '../lib/service/db/index.js';
import { service } from '../lib/service/index.js';
import { notificationScheduler } from '../lib/service/notifications/scheduler.js';
import { maskNotifications, mergeWithStored } from '../lib/service/notifications/secrets.js';
import { sendTest } from '../lib/service/notifications/testSend.js';
import { authorize } from './auth.js';

const EMPTY_NOTIFICATIONS_CONFIG: NotificationsConfig = {
  enabled: false,
  channels: [],
};

const notificationParamsSchema = z.object({ id: z.string().min(1) });
const notificationsConfigRequestSchema = z.toJSONSchema(NotificationsConfigSchema, {
  target: 'openapi-3.0',
  io: 'input',
});
const notificationTestRequestSchema = z.toJSONSchema(NotificationTestRequestSchema, {
  target: 'openapi-3.0',
  io: 'input',
});

function stripSchemaDefaults(schema: unknown): void {
  if (Array.isArray(schema)) {
    schema.forEach(stripSchemaDefaults);
    return;
  }
  if (schema === null || typeof schema !== 'object') return;

  const schemaObject = schema as Record<string, unknown>;
  delete schemaObject.default;
  Object.values(schemaObject).forEach(stripSchemaDefaults);
}

stripSchemaDefaults(notificationsConfigRequestSchema);
stripSchemaDefaults(notificationTestRequestSchema);

const notificationErrorResponse = {
  type: 'object',
  required: ['success', 'error'],
  properties: { success: { type: 'boolean', const: false }, error: { type: 'string' } },
} as const;
const notificationValidationErrorResponse = {
  type: 'object',
  required: ['success', 'error', 'issues'],
  properties: {
    success: { type: 'boolean', const: false },
    error: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['code', 'path', 'message'],
        properties: {
          code: { type: 'string' },
          path: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'integer' }] } },
          message: { type: 'string' },
        },
        additionalProperties: true,
      },
    },
  },
} as const;
const requestValidationErrorResponse = {
  type: 'object',
  required: ['statusCode', 'error', 'message'],
  properties: {
    statusCode: { type: 'integer', const: 400 },
    error: { type: 'string' },
    message: { type: 'string' },
  },
} as const;
const notificationEntryResponse = {
  type: 'object',
  required: [
    'id',
    'channelId',
    'channelType',
    'ruleId',
    'ruleKind',
    'event',
    'condition',
    'status',
    'skipReason',
    'httpStatus',
    'error',
    'attempt',
    'source',
    'createdAt',
  ],
  properties: {
    id: { type: 'string' },
    channelId: { type: 'string' },
    channelType: { type: 'string', enum: ['slack', 'webhook'] },
    ruleId: { type: 'string' },
    ruleKind: { type: 'string', enum: ['event', 'schedule'] },
    event: { type: 'string' },
    condition: { type: 'string' },
    status: { type: 'string', enum: ['success', 'failed', 'skipped'] },
    skipReason: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    httpStatus: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    error: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    attempt: { type: 'integer' },
    source: { type: 'string', enum: ['live', 'test'] },
    createdAt: { type: 'integer' },
  },
} as const;

export async function registerNotificationsRoutes(fastify: FastifyInstance) {
  await fastify.register(async (fastify) => {
    fastify.addHook('preHandler', authorize(CAPABILITIES.view));
    const configGuard = { preHandler: authorize(CAPABILITIES.configNotifications) };
    const testGuard = { preHandler: authorize(CAPABILITIES.testNotifications) };

    fastify.get(
      '/api/config/notifications',
      {
        schema: {
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', const: true },
                data: z.toJSONSchema(NotificationsConfigSchema, {
                  target: 'openapi-3.0',
                  io: 'output',
                }),
              },
            },
          },
        },
      },
      async (_request, reply) => {
        const config = await service.getConfig();
        const notifications: NotificationsConfig =
          config.notifications ?? EMPTY_NOTIFICATIONS_CONFIG;
        return reply.send({ success: true, data: maskNotifications(notifications) });
      }
    );

    fastify.put(
      '/api/config/notifications',
      {
        ...configGuard,
        schema: {
          body: notificationsConfigRequestSchema,
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', const: true },
                data: z.toJSONSchema(NotificationsConfigSchema, {
                  target: 'openapi-3.0',
                  io: 'output',
                }),
              },
            },
            400: { oneOf: [notificationValidationErrorResponse, requestValidationErrorResponse] },
          },
        },
      },
      async (request, reply) => {
        const parsed = NotificationsConfigSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({
            success: false,
            error: 'Invalid notifications config',
            issues: parsed.error.issues,
          });
        }

        const stored = (await service.getConfig()).notifications;
        const merged = mergeWithStored(parsed.data, stored);
        const updated = await service.updateConfig({ notifications: merged });

        try {
          notificationScheduler.reload(updated.notifications);
        } catch (err) {
          request.log.warn(
            `notification scheduler reload failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }

        return reply.send({
          success: true,
          data: maskNotifications(updated.notifications ?? EMPTY_NOTIFICATIONS_CONFIG),
        });
      }
    );

    fastify.get(
      '/api/notifications/log',
      {
        schema: {
          querystring: z.toJSONSchema(NotificationLogQuerySchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', const: true },
                data: {
                  type: 'object',
                  required: ['rows', 'total', 'last24h'],
                  properties: {
                    rows: { type: 'array', items: notificationEntryResponse },
                    total: { type: 'integer' },
                    last24h: {
                      type: 'object',
                      required: ['success', 'failed', 'skipped'],
                      properties: {
                        success: { type: 'integer' },
                        failed: { type: 'integer' },
                        skipped: { type: 'integer' },
                      },
                    },
                  },
                },
              },
            },
            400: { oneOf: [notificationValidationErrorResponse, requestValidationErrorResponse] },
          },
        },
      },
      async (request, reply) => {
        const parsed = NotificationLogQuerySchema.safeParse(request.query);
        if (!parsed.success) {
          return reply
            .status(400)
            .send({ success: false, error: 'Invalid query', issues: parsed.error.issues });
        }

        const { rows, total } = notificationLogDb.list(parsed.data);
        const last24h = notificationLogDb.last24h();

        return reply.send({ success: true, data: { rows, total, last24h } });
      }
    );

    fastify.delete(
      '/api/notifications/log/:id',
      {
        ...configGuard,
        schema: {
          params: z.toJSONSchema(notificationParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', const: true },
                data: {
                  type: 'object',
                  required: ['removed'],
                  properties: { removed: { type: 'integer' } },
                },
              },
            },
            400: { oneOf: [notificationErrorResponse, requestValidationErrorResponse] },
          },
        },
      },
      async (request, reply) => {
        const { id } = (request.params ?? {}) as { id?: string };
        if (!id) {
          return reply.status(400).send({ success: false, error: 'Missing id' });
        }
        const removed = notificationLogDb.deleteById(id);
        return reply.send({ success: true, data: { removed } });
      }
    );

    fastify.post(
      '/api/notifications/log/delete',
      {
        ...configGuard,
        schema: {
          body: z.toJSONSchema(NotificationLogDeleteSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', const: true },
                data: {
                  type: 'object',
                  required: ['removed'],
                  properties: { removed: { type: 'integer' } },
                },
              },
            },
            400: { oneOf: [notificationValidationErrorResponse, requestValidationErrorResponse] },
          },
        },
      },
      async (request, reply) => {
        const parsed = NotificationLogDeleteSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send({ success: false, error: 'Invalid delete request', issues: parsed.error.issues });
        }
        const removed = notificationLogDb.deleteByIds(parsed.data.ids);
        return reply.send({ success: true, data: { removed } });
      }
    );

    fastify.post(
      '/api/notifications/test',
      {
        ...testGuard,
        schema: {
          body: notificationTestRequestSchema,
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', const: true },
                data: {
                  type: 'object',
                  required: ['results', 'allOk'],
                  properties: {
                    results: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['ruleId', 'result'],
                        properties: {
                          ruleId: { type: 'string' },
                          result: {
                            type: 'object',
                            required: ['ok', 'attempts'],
                            properties: {
                              ok: { type: 'boolean' },
                              httpStatus: { type: 'integer' },
                              error: { type: 'string' },
                              attempts: { type: 'integer' },
                              skipReason: { type: 'string' },
                            },
                          },
                        },
                      },
                    },
                    allOk: { type: 'boolean' },
                  },
                },
              },
            },
            400: {
              oneOf: [
                notificationErrorResponse,
                notificationValidationErrorResponse,
                requestValidationErrorResponse,
              ],
            },
          },
        },
      },
      async (request, reply) => {
        const parsed = NotificationTestRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send({ success: false, error: 'Invalid test request', issues: parsed.error.issues });
        }

        const config = (await service.getConfig()).notifications;
        const outcome = await sendTest({
          config,
          channelId: parsed.data.channelId,
          ruleIds: parsed.data.ruleIds,
          rule: parsed.data.rule,
          reportId: parsed.data.reportId,
        });

        if (!outcome.ok && outcome.error && outcome.results.length === 0) {
          return reply.status(400).send({ success: false, error: outcome.error });
        }

        return reply.send({ success: true, data: { results: outcome.results, allOk: outcome.ok } });
      }
    );
  });
}
