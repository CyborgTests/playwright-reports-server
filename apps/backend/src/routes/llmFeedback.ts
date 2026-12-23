import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance, FastifySchema } from 'fastify';
import { z } from 'zod';
import { llmService } from '../lib/llm/index.js';
import {
  DeleteFeedbackRequestSchema,
  FeedbackRegenerateRequestSchema,
  GetFeedbackQuerySchema,
  GetRelatedFeedbackQuerySchema,
  UpsertFeedbackRequestSchema,
} from '../lib/schemas/index.js';
import { resolveTestRun } from '../lib/service/cli-briefs.js';
import {
  analysisFeedbackDb,
  llmTasksDb,
  reportDb,
  testAnalyticsDb,
  testDb,
} from '../lib/service/db/index.js';
import { zodErrorResponse } from '../lib/validation/index.js';
import { authorize } from './auth.js';

const toInputJsonSchema = (schema: z.ZodType) =>
  normalizeOpenApiSchema(
    z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input', unrepresentable: 'any' })
  ) as object;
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
const feedbackResponseSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    testId: { type: 'string' },
    fileId: { type: 'string' },
    project: { type: 'string' },
    reportId: { type: 'string' },
    reportDisplayNumber: { type: 'number' },
    reportTitle: { type: 'string' },
    errorSignature: { type: 'string' },
    comment: { type: 'string' },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
  required: ['id', 'project', 'comment', 'createdAt', 'updatedAt'],
  additionalProperties: false,
} as const;
const successEnvelope = {
  type: 'object',
  properties: { success: { const: true } },
  required: ['success'],
  additionalProperties: false,
} as const;
const relatedFeedbackResponse = {
  type: 'object',
  properties: {
    success: { const: true },
    data: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          feedback: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              testId: { type: 'string' },
              fileId: { type: 'string' },
              project: { type: 'string' },
              reportId: { type: 'string' },
              errorSignature: { type: 'string' },
              comment: { type: 'string' },
              createdAt: { type: 'string' },
              updatedAt: { type: 'string' },
            },
            required: ['id', 'project', 'comment', 'createdAt', 'updatedAt'],
            additionalProperties: false,
          },
          latestAnalysis: {
            type: 'object',
            properties: {
              analysis: { type: 'string' },
              updatedAt: { type: 'string' },
              model: { type: 'string' },
            },
            required: ['analysis', 'updatedAt'],
            additionalProperties: false,
          },
          errorSignatureMatchesCurrent: { type: 'boolean' },
        },
        required: ['project', 'feedback', 'errorSignatureMatchesCurrent'],
        additionalProperties: false,
      },
    },
  },
  required: ['success', 'data'],
  additionalProperties: false,
} as const;
const testHistoryResponse = {
  type: 'object',
  properties: {
    success: { const: true },
    data: {
      type: 'object',
      properties: {
        priorOccurrenceCount: { type: 'integer' },
        firstOccurrence: {
          anyOf: [
            {
              type: 'object',
              properties: {
                reportId: { type: 'string' },
                createdAt: { type: 'string' },
                displayNumber: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
                title: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              },
              required: ['reportId', 'createdAt', 'displayNumber', 'title'],
              additionalProperties: false,
            },
            { type: 'null' },
          ],
        },
      },
      required: ['priorOccurrenceCount', 'firstOccurrence'],
      additionalProperties: false,
    },
  },
  required: ['success', 'data'],
  additionalProperties: false,
} as const;
const routeSchema = (schema: FastifySchema): FastifySchema => schema;

