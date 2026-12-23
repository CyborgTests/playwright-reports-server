import { CAPABILITIES, PLAYWRIGHT_VERBS } from '@playwright-reports/shared';
import type { FastifyInstance, FastifySchema } from 'fastify';
import { z } from 'zod';
import {
  getFailureClusters,
  invalidateFailureClustersCache,
} from '../lib/failure-clustering/index.js';
import { ResolveClusterBodySchema, ResolveClusterParamsSchema } from '../lib/schemas/index.js';
import { clusterResolutionsDb, regressionsDb } from '../lib/service/db/index.js';
import { ValidationError, validateSchema } from '../lib/validation/index.js';
import { withError } from '../lib/withError.js';
import { authorize } from './auth.js';

const toInputJsonSchema = (schema: z.ZodType) =>
  normalizeOpenApiSchema(z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' })) as object;
function normalizeOpenApiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeOpenApiSchema);
  if (!value || typeof value !== 'object') return value;
  const output = Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      normalizeOpenApiSchema(child),
    ])
  ) as Record<string, unknown>;
  if (output.exclusiveMinimum === true) {
    output.exclusiveMinimum = typeof output.minimum === 'number' ? output.minimum : 0;
    delete output.minimum;
  }
  if (output.exclusiveMaximum === true) {
    output.exclusiveMaximum = typeof output.maximum === 'number' ? output.maximum : 0;
    delete output.maximum;
  }
  if (output.nullable === true) {
    delete output.nullable;
    return { anyOf: [output, { type: 'null' }] };
  }
  return output;
}
const emptyRequestSchema = { type: 'object', additionalProperties: true } as const;
const clusterQuerySchema = toInputJsonSchema(
  z.object({
    project: z.string().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    reportId: z.string().optional(),
    testId: z.string().optional(),
    fileId: z.string().optional(),
    clusterId: z.string().optional(),
    includeResolved: z.string().optional(),
    environment: z.string().optional(),
  })
);
const successOnlyResponse = {
  type: 'object',
  properties: { success: { const: true } },
  required: ['success'],
  additionalProperties: false,
} as const;
const anchorSchema = {
  anyOf: [
    {
      type: 'object',
      properties: {
        kind: { const: 'fixture' },
        verb: { enum: [...PLAYWRIGHT_VERBS, 'strictModeViolation', 'testTimeout', 'unknown'] },
        phase: { enum: ['beforeAll', 'beforeEach', 'afterAll', 'afterEach'] },
        filePath: { type: 'string' },
      },
      required: ['kind', 'verb', 'phase', 'filePath'],
      additionalProperties: false,
    },
    ...(['selector', 'frame', 'signature'] as const).map((kind) => ({
      type: 'object',
      properties: {
        kind: { const: kind },
        verb: { enum: [...PLAYWRIGHT_VERBS, 'strictModeViolation', 'testTimeout', 'unknown'] },
        [kind === 'selector' ? 'selector' : kind]: { type: 'string' },
      },
      required: ['kind', 'verb', kind === 'selector' ? 'selector' : kind],
      additionalProperties: false,
    })),
    {
      type: 'object',
      properties: {
        kind: { const: 'unmatched' },
        testId: { type: 'string' },
        fileId: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['kind', 'testId', 'fileId', 'project'],
      additionalProperties: false,
    },
  ],
} as const;
const clusterReportSchema = {
  type: 'object',
  properties: {
    clusters: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          anchor: anchorSchema,
          name: { type: 'string' },
          sampleMessage: { type: 'string' },
          sampleCodeframe: { type: 'string' },
          category: { type: 'string' },
          confidence: { enum: ['high', 'medium', 'low'] },
          chronicFlake: { type: 'boolean' },
          testCount: { type: 'integer' },
          failureCount: { type: 'integer' },
          tests: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                testId: { type: 'string' },
                fileId: { type: 'string' },
                project: { type: 'string' },
                title: { type: 'string' },
                filePath: { type: 'string' },
                occurrences: { type: 'integer' },
                lastSeen: { type: 'string' },
                lastReportId: { type: 'string' },
                lastReportUrl: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              },
              required: ['testId', 'fileId', 'project', 'title', 'occurrences', 'lastSeen'],
              additionalProperties: false,
            },
          },
          scope: { enum: ['global', 'local'] },
          regressionContext: {
            type: 'object',
            properties: {
              membersInRegression: { type: 'integer' },
              totalMembers: { type: 'integer' },
              sharedRegressionCommit: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              earliestRegression: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            },
            required: [
              'membersInRegression',
              'totalMembers',
              'sharedRegressionCommit',
              'earliestRegression',
            ],
            additionalProperties: false,
          },
          lifecycle: { enum: ['active', 'resolved', 'unattributed'] },
          resolution: {
            type: 'object',
            properties: {
              resolvedAt: { type: 'string' },
              note: { type: 'string' },
              manual: { type: 'boolean' },
            },
            required: ['resolvedAt', 'manual'],
            additionalProperties: false,
          },
        },
        required: [
          'id',
          'anchor',
          'name',
          'sampleMessage',
          'confidence',
          'chronicFlake',
          'testCount',
          'failureCount',
          'tests',
        ],
        additionalProperties: false,
      },
    },
    totalFailures: { type: 'integer' },
    windowDays: { type: 'number' },
  },
  required: ['clusters', 'totalFailures'],
  additionalProperties: false,
} as const;
const clusterSuccessResponse = {
  type: 'object',
  properties: { success: { const: true }, data: clusterReportSchema },
  required: ['success', 'data'],
  additionalProperties: false,
} as const;
const routeSchema = (schema: FastifySchema): FastifySchema => schema;

