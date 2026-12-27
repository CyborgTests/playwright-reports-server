import type { LlmDefaultPrompts, LlmUsageByModel, LlmUsageStats } from '@playwright-reports/shared';
import { CAPABILITIES, MIN_ESTIMATE_SAMPLES } from '@playwright-reports/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  PROJECT_SUMMARY_SYSTEM_PROMPT,
  PROJECT_SUMMARY_TASK_INSTRUCTIONS,
  REPORT_SUMMARY_TASK_INSTRUCTIONS,
  TEST_ANALYSIS_SYSTEM_PROMPT,
  TEST_ANALYSIS_TASK_INSTRUCTIONS,
} from '../lib/llm/prompts/index.js';
import {
  DEFAULT_CRITIQUE_DIRECTIVE,
  DEFAULT_JUDGE_DIRECTIVE,
  DEFAULT_REVISE_DIRECTIVE,
  DEFAULT_SCORER_DIRECTIVE,
  DEFAULT_SYNTHESIZER_DIRECTIVE,
} from '../lib/llm/prompts/routing.js';
import { computeQueueEta, getTaskEtaFinishAt } from '../lib/llm/queueEta.js';
import { aggregateCircuitStatus, isLlmFeatureEnabled } from '../lib/llm/registry.js';
import { abortRunningTask } from '../lib/llm/taskSignal.js';
import { DEFAULT_SCREENSHOT_PARSE_PROMPT } from '../lib/llm/visionTranscribe.js';
import {
  getUsageByModel,
  getUsageStats,
  type LlmTaskRow,
  type LlmTaskStatus,
  type LlmTaskType,
  llmTasksDb,
  testAnalyticsDb,
} from '../lib/service/db/index.js';
import { service } from '../lib/service/index.js';
import { llmTaskEvents } from '../lib/service/llmTaskEvents.js';
import { openSseStream } from '../lib/sse.js';
import { authorize } from './auth.js';

const TERMINAL_STATUSES: ReadonlySet<LlmTaskStatus> = new Set(['completed', 'failed', 'cancelled']);

const BULK_REQUEUE_LIMIT = 5000;

const getFailedTestsWithoutAnalysis = () => testAnalyticsDb.getFailedTestsWithoutAnalysis();