function feedbackRowToShared(
  row: {
    id: string;
    testId: string | null;
    fileId: string | null;
    project: string;
    reportId: string | null;
    errorSignature: string | null;
    comment: string;
    createdAt: string;
    updatedAt: string;
  } | null
) {
  if (!row) return null;
  const report = row.reportId ? reportDb.getByID(row.reportId) : undefined;
  return {
    id: row.id,
    testId: row.testId ?? undefined,
    fileId: row.fileId ?? undefined,
    project: row.project,
    reportId: row.reportId ?? undefined,
    reportDisplayNumber: report?.displayNumber ?? undefined,
    reportTitle: report?.title ?? undefined,
    errorSignature: row.errorSignature ?? undefined,
    comment: row.comment,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const resolveTestKeys = async (
  testId: string,
  fileId: string | undefined,
  project: string | undefined,
  reportId: string | undefined
): Promise<
  | { ok: true; fileId: string; project: string; signature?: string }
  | { ok: false; status: number; error: string }
> => {
  let fId = fileId;
  let proj = project;
  let signature: string | undefined;
  if ((!fId || !proj) && reportId) {
    const resolved = resolveTestRun(testId, reportId);
    if (!resolved) {
      return { ok: false, status: 404, error: 'No test_run found for testId+reportId' };
    }
    fId = fId ?? resolved.fileId;
    proj = proj ?? resolved.project;
    signature = resolved.errorSignature;
  }
  if (!fId || !proj) {
    return {
      ok: false,
      status: 400,
      error: 'feedback requires fileId+project or reportId',
    };
  }
  return { ok: true, fileId: fId, project: proj, signature };
};

function enqueueOrReuseTestAnalysis(args: {
  testId: string;
  reportId?: string;
  fileId: string;
  project: string;
}): { taskId: string; deduped: boolean } {
  const inflight = llmTasksDb.findInflightTestAnalysis(args.testId, args.reportId ?? '');
  if (inflight) {
    llmTasksDb.markAsRetry(inflight.id);
    return { taskId: inflight.id, deduped: true };
  }
  const created = llmTasksDb.createTask('test_analysis', {
    reportId: args.reportId,
    testId: args.testId,
    fileId: args.fileId,
    project: args.project,
    isRetry: true,
  });
  return { taskId: created.id, deduped: false };
}

export async function registerLlmFeedbackRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/api/llm/analyze-failed-test',
    {
      preHandler: authorize(CAPABILITIES.contentLlm),
      schema: routeSchema({
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(z.object({ testId: z.string(), reportId: z.string() })),
        response: {
          200: {
            type: 'object',
            properties: {
              success: { const: true },
              data: {
                type: 'object',
                properties: { taskId: { type: 'string' }, deduped: { type: 'boolean' } },
                required: ['taskId', 'deduped'],
                additionalProperties: false,
              },
            },
            required: ['success', 'data'],
            additionalProperties: false,
          },
        },
      }),
    },
    async (request, reply) => {
      try {
        const { testId, reportId } = request.body as { testId: string; reportId: string };

        if (!testId || !reportId) {
          return reply.status(400).send({ success: false, error: 'Missing testId or reportId' });
        }

        if (!llmService.isConfigured()) {
          return reply.status(400).send({
            success: false,
            error:
              'LLM service is not enabled. Configure the base URL and API key in Settings → LLM.',
          });
        }

        const tr = resolveTestRun(testId, reportId);
        if (!tr) {
          return reply.status(404).send({
            success: false,
            error: `No test_run for testId=${testId} in report=${reportId}`,
          });
        }

        const { taskId, deduped } = enqueueOrReuseTestAnalysis({
          testId,
          reportId,
          fileId: tr.fileId,
          project: tr.project,
        });

        return reply.send({ success: true, data: { taskId, deduped } });
      } catch (error) {
        fastify.log.error({
          error: 'LLM analyze-failed-test enqueue error',
          message: error instanceof Error ? error.message : String(error),
        });
        return reply.status(500).send({ success: false, error: 'Failed to enqueue analysis task' });
      }
    }
  );

  fastify.get(
    '/api/llm/feedback',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: routeSchema({
        params: emptyRequestSchema,
        querystring: toInputJsonSchema(GetFeedbackQuerySchema),
        response: {
          200: {
            type: 'object',
            properties: {
              success: { const: true },
              data: { anyOf: [feedbackResponseSchema, { type: 'null' }] },
            },
            required: ['success', 'data'],
            additionalProperties: false,
          },
        },
      }),
    },
    async (request, reply) => {
      const parsed = GetFeedbackQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.status(400).send(zodErrorResponse(parsed.error));
      }
      const q = parsed.data;
      const keys = await resolveTestKeys(q.testId, q.fileId, q.project, q.reportId);
      if (!keys.ok) return reply.status(keys.status).send({ success: false, error: keys.error });

      return reply.send({
        success: true,
        data: feedbackRowToShared(
          analysisFeedbackDb.getByTest(q.testId, keys.fileId, keys.project)
        ),
      });
    }
  );

  fastify.put(
    '/api/llm/feedback',
    {
      preHandler: authorize(CAPABILITIES.contentFeedback),
      schema: routeSchema({
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(UpsertFeedbackRequestSchema),
        response: {
          200: {
            type: 'object',
            properties: { success: { const: true }, data: feedbackResponseSchema },
            required: ['success', 'data'],
            additionalProperties: false,
          },
        },
      }),
    },
    async (request, reply) => {
      const parsed = UpsertFeedbackRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send(zodErrorResponse(parsed.error));
      }
      const body = parsed.data;
      const keys = await resolveTestKeys(body.testId, body.fileId, body.project, body.reportId);
      if (!keys.ok) return reply.status(keys.status).send({ success: false, error: keys.error });

      const existing = analysisFeedbackDb.getByTest(body.testId, keys.fileId, keys.project);
      let errorSignature: string | undefined;
      let originReportId: string | undefined;
      if (!existing) {
        if (keys.signature !== undefined || body.reportId) {
          errorSignature = keys.signature;
          originReportId = body.reportId;
        } else {
          const runs = testDb.getTestRuns(body.testId, keys.fileId, keys.project);
          const sourceRun = runs[0];
          errorSignature = sourceRun?.errorSignature;
          originReportId = sourceRun?.reportId;
        }
      }

      const row = analysisFeedbackDb.upsertTest({
        testId: body.testId,
        fileId: keys.fileId,
        project: keys.project,
        comment: body.comment,
        originReportId,
        errorSignature,
      });
      return reply.send({ success: true, data: feedbackRowToShared(row) });
    }
  );

  fastify.delete(
    '/api/llm/feedback',
    {
      preHandler: authorize(CAPABILITIES.contentFeedback),
      schema: routeSchema({
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(DeleteFeedbackRequestSchema),
        response: { 200: relatedFeedbackResponse },
      }),
    },
    async (request, reply) => {
      const parsed = DeleteFeedbackRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send(zodErrorResponse(parsed.error));
      }
      const body = parsed.data;
      const keys = await resolveTestKeys(body.testId, body.fileId, body.project, body.reportId);
      if (!keys.ok) return reply.status(keys.status).send({ success: false, error: keys.error });

      analysisFeedbackDb.deleteByTest(body.testId, keys.fileId, keys.project);
      return reply.send({ success: true });
    }
  );

  fastify.post(
    '/api/llm/regenerate',
    {
      preHandler: authorize(CAPABILITIES.contentFeedback),
      schema: routeSchema({
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(FeedbackRegenerateRequestSchema),
        response: {
          200: {
            type: 'object',
            properties: {
              success: { const: true },
              data: {
                type: 'object',
                properties: {
                  taskId: { type: 'string' },
                  deduped: { type: 'boolean' },
                  cascadedReportTaskId: { type: 'string' },
                },
                required: ['taskId', 'deduped'],
                additionalProperties: false,
              },
            },
            required: ['success', 'data'],
            additionalProperties: false,
          },
        },
      }),
    },
    async (request, reply) => {
      const parsed = FeedbackRegenerateRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send(zodErrorResponse(parsed.error));
      }
      const body = parsed.data;
      const keys = await resolveTestKeys(body.testId, body.fileId, body.project, body.reportId);
      if (!keys.ok) return reply.status(keys.status).send({ success: false, error: keys.error });

      const { taskId, deduped } = enqueueOrReuseTestAnalysis({
        testId: body.testId,
        reportId: body.reportId,
        fileId: keys.fileId,
        project: keys.project,
      });

      let cascadedReportTaskId: string | undefined;
      if (body.cascadeReportSummary && body.reportId) {
        const inflightReport = llmTasksDb.findInflightReportSummary(body.reportId);
        if (inflightReport) {
          cascadedReportTaskId = inflightReport.id;
        } else {
          const reportTask = llmTasksDb.createTask('report_summary', {
            reportId: body.reportId,
            project: keys.project,
          });
          cascadedReportTaskId = reportTask.id;
        }
      }

      return reply.send({
        success: true,
        data: { taskId, deduped, cascadedReportTaskId },
      });
    }
  );

  fastify.get(
    '/api/llm/feedback/related',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: routeSchema({
        params: emptyRequestSchema,
        querystring: toInputJsonSchema(GetRelatedFeedbackQuerySchema),
        response: { 200: testHistoryResponse },
      }),
    },
    async (request, reply) => {
      const parsed = GetRelatedFeedbackQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.status(400).send(zodErrorResponse(parsed.error));
      }
      const q = parsed.data;

      let fileId = q.fileId;
      let excludeProject = q.excludeProject;
      let currentSignature: string | undefined;
      if ((!fileId || !excludeProject) && q.reportId) {
        const resolved = resolveTestRun(q.testId, q.reportId);
        if (!resolved) {
          return reply
            .status(404)
            .send({ success: false, error: 'No test_run found for testId+reportId' });
        }
        fileId = fileId ?? resolved.fileId;
        excludeProject = excludeProject ?? resolved.project;
        currentSignature = resolved.errorSignature;
      }
      if (!fileId || !excludeProject) {
        return reply.status(400).send({
          success: false,
          error: '/related requires (fileId + excludeProject) or reportId',
        });
      }

      const rows = analysisFeedbackDb.getRelatedByTest(q.testId, fileId, excludeProject);

      const entries = rows.map((r) => ({
        project: r.project,
        feedback: {
          id: r.id,
          testId: r.testId ?? undefined,
          fileId: r.fileId ?? undefined,
          project: r.project,
          reportId: r.reportId ?? undefined,
          errorSignature: r.errorSignature ?? undefined,
          comment: r.comment,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        },
        latestAnalysis: r.latestAnalysis
          ? {
              analysis: r.latestAnalysis,
              updatedAt: r.latestAnalysisUpdatedAt ?? r.updatedAt,
              model: r.latestAnalysisModel ?? undefined,
            }
          : undefined,
        errorSignatureMatchesCurrent:
          !!currentSignature && !!r.errorSignature && r.errorSignature === currentSignature,
      }));

      return reply.send({ success: true, data: entries });
    }
  );

  fastify.get(
    '/api/llm/test-history',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: routeSchema({
        params: emptyRequestSchema,
        querystring: toInputJsonSchema(
          z.object({
            testId: z.string().optional(),
            reportId: z.string().optional(),
            fileId: z.string().optional(),
            errorSignature: z.string().optional(),
          })
        ),
        response: { 200: successEnvelope },
      }),
    },
    async (request, reply) => {
      const { testId, reportId, fileId, errorSignature } = request.query as {
        testId?: string;
        reportId?: string;
        fileId?: string;
        errorSignature?: string;
      };
      if (!testId) {
        return reply.status(400).send({ success: false, error: 'testId is required' });
      }

      let resolvedFileId = fileId;
      let resolvedSignature = errorSignature;
      const excludeReportId = reportId ?? '';
      if ((!resolvedFileId || !resolvedSignature) && reportId) {
        const resolved = resolveTestRun(testId, reportId);
        if (!resolved) {
          return reply.send({
            success: true,
            data: { priorOccurrenceCount: 0, firstOccurrence: null },
          });
        }
        resolvedFileId = resolvedFileId ?? resolved.fileId;
        resolvedSignature = resolvedSignature ?? resolved.errorSignature;
      }
      if (!resolvedFileId || !resolvedSignature) {
        return reply.send({
          success: true,
          data: { priorOccurrenceCount: 0, firstOccurrence: null },
        });
      }

      const history = testAnalyticsDb.getFailureHistory(
        testId,
        resolvedFileId,
        resolvedSignature,
        excludeReportId
      );
      return reply.send({ success: true, data: history });
    }
  );
}