export async function registerFailureClusterRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/analytics/failure-clusters',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: routeSchema({
        params: emptyRequestSchema,
        querystring: clusterQuerySchema,
        response: { 200: clusterSuccessResponse },
      }),
    },
    async (request, reply) => {
      const {
        project,
        from,
        to,
        reportId,
        testId,
        fileId,
        clusterId,
        includeResolved,
        environment,
      } = request.query as {
        project?: string;
        from?: string;
        to?: string;
        reportId?: string;
        testId?: string;
        fileId?: string;
        clusterId?: string;
        includeResolved?: string;
        environment?: string;
      };

      const { result: report, error } = await withError(
        getFailureClusters({
          project,
          from,
          to,
          reportId,
          testId,
          fileId,
          clusterId,
          includeResolved: includeResolved === '1' || includeResolved === 'true',
          environment,
        })
      );

      if (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: `Failed to fetch failure clusters: ${error.message}`,
        });
      }

      return reply.send({ success: true, data: report });
    }
  );

  fastify.post(
    '/api/analytics/failure-clusters/:id/resolve',
    {
      preHandler: authorize(CAPABILITIES.contentClusters),
      schema: routeSchema({
        params: toInputJsonSchema(ResolveClusterParamsSchema),
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(ResolveClusterBodySchema),
        response: { 200: successOnlyResponse },
      }),
    },
    async (request, reply) => {
      try {
        const { id } = validateSchema(ResolveClusterParamsSchema, request.params);
        const body = validateSchema(ResolveClusterBodySchema, request.body ?? {});

        clusterResolutionsDb.setOverride({ clusterId: id, state: 'resolved', ...body });

        const { result: report, error: lookupError } = await withError(
          getFailureClusters({ project: body.project, clusterId: id, includeResolved: true })
        );
        if (lookupError) {
          fastify.log.warn(
            `Cluster ${id} resolved, but member-regression close skipped: ${lookupError.message}`
          );
        } else {
          const cluster = report?.clusters.find((c) => c.id === id);
          if (cluster) {
            regressionsDb.manuallyCloseForTests(
              cluster.tests.map((t) => ({
                testId: t.testId,
                fileId: t.fileId,
                project: t.project,
              })),
              new Date().toISOString()
            );
          }
        }

        invalidateFailureClustersCache();
        return reply.send({ success: true });
      } catch (error) {
        if (error instanceof ValidationError) {
          return reply.status(400).send({ error: error.message, details: error.details });
        }
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: `Failed to mark cluster resolved: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  );

  fastify.post(
    '/api/analytics/failure-clusters/:id/reopen',
    {
      preHandler: authorize(CAPABILITIES.contentClusters),
      schema: routeSchema({
        params: toInputJsonSchema(ResolveClusterParamsSchema),
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(ResolveClusterBodySchema),
        response: { 200: successOnlyResponse },
      }),
    },
    async (request, reply) => {
      try {
        const { id } = validateSchema(ResolveClusterParamsSchema, request.params);
        const body = validateSchema(ResolveClusterBodySchema, request.body ?? {});
        clusterResolutionsDb.setOverride({ clusterId: id, state: 'active', ...body });
        invalidateFailureClustersCache();
        return reply.send({ success: true });
      } catch (error) {
        if (error instanceof ValidationError) {
          return reply.status(400).send({ error: error.message, details: error.details });
        }
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: `Failed to re-open cluster: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  );
}
