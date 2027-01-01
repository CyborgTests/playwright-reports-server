import { randomUUID } from 'node:crypto';
import { CAPABILITIES, LLM_PROVIDER_TYPES, type LLMProviderType } from '@playwright-reports/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { decryptToken, encryptToken } from '../lib/githubSync/encryption.js';
import { deleteCircuit, resetCircuit } from '../lib/llm/circuitBreaker.js';
import { llmService } from '../lib/llm/index.js';
import { bedrockConfigError } from '../lib/llm/providers/bedrock.js';
import { llmAnalysisQueue } from '../lib/llm/queue/index.js';
import { applyPrimaryModel, toLlmModel } from '../lib/llm/registry.js';
import { type LlmModelRow, llmGroupsDb, llmModelsDb } from '../lib/service/db/index.js';
import { authorize } from './auth.js';

const MASK_RE = /^\*+$/;

export const ModelBodySchema = z.object({
  label: z.string().min(1, 'label is required'),
  provider: z.enum(LLM_PROVIDER_TYPES),
  baseUrl: z.string().min(1, 'baseUrl is required'),
  apiKey: z.string().optional(),
  model: z.string().min(1, 'model is required'),
  parallelRequests: z.number().int().min(1).max(10).optional(),
  maxTokens: z.number().int().positive().nullable().optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
  multimodalMode: z.enum(['auto', 'force', 'disabled']).optional(),
  testAnalysisTemperature: z.number().min(0).max(2).nullable().optional(),
  reportSummaryTemperature: z.number().min(0).max(2).nullable().optional(),
  projectSummaryTemperature: z.number().min(0).max(2).nullable().optional(),
  inputCostPerMTok: z.number().nonnegative().nullable().optional(),
  outputCostPerMTok: z.number().nonnegative().nullable().optional(),
  concurrencyGroupId: z.string().nullable().optional(),
  sourceModelId: z.string().optional(),
});

const UpdateBodySchema = ModelBodySchema.partial().extend({
  enabled: z.boolean().optional(),
});

const ReorderSchema = z.object({
  orderedIds: z.array(z.string()).min(1).max(100),
});