const toInputJsonSchema = (schema: z.ZodType) =>
  normalizeOpenApiSchema(z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' })) as object;
function normalizeOpenApiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeOpenApiSchema);
  if (!value || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const output = Object.fromEntries(
    Object.entries(source).map(([key, child]) => [key, normalizeOpenApiSchema(child)])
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
const successOnlySchema = {
  type: 'object',
  properties: { success: { const: true } },
  required: ['success'],
  additionalProperties: false,
} as const;
const errorSchema = {
  type: 'object',
  properties: { success: { const: false }, error: { type: 'string' } },
  required: ['success', 'error'],
  additionalProperties: false,
} as const;
const idParamsSchema = toInputJsonSchema(z.object({ id: z.string() }));
const taskIdParamsSchema = toInputJsonSchema(z.object({ taskId: z.string() }));
const daysQuerySchema = toInputJsonSchema(z.object({ days: z.string().optional() }));
const taskProgressEventSchema = z
  .object({
    id: z.string(),
    type: z.enum(['test_analysis', 'report_summary', 'project_summary']),
    status: z.enum(['queued', 'processing', 'completed', 'failed', 'cancelled']),
    priority: z.number().int(),
    reportId: z.string().nullable(),
    testId: z.string().nullable(),
    fileId: z.string().nullable(),
    project: z.string().nullable(),
    prompt: z.string().nullable(),
    result: z.string().nullable(),
    category: z.string().nullable(),
    model: z.string().nullable(),
    error: z.string().nullable(),
    createdAt: z.string(),
    startedAt: z.string().nullable(),
    completedAt: z.string().nullable(),
    retryCount: z.number().int(),
    maxRetries: z.number().int(),
    inputTokens: z.number().int().nullable(),
    outputTokens: z.number().int().nullable(),
    totalTokens: z.number().int().nullable(),
    isRetry: z.number().int(),
    reportIds: z.string().nullable(),
    baseUrl: z.string().nullable(),
    parentTaskId: z.string().nullable(),
    role: z.string().nullable(),
    strategy: z.string().nullable(),
  })
  .passthrough();
const queueChangedEventSchema = z.object({}).strict();
const responseObject = (properties: Record<string, object>, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const dataResponse = (dataSchema: object) =>
  responseObject({ success: { const: true }, data: dataSchema }, ['success', 'data']);
const taskRowProperties = {
  id: { type: 'string' },
  type: { enum: ['test_analysis', 'report_summary', 'project_summary'] },
  status: { enum: ['queued', 'processing', 'completed', 'failed', 'cancelled'] },
  priority: { type: 'integer' },
  reportId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  testId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  fileId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  project: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  prompt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  result: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  category: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  model: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  error: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  createdAt: { type: 'string' },
  startedAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  completedAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  retryCount: { type: 'integer' },
  maxRetries: { type: 'integer' },
  inputTokens: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
  outputTokens: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
  totalTokens: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
  isRetry: { type: 'integer' },
  reportIds: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  baseUrl: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  parentTaskId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  role: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  strategy: { anyOf: [{ type: 'string' }, { type: 'null' }] },
};
const taskRowRequired = Object.keys(taskRowProperties);
const taskRowSchema = {
  type: 'object',
  properties: taskRowProperties,
  required: taskRowRequired,
  additionalProperties: false,
};
const enrichedTaskSchema = {
  type: 'object',
  properties: {
    ...taskRowProperties,
    reportDisplayNumber: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    reportTitle: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    testTitle: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    childCount: { type: 'integer' },
    childUsage: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          baseUrl: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          model: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          inputTokens: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          outputTokens: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
        },
        additionalProperties: false,
      },
    },
    etaFinishAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
  required: [
    ...taskRowRequired,
    'reportDisplayNumber',
    'reportTitle',
    'testTitle',
    'childCount',
    'etaFinishAt',
  ],
  additionalProperties: false,
};
const usageTotalsSchema = responseObject(
  {
    tasks: { type: 'integer' },
    inputTokens: { type: 'integer' },
    outputTokens: { type: 'integer' },
    totalTokens: { type: 'integer' },
  },
  ['tasks', 'inputTokens', 'outputTokens', 'totalTokens']
);
const usageTypeSchema = responseObject(
  {
    type: { type: 'string' },
    tasks: { type: 'integer' },
    inputTokens: { type: 'integer' },
    outputTokens: { type: 'integer' },
    totalTokens: { type: 'integer' },
  },
  ['type', 'tasks', 'inputTokens', 'outputTokens', 'totalTokens']
);
const usageStatsResponse = dataResponse(
  responseObject(
    {
      days: { type: 'integer' },
      fromDate: { type: 'string' },
      totals: usageTotalsSchema,
      byType: { type: 'object', additionalProperties: usageTypeSchema },
      reuse: responseObject(
        {
          analyses: { type: 'integer' },
          reused: { type: 'integer' },
          rate: { type: 'number' },
        },
        ['analyses', 'reused', 'rate']
      ),
    },
    ['days', 'fromDate', 'totals', 'byType', 'reuse']
  )
);
const usageByModelResponse = dataResponse(
  responseObject(
    {
      days: { type: 'integer' },
      fromDate: { type: 'string' },
      rows: {
        type: 'array',
        items: responseObject(
          {
            baseUrl: { type: 'string' },
            model: { type: 'string' },
            tasks: { type: 'integer' },
            inputTokens: { type: 'integer' },
            outputTokens: { type: 'integer' },
            totalTokens: { type: 'integer' },
          },
          ['baseUrl', 'model', 'tasks', 'inputTokens', 'outputTokens', 'totalTokens']
        ),
      },
    },
    ['days', 'fromDate', 'rows']
  )
);
const promptSchema = responseObject(
  { content: { type: 'string' }, vars: { type: 'array', items: { type: 'string' } } },
  ['content', 'vars']
);
const estimateMapsSchema = {
  type: 'object',
  properties: {
    parents: {
      type: 'object',
      additionalProperties: responseObject(
        { meanMs: { type: 'number' }, sampleCount: { type: 'integer' } },
        ['meanMs', 'sampleCount']
      ),
    },
    parentsByStrategy: {
      type: 'object',
      additionalProperties: responseObject(
        { meanMs: { type: 'number' }, sampleCount: { type: 'integer' } },
        ['meanMs', 'sampleCount']
      ),
    },
    roles: {
      type: 'object',
      additionalProperties: responseObject(
        { meanMs: { type: 'number' }, sampleCount: { type: 'integer' } },
        ['meanMs', 'sampleCount']
      ),
    },
  },
  required: ['parents', 'parentsByStrategy', 'roles'],
  additionalProperties: false,
};
const taskStatsResponse = responseObject(
  {
    success: { const: true },
    queued: { type: 'integer' },
    processing: { type: 'integer' },
    completed: { type: 'integer' },
    failed: { type: 'integer' },
    cancelled: { type: 'integer' },
    eta: responseObject(
      {
        etaFinishAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        estimatedTasks: { type: 'integer' },
        totalScheduled: { type: 'integer' },
      },
      ['etaFinishAt', 'estimatedTasks', 'totalScheduled']
    ),
    circuit: responseObject(
      {
        state: { enum: ['closed', 'open', 'half-open'] },
        retryAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        reason: { enum: ['failures', 'rate_limit'] },
      },
      ['state', 'retryAt']
    ),
  },
  ['success', 'queued', 'processing', 'completed', 'failed', 'cancelled', 'eta', 'circuit']
);
const promptsResponse = dataResponse(
  responseObject(
    {
      systemPrompt: promptSchema,
      testAnalysisSystemPrompt: promptSchema,
      projectSummarySystemPrompt: promptSchema,
      testAnalysisInstructions: promptSchema,
      reportSummaryPrompt: promptSchema,
      projectSummaryInstructions: promptSchema,
      synthesizerDirective: promptSchema,
      judgeDirective: promptSchema,
      critiqueDirective: promptSchema,
      reviseDirective: promptSchema,
      scorerDirective: promptSchema,
      screenshotParsePrompt: promptSchema,
    },
    [
      'systemPrompt',
      'testAnalysisSystemPrompt',
      'projectSummarySystemPrompt',
      'testAnalysisInstructions',
      'reportSummaryPrompt',
      'projectSummaryInstructions',
      'synthesizerDirective',
      'judgeDirective',
      'critiqueDirective',
      'reviseDirective',
      'scorerDirective',
      'screenshotParsePrompt',
    ]
  )
);

export async function registerLlmRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/llm/tasks',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: emptyRequestSchema,
        querystring: toInputJsonSchema(
          z.object({
            status: z.enum(['queued', 'processing', 'completed', 'failed', 'cancelled']).optional(),
            type: z.enum(['test_analysis', 'report_summary', 'project_summary']).optional(),
            reportId: z.string().optional(),
            model: z.string().optional(),
            limit: z.string().optional(),
            offset: z.string().optional(),
          })
        ),
        response: {
          200: responseObject(
            {
              success: { const: true },
              data: { type: 'array', items: enrichedTaskSchema },
              total: { type: 'integer' },
            },
            ['success', 'data', 'total']
          ),
          500: errorSchema,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { status, type, reportId, model, limit, offset } = request.query as {
          status?: LlmTaskStatus;
          type?: LlmTaskType;
          reportId?: string;
          model?: string;
          limit?: string;
          offset?: string;
        };

        const rawLimit = limit ? Number.parseInt(limit, 10) : 50;
        const parsedLimit =
          Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 25;
        const rawOffset = offset ? Number.parseInt(offset, 10) : 0;
        const parsedOffset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;

        const { data, total } = llmTasksDb.getTasksPaginated({
          status,
          type,
          reportId,
          model: model && model.length > 0 ? model : undefined,
          limit: parsedLimit,
          offset: parsedOffset,
        });

        const withEta = data.map((task) => ({ ...task, etaFinishAt: getTaskEtaFinishAt(task.id) }));

        return { success: true, data: withEta, total };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to fetch LLM tasks',
        });
      }
    }
  );

  fastify.get(
    '/api/llm/usage-stats',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: emptyRequestSchema,
        querystring: daysQuerySchema,
        response: { 200: usageStatsResponse, 500: errorSchema },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { days: daysRaw } = request.query as { days?: string };
        const parsed = daysRaw ? Number.parseInt(daysRaw, 10) : 7;
        const days = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 365) : 7;
        const windowFrom = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const cfg = await service.getConfig();
        const fromDate =
          cfg.llmUsageResetAt && cfg.llmUsageResetAt > windowFrom
            ? cfg.llmUsageResetAt
            : windowFrom;

        const { totals, byType, reuse } = getUsageStats(fromDate);

        const data: LlmUsageStats = {
          days,
          fromDate,
          totals,
          byType,
          reuse: {
            analyses: reuse.analyses ?? 0,
            reused: reuse.reused ?? 0,
            rate: reuse.analyses && reuse.analyses > 0 ? (reuse.reused ?? 0) / reuse.analyses : 0,
          },
        };

        return { success: true, data };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to fetch LLM usage stats',
        });
      }
    }
  );

  fastify.get(
    '/api/llm/usage-by-model',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: emptyRequestSchema,
        querystring: daysQuerySchema,
        response: { 200: usageByModelResponse, 500: errorSchema },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { days: daysRaw } = request.query as { days?: string };
        const parsed = daysRaw ? Number.parseInt(daysRaw, 10) : 7;
        const days = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 365) : 7;
        const windowFrom = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const cfg = await service.getConfig();
        const fromDate =
          cfg.llmUsageResetAt && cfg.llmUsageResetAt > windowFrom
            ? cfg.llmUsageResetAt
            : windowFrom;

        const rows = getUsageByModel(fromDate);

        const data: LlmUsageByModel = { days, fromDate, rows };

        return { success: true, data };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to fetch LLM usage-by-model breakdown',
        });
      }
    }
  );

  fastify.post(
    '/api/llm/usage/reset',
    {
      preHandler: authorize(CAPABILITIES.contentLlm),
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: {
          200: responseObject({ success: { const: true }, llmUsageResetAt: { type: 'string' } }, [
            'success',
          ]),
          500: errorSchema,
        },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const next = await service.updateConfig({ llmUsageResetAt: new Date().toISOString() });
        return { success: true, llmUsageResetAt: next.llmUsageResetAt };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({ success: false, error: 'Failed to reset usage counters' });
      }
    }
  );

  fastify.get(
    '/api/llm/tasks/models',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: {
          200: responseObject(
            { success: { const: true }, models: { type: 'array', items: { type: 'string' } } },
            ['success', 'models']
          ),
          500: errorSchema,
        },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const models = llmTasksDb.getDistinctModels();
        return { success: true, models };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to fetch LLM task models',
        });
      }
    }
  );

  fastify.get<{ Params: { id: string } }>(
    '/api/llm/tasks/:id/roles',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: idParamsSchema,
        querystring: emptyRequestSchema,
        response: { 200: dataResponse({ type: 'array', items: taskRowSchema }), 500: errorSchema },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      try {
        const rows = llmTasksDb.getRoleChildren(request.params.id);
        return { success: true, data: rows };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({ success: false, error: 'Failed to fetch task roles' });
      }
    }
  );

  fastify.get(
    '/api/llm/estimates',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: { 200: dataResponse(estimateMapsSchema), 500: errorSchema },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const data = llmTasksDb.getDurationEstimates(MIN_ESTIMATE_SAMPLES);
        return { success: true, data };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({ success: false, error: 'Failed to fetch LLM estimates' });
      }
    }
  );

  fastify.get(
    '/api/llm/tasks/stats',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: { 200: taskStatsResponse, 500: errorSchema },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const stats = llmTasksDb.getStats();
        const eta = computeQueueEta();
        const circuit = aggregateCircuitStatus();
        return { success: true, ...stats, eta, circuit };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to fetch LLM task stats',
        });
      }
    }
  );

  fastify.delete(
    '/api/llm/tasks',
    {
      preHandler: authorize(CAPABILITIES.contentLlm),
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(z.object({ ids: z.array(z.string()) })),
        response: { 200: successOnlySchema, 500: errorSchema },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { ids } = request.body as { ids: string[] };

        if (!ids || !Array.isArray(ids) || ids.length === 0) {
          return reply.status(400).send({
            success: false,
            error: 'ids array is required',
          });
        }

        llmTasksDb.bulkDelete(ids);
        return { success: true };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to delete LLM tasks',
        });
      }
    }
  );

  fastify.delete(
    '/api/llm/tasks/:id',
    {
      preHandler: authorize(CAPABILITIES.contentLlm),
      schema: {
        params: idParamsSchema,
        querystring: emptyRequestSchema,
        response: { 200: successOnlySchema, 500: errorSchema },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { id } = request.params as { id: string };
        llmTasksDb.bulkDelete([id]);
        return { success: true };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to delete LLM task',
        });
      }
    }
  );

  fastify.delete(
    '/api/llm/tasks/clear',
    {
      preHandler: authorize(CAPABILITIES.contentLlm),
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: { 200: successOnlySchema, 500: errorSchema },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        llmTasksDb.clearQueue();
        return { success: true };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to clear LLM task queue',
        });
      }
    }
  );

  fastify.patch(
    '/api/llm/tasks/:id/cancel',
    {
      preHandler: authorize(CAPABILITIES.contentLlm),
      schema: {
        params: idParamsSchema,
        querystring: emptyRequestSchema,
        response: { 200: successOnlySchema, 500: errorSchema },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { id } = request.params as { id: string };
        abortRunningTask(id);
        llmTasksDb.cancelTree(id);
        return { success: true };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to cancel LLM task',
        });
      }
    }
  );

  fastify.post(
    '/api/llm/tasks/:id/retry',
    {
      preHandler: authorize(CAPABILITIES.contentLlm),
      schema: {
        params: idParamsSchema,
        querystring: emptyRequestSchema,
        response: { 200: successOnlySchema, 500: errorSchema },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { id } = request.params as { id: string };
        llmTasksDb.retry(id);
        return { success: true };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to retry LLM task',
        });
      }
    }
  );

  fastify.post(
    '/api/llm/generate-existing',
    {
      preHandler: authorize(CAPABILITIES.contentLlm),
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: {
          200: responseObject(
            {
              success: { const: true },
              queued: { type: 'integer' },
              remaining: { type: 'integer' },
            },
            ['success', 'queued', 'remaining']
          ),
          403: errorSchema,
          500: errorSchema,
        },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      if (!isLlmFeatureEnabled()) {
        return reply.status(403).send({ success: false, error: 'LLM features are disabled' });
      }

      try {
        const rows = getFailedTestsWithoutAnalysis();
        const batch = rows.slice(0, BULK_REQUEUE_LIMIT);
        const queued = llmTasksDb.bulkCreateTestAnalysis(batch);
        const remaining = Math.max(0, rows.length - queued);

        return { success: true, queued, remaining };
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to queue analysis for existing failures',
        });
      }
    }
  );

  fastify.get(
    '/api/llm/task-progress/:taskId',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: taskIdParamsSchema,
        querystring: emptyRequestSchema,
        response: {
          200: {
            description: 'Server-sent event stream of LLM task progress.',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
              },
            },
          },
          404: errorSchema,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { taskId } = request.params as { taskId: string };
      const initialRow = llmTasksDb.getById(taskId);
      if (!initialRow) {
        return reply.status(404).send({ success: false, error: 'Task not found' });
      }

      const stream = openSseStream(fastify, request, reply, 'task-progress');
      const eventName = `task:${taskId}`;

      const sendUpdate = (row: LlmTaskRow): boolean => {
        const parsed = taskProgressEventSchema.safeParse(row);
        if (!parsed.success) {
          fastify.log.error(
            { taskId, issues: parsed.error.issues },
            'Invalid LLM task event payload'
          );
          stream.close();
          return false;
        }
        if (stream.event('update', parsed.data) && TERMINAL_STATUSES.has(row.status))
          stream.close();
        return !stream.closed;
      };
      const onUpdate = (row: LlmTaskRow) => {
        sendUpdate(row);
      };

      stream.onClose(() => llmTaskEvents.off(eventName, onUpdate));

      if (!sendUpdate(initialRow)) return;

      llmTaskEvents.on(eventName, onUpdate);
    }
  );

  fastify.get(
    '/api/llm/queue-events',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: {
          200: {
            description: 'Server-sent event stream of LLM queue changes.',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
              },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const stream = openSseStream(fastify, request, reply, 'queue-events');
      let coalesce: NodeJS.Timeout | undefined;

      const sendChanged = (): boolean => {
        const parsed = queueChangedEventSchema.safeParse({});
        if (!parsed.success) {
          fastify.log.error({ issues: parsed.error.issues }, 'Invalid LLM queue event payload');
          stream.close();
          return false;
        }
        return stream.event('changed', parsed.data);
      };
      const onChange = () => {
        if (stream.closed || coalesce) return;
        coalesce = setTimeout(() => {
          coalesce = undefined;
          sendChanged();
        }, 500);
      };

      stream.onClose(() => {
        if (coalesce) clearTimeout(coalesce);
        llmTaskEvents.off('task', onChange);
        llmTaskEvents.off('enqueue', onChange);
      });

      if (!sendChanged()) return;
      llmTaskEvents.on('task', onChange);
      llmTaskEvents.on('enqueue', onChange);
    }
  );

  fastify.get(
    '/api/llm/default-prompts',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: { 200: promptsResponse },
      },
    },
    async (_request: FastifyRequest, _reply: FastifyReply) => {
      const data: LlmDefaultPrompts = {
        systemPrompt: {
          content: TEST_ANALYSIS_SYSTEM_PROMPT,
          vars: [],
        },
        testAnalysisSystemPrompt: {
          content: TEST_ANALYSIS_SYSTEM_PROMPT,
          vars: [],
        },
        projectSummarySystemPrompt: {
          content: PROJECT_SUMMARY_SYSTEM_PROMPT,
          vars: [],
        },
        testAnalysisInstructions: {
          content: TEST_ANALYSIS_TASK_INSTRUCTIONS,
          vars: ['project', 'testTitle', 'filePath'],
        },
        reportSummaryPrompt: {
          content: REPORT_SUMMARY_TASK_INSTRUCTIONS,
          vars: ['reportId', 'project', 'totalFailures'],
        },
        projectSummaryInstructions: {
          content: PROJECT_SUMMARY_TASK_INSTRUCTIONS,
          vars: ['project', 'totalRuns', 'passingRuns'],
        },
        synthesizerDirective: { content: DEFAULT_SYNTHESIZER_DIRECTIVE, vars: [] },
        judgeDirective: { content: DEFAULT_JUDGE_DIRECTIVE, vars: [] },
        critiqueDirective: { content: DEFAULT_CRITIQUE_DIRECTIVE, vars: [] },
        reviseDirective: { content: DEFAULT_REVISE_DIRECTIVE, vars: [] },
        scorerDirective: { content: DEFAULT_SCORER_DIRECTIVE, vars: [] },
        screenshotParsePrompt: { content: DEFAULT_SCREENSHOT_PARSE_PROMPT, vars: [] },
      };

      return { success: true, data };
    }
  );
}
