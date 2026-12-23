import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CleanupConfirmRequestSchema, CleanupEstimatesQuerySchema } from '../lib/schemas/index.js';
import { cronService } from '../lib/service/cron.js';
import { service } from '../lib/service/index.js';
import { ValidationError, validateSchema } from '../lib/validation/index.js';
import { authorize } from './auth.js';

function badRequest(reply: FastifyReply, error: unknown, context: string): FastifyReply {
  if (error instanceof ValidationError) {
    return reply.status(400).send({ success: false, error: error.message, issues: error.details });
  }
  console.error(`[routes] ${context} error:`, error);
  return reply.status(500).send({ success: false, error: 'Internal server error' });
}

const cleanupErrorResponse = {
  type: 'object',
  required: ['success', 'error'],
  properties: { success: { type: 'boolean', const: false }, error: { type: 'string' } },
} as const;
const cleanupValidationErrorResponse = {
  type: 'object',
  required: ['success', 'error', 'issues'],
  properties: {
    success: { type: 'boolean', const: false },
    error: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['field', 'message'],
        properties: { field: { type: 'string' }, message: { type: 'string' } },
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

function zodJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (!value || typeof value !== 'object') return value;
    const result = Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, normalize(child)])
    ) as Record<string, unknown>;
    if (result.exclusiveMinimum === true) {
      result.exclusiveMinimum = typeof result.minimum === 'number' ? result.minimum : 0;
      delete result.minimum;
    }
    if (result.exclusiveMaximum === true) {
      result.exclusiveMaximum = typeof result.maximum === 'number' ? result.maximum : 0;
      delete result.maximum;
    }
    return result;
  };
  return normalize(z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' })) as Record<
    string,
    unknown
  >;
}

export async function registerCleanupRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/config/cleanup-estimates',
    {
      preHandler: authorize(CAPABILITIES.configServer),
      schema: {
        querystring: zodJsonSchema(CleanupEstimatesQuerySchema),
        response: {
          200: {
            type: 'object',
            required: ['estimates'],
            properties: {
              estimates: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['kind', 'affectedRows'],
                  properties: {
                    kind: { type: 'string' },
                    days: { type: 'integer' },
                    affectedRows: { type: 'integer' },
                    items: { type: 'integer' },
                    bytes: { type: 'integer' },
                    unmeasured: { type: 'integer' },
                    testRuns: { type: 'integer' },
                    analyses: { type: 'integer' },
                  },
                },
              },
            },
          },
          400: { oneOf: [cleanupValidationErrorResponse, requestValidationErrorResponse] },
          500: cleanupErrorResponse,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const windows = validateSchema(CleanupEstimatesQuerySchema, request.query);
        return { estimates: await service.getCleanupEstimates(windows) };
      } catch (error) {
        return badRequest(reply, error, 'cleanup estimates');
      }
    }
  );

  fastify.post(
    '/api/config/cleanup-confirm',
    {
      preHandler: authorize(CAPABILITIES.configServer),
      schema: {
        body: zodJsonSchema(CleanupConfirmRequestSchema),
        response: {
          200: {
            type: 'object',
            required: ['success'],
            properties: { success: { type: 'boolean', const: true } },
          },
          400: { oneOf: [cleanupValidationErrorResponse, requestValidationErrorResponse] },
          409: cleanupErrorResponse,
          500: cleanupErrorResponse,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { kind, days } = validateSchema(CleanupConfirmRequestSchema, request.body);

        const { confirmed, error } = await service.confirmCleanup(kind, days);
        if (!confirmed) return reply.status(409).send({ success: false, error });
        await cronService.restart();
        return { success: true };
      } catch (error) {
        return badRequest(reply, error, 'cleanup confirm');
      }
    }
  );
}