const DiscoverSchema = z.union([
  z.object({ modelId: z.string().min(1) }),
  z.object({
    provider: z.enum(LLM_PROVIDER_TYPES),
    baseUrl: z.string().min(1),
    apiKey: z.string().optional(),
  }),
]);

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
const ModelParamsSchema = z.object({ id: z.string().min(1) });
const modelErrorResponse = {
  type: 'object',
  required: ['error'],
  properties: {
    error: { type: 'string' },
    statusCode: { type: 'integer', const: 400 },
    message: { type: 'string' },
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
const llmModelResponse = {
  type: 'object',
  required: [
    'id',
    'label',
    'provider',
    'baseUrl',
    'apiKey',
    'model',
    'parallelRequests',
    'multimodalMode',
    'sortOrder',
    'isPrimary',
    'enabled',
    'concurrencyGroupId',
    'createdAt',
    'updatedAt',
  ],
  properties: {
    id: { type: 'string' },
    label: { type: 'string' },
    provider: { type: 'string', enum: [...LLM_PROVIDER_TYPES] },
    baseUrl: { type: 'string' },
    apiKey: { type: 'string' },
    model: { type: 'string' },
    parallelRequests: { type: 'integer' },
    maxTokens: { type: 'integer' },
    contextWindow: { type: 'integer' },
    multimodalMode: { type: 'string', enum: ['auto', 'force', 'disabled'] },
    testAnalysisTemperature: { type: 'number' },
    reportSummaryTemperature: { type: 'number' },
    projectSummaryTemperature: { type: 'number' },
    inputCostPerMTok: { type: 'number' },
    outputCostPerMTok: { type: 'number' },
    sortOrder: { type: 'integer' },
    isPrimary: { type: 'boolean' },
    enabled: { type: 'boolean' },
    concurrencyGroupId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    lastTestedAt: { type: 'string' },
    lastError: { type: 'string' },
    circuit: {
      type: 'object',
      required: ['state', 'retryAt'],
      properties: {
        state: { type: 'string', enum: ['closed', 'open', 'half-open'] },
        retryAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        reason: { type: 'string', enum: ['failures', 'rate_limit'] },
      },
    },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
} as const;

function nextSortOrder(): number {
  const rows = llmModelsDb.list();
  return rows.length === 0 ? 0 : Math.max(...rows.map((r) => r.sortOrder)) + 1;
}

function groupExists(id: string | null | undefined): boolean {
  return !id || !!llmGroupsDb.get(id);
}

function switchesBedrock(from: string, to: string): boolean {
  return (from === 'bedrock') !== (to === 'bedrock');
}

function savedBedrockError(baseUrl: string, model: string, apiKeyCipher: string | null) {
  return bedrockConfigError(baseUrl, model, decryptToken(apiKeyCipher) ?? null);
}

export async function registerLlmModelsRoutes(fastify: FastifyInstance) {
  await fastify.register(async (fastify) => {
    fastify.addHook('preHandler', authorize(CAPABILITIES.view));
    // The model registry is config - reads are allowed for any session (the queue
    // page shows model labels). Editing the registry is admin-only, but probing a
    // model connection is an operational action allowed for members.
    const llmConfig = { preHandler: authorize(CAPABILITIES.configLlm) };
    const testModel = { preHandler: authorize(CAPABILITIES.testLlmModel) };

    fastify.get(
      '/api/config/llm-models',
      {
        schema: { response: { 200: { type: 'array', items: llmModelResponse } } },
      },
      async () => {
        return llmModelsDb.list().map(toLlmModel);
      }
    );

    fastify.post(
      '/api/config/llm-models',
      {
        ...llmConfig,
        schema: {
          body: zodJsonSchema(ModelBodySchema),
          response: { 201: llmModelResponse, 400: modelErrorResponse },
        },
      },
      async (request, reply) => {
        const parsed = ModelBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid' });
        }
        const b = parsed.data;
        if (!groupExists(b.concurrencyGroupId)) {
          return reply.status(400).send({ error: 'concurrency group not found' });
        }
        const now = new Date().toISOString();
        let apiKeyCipher: string | null = null;
        if (b.apiKey && !MASK_RE.test(b.apiKey)) {
          apiKeyCipher = encryptToken(b.provider === 'bedrock' ? b.apiKey.trim() : b.apiKey);
        } else if (b.sourceModelId) {
          const sourceRow = llmModelsDb.get(b.sourceModelId);
          if (
            sourceRow?.baseUrl === b.baseUrl &&
            !switchesBedrock(sourceRow.provider, b.provider)
          ) {
            apiKeyCipher = sourceRow.apiKeyCipher;
          }
        }
        if (b.provider === 'bedrock') {
          const error = savedBedrockError(b.baseUrl, b.model, apiKeyCipher);
          if (error) return reply.status(400).send({ error });
        }
        const row: LlmModelRow = {
          id: randomUUID(),
          label: b.label,
          provider: b.provider,
          baseUrl: b.baseUrl,
          apiKeyCipher,
          model: b.model,
          parallelRequests: b.parallelRequests ?? 1,
          maxTokens: b.maxTokens ?? null,
          contextWindow: b.contextWindow ?? null,
          multimodalMode: b.multimodalMode ?? 'auto',
          testAnalysisTemperature: b.testAnalysisTemperature ?? null,
          reportSummaryTemperature: b.reportSummaryTemperature ?? null,
          projectSummaryTemperature: b.projectSummaryTemperature ?? null,
          inputCostPerMTok: b.inputCostPerMTok ?? null,
          outputCostPerMTok: b.outputCostPerMTok ?? null,
          sortOrder: nextSortOrder(),
          isPrimary: 0,
          enabled: 0,
          concurrencyGroupId: b.concurrencyGroupId ?? null,
          lastTestedAt: null,
          lastError: null,
          createdAt: now,
          updatedAt: now,
        };
        llmModelsDb.insert(row);
        llmAnalysisQueue.notifyConfigChanged();
        return reply.status(201).send(toLlmModel(row));
      }
    );

    fastify.post(
      '/api/config/llm-models/discover',
      {
        ...llmConfig,
        schema: {
          body: zodJsonSchema(DiscoverSchema),
          response: {
            200: {
              type: 'object',
              required: ['success'],
              properties: {
                success: { type: 'boolean' },
                error: { type: 'string' },
                models: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['id'],
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                      contextLength: { type: 'integer' },
                      inputCostPerMTok: { type: 'number' },
                      outputCostPerMTok: { type: 'number' },
                      isFree: { type: 'boolean' },
                      modality: { type: 'string' },
                    },
                  },
                },
              },
            },
            400: {
              anyOf: [
                {
                  type: 'object',
                  required: ['success', 'error'],
                  properties: {
                    success: { type: 'boolean', const: false },
                    error: { type: 'string' },
                  },
                },
                requestValidationErrorResponse,
              ],
            },
            404: {
              type: 'object',
              required: ['success', 'error'],
              properties: { success: { type: 'boolean', const: false }, error: { type: 'string' } },
            },
          },
        },
      },
      async (request, reply) => {
        const parsed = DiscoverSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send({ success: false, error: parsed.error.issues[0]?.message ?? 'invalid' });
        }
        const body = parsed.data;
        let creds: { provider: LLMProviderType; baseUrl: string; apiKey?: string };
        if ('modelId' in body) {
          const source = llmModelsDb.get(body.modelId);
          if (!source) return reply.status(404).send({ success: false, error: 'model not found' });
          creds = {
            provider: source.provider as LLMProviderType,
            baseUrl: source.baseUrl,
            apiKey: decryptToken(source.apiKeyCipher) ?? '',
          };
        } else {
          creds = { provider: body.provider, baseUrl: body.baseUrl, apiKey: body.apiKey };
        }
        return llmService.discoverModels(creds);
      }
    );

    fastify.post<{ Params: { id: string } }>(
      '/api/config/llm-models/:id/duplicate',
      {
        ...llmConfig,
        schema: {
          params: zodJsonSchema(ModelParamsSchema),
          response: {
            201: llmModelResponse,
            400: modelErrorResponse,
            404: modelErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const src = llmModelsDb.get(request.params.id);
        if (!src) return reply.status(404).send({ error: 'model not found' });
        if (src.provider === 'bedrock') {
          const error = savedBedrockError(src.baseUrl, src.model, src.apiKeyCipher);
          if (error) return reply.status(400).send({ error });
        }
        const now = new Date().toISOString();
        const copy: LlmModelRow = {
          ...src,
          id: randomUUID(),
          label: `${src.label} (copy)`,
          sortOrder: nextSortOrder(),
          isPrimary: 0,
          enabled: 0,
          lastTestedAt: null,
          lastError: null,
          createdAt: now,
          updatedAt: now,
        };
        llmModelsDb.insert(copy);
        return reply.status(201).send(toLlmModel(copy));
      }
    );

    fastify.patch<{ Params: { id: string } }>(
      '/api/config/llm-models/:id',
      {
        ...llmConfig,
        schema: {
          params: zodJsonSchema(ModelParamsSchema),
          body: zodJsonSchema(UpdateBodySchema),
          response: { 200: llmModelResponse, 400: modelErrorResponse, 404: modelErrorResponse },
        },
      },
      async (request, reply) => {
        const parsed = UpdateBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid' });
        }
        const existing = llmModelsDb.get(request.params.id);
        if (!existing) return reply.status(404).send({ error: 'model not found' });
        const b = parsed.data;
        if (b.concurrencyGroupId !== undefined && !groupExists(b.concurrencyGroupId)) {
          return reply.status(400).send({ error: 'concurrency group not found' });
        }

        const provider = b.provider ?? existing.provider;
        const switchingBedrock = switchesBedrock(existing.provider, provider);
        let apiKeyCipher = switchingBedrock ? null : existing.apiKeyCipher;
        if (b.apiKey !== undefined && !MASK_RE.test(b.apiKey)) {
          const key = provider === 'bedrock' ? b.apiKey.trim() : b.apiKey;
          apiKeyCipher = key ? encryptToken(key) : null;
        }
        if (provider === 'bedrock') {
          const error = savedBedrockError(
            b.baseUrl ?? existing.baseUrl,
            b.model ?? existing.model,
            apiKeyCipher
          );
          if (error) return reply.status(400).send({ error });
        }

        const connectionChanged =
          switchingBedrock ||
          b.baseUrl !== undefined ||
          b.model !== undefined ||
          apiKeyCipher !== existing.apiKeyCipher;
        const nextLastTested = connectionChanged ? null : existing.lastTestedAt;

        const willEnable = b.enabled === true && existing.enabled === 0;
        if (willEnable && !nextLastTested) {
          return reply
            .status(400)
            .send({ error: 'Test the connection before enabling this model' });
        }

        const next: Omit<LlmModelRow, 'id' | 'createdAt' | 'updatedAt'> = {
          label: b.label ?? existing.label,
          provider,
          baseUrl: b.baseUrl ?? existing.baseUrl,
          apiKeyCipher,
          model: b.model ?? existing.model,
          parallelRequests: b.parallelRequests ?? existing.parallelRequests,
          maxTokens: b.maxTokens !== undefined ? b.maxTokens : existing.maxTokens,
          contextWindow: b.contextWindow !== undefined ? b.contextWindow : existing.contextWindow,
          multimodalMode: b.multimodalMode ?? existing.multimodalMode,
          testAnalysisTemperature:
            b.testAnalysisTemperature !== undefined
              ? b.testAnalysisTemperature
              : existing.testAnalysisTemperature,
          reportSummaryTemperature:
            b.reportSummaryTemperature !== undefined
              ? b.reportSummaryTemperature
              : existing.reportSummaryTemperature,
          projectSummaryTemperature:
            b.projectSummaryTemperature !== undefined
              ? b.projectSummaryTemperature
              : existing.projectSummaryTemperature,
          inputCostPerMTok:
            b.inputCostPerMTok !== undefined ? b.inputCostPerMTok : existing.inputCostPerMTok,
          outputCostPerMTok:
            b.outputCostPerMTok !== undefined ? b.outputCostPerMTok : existing.outputCostPerMTok,
          sortOrder: existing.sortOrder,
          isPrimary: existing.isPrimary,
          enabled: b.enabled !== undefined ? (b.enabled ? 1 : 0) : existing.enabled,
          concurrencyGroupId:
            b.concurrencyGroupId !== undefined ? b.concurrencyGroupId : existing.concurrencyGroupId,
          lastTestedAt: nextLastTested,
          lastError: existing.lastError,
        };
        llmModelsDb.update(request.params.id, next);
        llmAnalysisQueue.notifyConfigChanged();

        if (connectionChanged || willEnable) resetCircuit(request.params.id);
        if (existing.isPrimary === 1) await applyPrimaryModel();
        return toLlmModel(llmModelsDb.get(request.params.id) as LlmModelRow);
      }
    );

    fastify.patch<{ Params: { id: string } }>(
      '/api/config/llm-models/:id/primary',
      {
        ...llmConfig,
        schema: {
          params: zodJsonSchema(ModelParamsSchema),
          response: {
            200: llmModelResponse,
            400: modelErrorResponse,
            404: modelErrorResponse,
            409: modelErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const model = llmModelsDb.get(request.params.id);
        if (!model) return reply.status(404).send({ error: 'model not found' });
        if (model.enabled !== 1) {
          return reply.status(409).send({ error: 'enable the model before making it primary' });
        }
        llmModelsDb.setPrimary(request.params.id);
        await applyPrimaryModel();
        return toLlmModel(llmModelsDb.get(request.params.id) as LlmModelRow);
      }
    );

    fastify.put(
      '/api/config/llm-models/order',
      {
        ...llmConfig,
        schema: {
          body: zodJsonSchema(ReorderSchema),
          response: { 200: { type: 'array', items: llmModelResponse }, 400: modelErrorResponse },
        },
      },
      async (request, reply) => {
        const parsed = ReorderSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({ error: 'orderedIds must be a non-empty string array' });
        }
        const orderedIds = parsed.data.orderedIds;
        const currentIds = llmModelsDb.list().map((m) => m.id);
        const sameSet =
          orderedIds.length === currentIds.length &&
          new Set(orderedIds).size === orderedIds.length &&
          orderedIds.every((id) => currentIds.includes(id));
        if (!sameSet) {
          return reply.status(400).send({ error: 'orderedIds must list every model exactly once' });
        }
        return llmModelsDb.reorder(orderedIds).map(toLlmModel);
      }
    );

    fastify.delete<{ Params: { id: string } }>(
      '/api/config/llm-models/:id',
      {
        ...llmConfig,
        schema: {
          params: zodJsonSchema(ModelParamsSchema),
          response: {
            200: {
              type: 'object',
              required: ['id', 'deleted'],
              properties: { id: { type: 'string' }, deleted: { type: 'boolean', const: true } },
            },
            400: modelErrorResponse,
            404: modelErrorResponse,
            409: modelErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const model = llmModelsDb.get(request.params.id);
        if (!model) return reply.status(404).send({ error: 'model not found' });
        if (model.isPrimary === 1) {
          return reply
            .status(409)
            .send({ error: 'cannot delete the primary model - make another model primary first' });
        }
        llmModelsDb.delete(request.params.id);
        deleteCircuit(request.params.id);
        llmAnalysisQueue.notifyConfigChanged();
        return { id: request.params.id, deleted: true };
      }
    );

    fastify.post<{ Params: { id: string } }>(
      '/api/config/llm-models/:id/test-connection',
      {
        ...testModel,
        schema: {
          params: zodJsonSchema(ModelParamsSchema),
          response: {
            200: {
              type: 'object',
              required: ['success'],
              properties: {
                success: { type: 'boolean' },
                error: { type: 'string' },
                models: { type: 'array', items: { type: 'string' } },
              },
            },
            400: modelErrorResponse,
            404: modelErrorResponse,
            409: modelErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const model = llmModelsDb.get(request.params.id);
        if (!model) return reply.status(404).send({ error: 'model not found' });

        const result = await llmService.testConnection({
          provider: model.provider as LLMProviderType,
          baseUrl: model.baseUrl,
          apiKey: decryptToken(model.apiKeyCipher) ?? '',
          model: model.model,
        });

        // Never apply a delayed probe to a replacement key, model or provider.
        const current = llmModelsDb.get(request.params.id);
        if (
          !current ||
          current.provider !== model.provider ||
          current.baseUrl !== model.baseUrl ||
          current.model !== model.model ||
          current.apiKeyCipher !== model.apiKeyCipher
        ) {
          return reply.status(409).send({ error: 'Model configuration changed. Test again.' });
        }

        if (result.success) {
          llmModelsDb.setLastTested(request.params.id, new Date().toISOString());
          resetCircuit(request.params.id);
        } else {
          llmModelsDb.setLastError(request.params.id, result.error ?? 'connection test failed');
        }
        return result;
      }
    );
  });
}
