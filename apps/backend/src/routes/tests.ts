import { CAPABILITIES, ROOT_CAUSE_CATEGORIES } from '@playwright-reports/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { buildTestAnalysisRequest } from '../lib/llm/queue/index.js';
import { getTaskEtaFinishAt } from '../lib/llm/queueEta.js';
import { QuarantineUpdateSchema, TestsQuerySchema } from '../lib/schemas/index.js';
import {
  llmTasksDb,
  regressionsDb,
  testAnalysisDb,
  testDb,
  toRegressionContext,
} from '../lib/service/db/index.js';
import { setFailureCategory } from '../lib/service/index.js';
import {
  isRootCauseCategory,
  testManagementService,
} from '../lib/service/test-management/index.js';
import { validationErrorDetails } from '../lib/validation/index.js';
import { withError } from '../lib/withError.js';
import { authorize } from './auth.js';

export function formatTestsQueryValidationError(
  validationError: FastifyRequest['validationError']
) {
  return {
    success: false,
    error: 'Invalid query parameters',
    issues: validationErrorDetails(validationError),
  };
}

const testRunResponseSchema = {
  type: 'object',
  required: ['runId', 'testId', 'fileId', 'project', 'reportId', 'outcome', 'createdAt'],
  properties: {
    runId: { type: 'string' },
    testId: { type: 'string' },
    fileId: { type: 'string' },
    project: { type: 'string' },
    reportId: { type: 'string' },
    outcome: { type: 'string' },
    duration: { type: 'number' },
    createdAt: { type: 'string' },
    failureDetails: { type: 'string' },
    failureCategory: { type: 'string' },
    failureCategorySource: {
      type: 'string',
      enum: ['heuristic', 'llm', 'manual', 'consensus'],
    },
    errorSignature: { type: 'string' },
    reportTitle: { type: 'string' },
    reportDisplayNumber: { type: 'integer' },
    hasTrace: { type: 'boolean' },
  },
  additionalProperties: true,
};

const testResponseSchema = {
  type: 'object',
  required: ['testId', 'fileId', 'filePath', 'project', 'title', 'createdAt', 'runs'],
  properties: {
    testId: { type: 'string' },
    fileId: { type: 'string' },
    filePath: { type: 'string' },
    project: { type: 'string' },
    title: { type: 'string' },
    createdAt: { type: 'string' },
    flakinessResetAt: { type: 'string', nullable: true },
    projectName: { type: 'string', nullable: true },
    suitePath: { type: 'string', nullable: true },
    tags: { type: 'string', nullable: true },
    latestAnnotations: { type: 'string', nullable: true },
    runs: { type: 'array', items: testRunResponseSchema },
  },
  additionalProperties: true,
};

const testErrorResponseSchema = {
  type: 'object',
  required: ['success', 'error'],
  properties: {
    success: { type: 'boolean', enum: [false] },
    error: { type: 'string' },
  },
};

const authErrorResponseSchema = {
  type: 'object',
  required: ['error'],
  properties: { error: { type: 'string' } },
};

const testMutationSuccessSchema = {
  type: 'object',
  required: ['success'],
  properties: { success: { type: 'boolean', enum: [true] } },
};

const testValidationErrorResponseSchema = {
  ...testErrorResponseSchema,
  properties: {
    ...testErrorResponseSchema.properties,
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['field', 'message'],
        properties: {
          field: { type: 'string' },
          message: { type: 'string' },
        },
      },
    },
  },
};

const testIdParamsSchema = {
  type: 'object',
  required: ['testId'],
  properties: { testId: { type: 'string' } },
};

const testProjectQuerySchema = {
  type: 'object',
  required: ['project'],
  properties: { project: { type: 'string' } },
};

const testMutationErrorsSchema = {
  400: testErrorResponseSchema,
  401: authErrorResponseSchema,
  403: authErrorResponseSchema,
  404: testErrorResponseSchema,
  500: testErrorResponseSchema,
};

const quarantineUpdateJsonSchema = {
  ...z.toJSONSchema(QuarantineUpdateSchema, { target: 'openapi-3.0', io: 'input' }),
  description: 'When isQuarantined is true, reason must contain a non-whitespace value.',
};

const updateFailureCategoryJsonSchema = {
  type: 'object',
  required: ['reportId', 'category'],
  properties: {
    reportId: { type: 'string' },
    category: { type: 'string', enum: ROOT_CAUSE_CATEGORIES },
  },
};

const testDetailResponseSchema = {
  type: 'object',
  required: [
    'testId',
    'fileId',
    'filePath',
    'project',
    'title',
    'createdAt',
    'isQuarantined',
    'stats',
    'runs',
    'failureGroups',
    'crossProject',
  ],
  properties: {
    testId: { type: 'string' },
    fileId: { type: 'string' },
    filePath: { type: 'string' },
    project: { type: 'string' },
    title: { type: 'string' },
    createdAt: { type: 'string' },
    isQuarantined: { type: 'boolean' },
    quarantineReason: { type: 'string' },
    quarantinedAt: { type: 'string' },
    flakinessScore: { type: 'number' },
    flakinessResetAt: { type: 'string' },
    stats: {
      type: 'object',
      required: ['totalRuns', 'passed', 'failed', 'flaky', 'skipped', 'passRate'],
      properties: {
        totalRuns: { type: 'integer' },
        passed: { type: 'integer' },
        failed: { type: 'integer' },
        flaky: { type: 'integer' },
        skipped: { type: 'integer' },
        passRate: { type: 'number' },
        firstRunAt: { type: 'string' },
        lastRunAt: { type: 'string' },
        duration: {
          type: 'object',
          required: ['mean', 'median', 'p95', 'stdDev', 'min', 'max'],
          properties: {
            mean: { type: 'number' },
            median: { type: 'number' },
            p95: { type: 'number' },
            stdDev: { type: 'number' },
            min: { type: 'number' },
            max: { type: 'number' },
          },
        },
      },
    },
    runs: { type: 'array', items: testRunResponseSchema },
    failureGroups: {
      type: 'array',
      items: {
        type: 'object',
        required: ['signature', 'count', 'sampleMessage', 'firstSeen', 'lastSeen', 'recentReports'],
        properties: {
          signature: { type: 'string' },
          category: { type: 'string' },
          count: { type: 'integer' },
          sampleMessage: { type: 'string' },
          firstSeen: { type: 'string' },
          lastSeen: { type: 'string' },
          recentReports: {
            type: 'array',
            items: {
              type: 'object',
              required: ['reportId'],
              properties: {
                reportId: { type: 'string' },
                title: { type: 'string' },
                displayNumber: { type: 'integer' },
              },
            },
          },
        },
      },
    },
    crossProject: {
      type: 'array',
      items: {
        type: 'object',
        required: ['project', 'fileId', 'totalRuns', 'isQuarantined'],
        properties: {
          project: { type: 'string' },
          fileId: { type: 'string' },
          totalRuns: { type: 'integer' },
          flakinessScore: { type: 'number' },
          isQuarantined: { type: 'boolean' },
          lastRunAt: { type: 'string' },
        },
      },
    },
    regression: {
      type: 'object',
      required: ['regressedAt', 'daysOpen', 'failureCount', 'flakyCount'],
      properties: {
        regressedAt: { type: 'string' },
        regressedAtCommit: { type: 'string' },
        lastGreenCommit: { type: 'string' },
        daysOpen: { type: 'number' },
        failureCount: { type: 'number' },
        flakyCount: { type: 'number' },
      },
    },
  },
};

const testAnalysisRowSchema = {
  type: 'object',
  required: [
    'id',
    'testId',
    'fileId',
    'project',
    'reportId',
    'attempt',
    'analysis',
    'category',
    'model',
    'reusedFromAnalysisId',
    'createdAt',
    'updatedAt',
    'inputTokens',
    'outputTokens',
    'totalTokens',
  ],
  properties: {
    id: { type: 'string' },
    testId: { type: 'string' },
    fileId: { type: 'string' },
    project: { type: 'string' },
    reportId: { type: 'string' },
    attempt: { type: 'integer' },
    analysis: { type: 'string', nullable: true },
    category: { type: 'string', nullable: true },
    model: { type: 'string', nullable: true },
    reusedFromAnalysisId: { type: 'string', nullable: true },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string', nullable: true },
    inputTokens: { type: 'integer', nullable: true },
    outputTokens: { type: 'integer', nullable: true },
    totalTokens: { type: 'integer', nullable: true },
  },
};

const analysisPendingSchema = {
  type: 'object',
  required: ['taskId', 'status', 'etaFinishAt'],
  properties: {
    taskId: { type: 'string' },
    status: { type: 'string' },
    etaFinishAt: { type: 'string', nullable: true },
  },
};

export async function registerTestsRoutes(fastify: FastifyInstance) {
  await fastify.register(async (fastify) => {
    fastify.addHook('preHandler', authorize(CAPABILITIES.view));

    const testsRouteOptions = {
      attachValidation: true,
      schema: {
        tags: ['Tests'],
        summary: 'List tests and their run history',
        security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
        querystring: z.toJSONSchema(TestsQuerySchema, { target: 'openapi-3.0', io: 'input' }),
        response: {
          200: {
            type: 'object',
            required: ['success', 'data', 'total', 'reportRefs'],
            properties: {
              success: { type: 'boolean', enum: [true] },
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['testId', 'fileId', 'filePath', 'project', 'title', 'createdAt'],
                  properties: {
                    testId: { type: 'string' },
                    fileId: { type: 'string' },
                    filePath: { type: 'string' },
                    project: { type: 'string' },
                    title: { type: 'string' },
                    createdAt: { type: 'string' },
                    isQuarantined: { type: 'boolean' },
                    quarantinedAt: { type: 'string' },
                    quarantineReason: { type: 'string' },
                    flakinessScore: { type: 'number' },
                    flakinessResetAt: { type: 'string' },
                    totalRuns: { type: 'integer' },
                    history: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['report', 'outcome'],
                        properties: {
                          report: { type: 'integer' },
                          outcome: { type: 'string' },
                        },
                      },
                    },
                    historyPassRate: { type: 'number' },
                    emaDuration: { type: 'number' },
                    lastRunAt: { type: 'string' },
                    tags: { type: 'array', items: { type: 'string' } },
                    annotations: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['type'],
                        properties: {
                          type: { type: 'string' },
                          description: { type: 'string' },
                        },
                      },
                    },
                    regression: {
                      type: 'object',
                      required: ['regressedAt', 'daysOpen', 'failureCount', 'flakyCount'],
                      properties: {
                        regressedAt: { type: 'string' },
                        regressedAtCommit: { type: 'string' },
                        lastGreenCommit: { type: 'string' },
                        daysOpen: { type: 'number' },
                        failureCount: { type: 'number' },
                        flakyCount: { type: 'number' },
                      },
                    },
                    regressionHighlights: {
                      type: 'object',
                      properties: {
                        newAtReportId: { type: 'string' },
                        resolvedAtReportId: { type: 'string' },
                      },
                    },
                  },
                },
              },
              total: { type: 'integer' },
              reportRefs: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['reportId', 'createdAt'],
                  properties: {
                    reportId: { type: 'string' },
                    createdAt: { type: 'string' },
                    displayNumber: { type: 'integer' },
                    title: { type: 'string' },
                  },
                },
              },
            },
          },
          400: {
            type: 'object',
            required: ['success', 'error', 'issues'],
            properties: {
              success: { type: 'boolean', enum: [false] },
              error: { type: 'string' },
              issues: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['field', 'message'],
                  properties: {
                    field: { type: 'string' },
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
          401: {
            type: 'object',
            required: ['error'],
            properties: { error: { type: 'string' } },
          },
          403: {
            type: 'object',
            required: ['error'],
            properties: { error: { type: 'string' } },
          },
          500: {
            type: 'object',
            required: ['success', 'error'],
            properties: {
              success: { type: 'boolean', enum: [false] },
              error: { type: 'string' },
            },
          },
        },
      },
    };

    const listTests = async (request: FastifyRequest, reply: FastifyReply) => {
      if (request.validationError) {
        return reply.status(400).send(formatTestsQueryValidationError(request.validationError));
      }
      const query = request.query as z.infer<typeof TestsQuerySchema>;
      const { project, from, to, search, slim: slimRaw } = query;

      try {
        const parsedTiers = query.tiers
          ? (query.tiers
              .split(',')
              .map((t) => t.trim())
              .filter((t) => t === 'stable' || t === 'flaky' || t === 'critical') as Array<
              'stable' | 'flaky' | 'critical'
            >)
          : undefined;
        const options = {
          status: query.status,
          tiers: parsedTiers,
          sort: query.sort,
          failureCategory: query.failureCategory || undefined,
          limit: query.limit ?? 100,
          offset: query.offset ?? 0,
          from,
          to,
          search,
          regressedOnly: query.regressedOnly === 'true',
          regressedSince: query.regressedSince || undefined,
          resolvedSince: query.resolvedSince || undefined,
          slim: slimRaw === '1',
        };

        const { data, total, reportRefs } = await testManagementService.getTests(project, options);

        const isSlim = slimRaw === '1';
        if (!isSlim && data.length > 0) {
          const keys = data.map((t) => ({
            testId: t.testId,
            fileId: t.fileId,
            project: t.project,
          }));
          const openMap = regressionsDb.getOpenForTests(keys);
          const onlyActiveFilter =
            options.regressedOnly && !options.regressedSince && !options.resolvedSince;
          const highlightMap = regressionsDb.getRegressionHighlightsForTests(
            keys,
            onlyActiveFilter ? undefined : from,
            onlyActiveFilter ? undefined : to
          );
          for (const t of data) {
            const k = `${t.testId}::${t.fileId}::${t.project}`;
            const reg = openMap.get(k);
            if (reg) t.regression = toRegressionContext(reg);
            const hl = highlightMap.get(k);
            if (hl) t.regressionHighlights = hl;
          }
        }

        return reply.send({ success: true, data, total, reportRefs });
      } catch (error) {
        fastify.log.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to fetch tests',
        });
      }
    };

    fastify.get('/api/tests', testsRouteOptions, listTests);

    fastify.get(
      '/api/test/:testId',
      {
        schema: {
          tags: ['Tests'],
          summary: 'Get test details and recent runs',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: {
            type: 'object',
            required: ['testId'],
            properties: { testId: { type: 'string' } },
          },
          querystring: {
            type: 'object',
            properties: { project: { type: 'string' } },
          },
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                data: testResponseSchema,
              },
            },
            401: authErrorResponseSchema,
            403: authErrorResponseSchema,
            404: testErrorResponseSchema,
            500: testErrorResponseSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project } = request.query as { project?: string };

        const lane = testDb.findByTestId(testId, project);
        if (!lane) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }

        const { result: test, error } = await withError(
          testManagementService.getTest(lane.testId, lane.fileId, lane.project)
        );

        if (error) {
          fastify.log.error(error);
          return reply.status(500).send({
            success: false,
            error: 'Failed to fetch test details',
          });
        }

        if (!test) {
          return reply.status(404).send({
            success: false,
            error: 'Test not found',
          });
        }

        return reply.send({ success: true, data: test });
      }
    );

    fastify.get(
      '/api/test/:testId/runs',
      {
        schema: {
          tags: ['Tests'],
          summary: 'Get a page of test runs',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: {
            type: 'object',
            required: ['testId'],
            properties: { testId: { type: 'string' } },
          },
          querystring: {
            type: 'object',
            properties: {
              project: { type: 'string', default: 'all' },
              before: { type: 'string' },
              limit: { type: 'integer', minimum: 1, default: 100 },
            },
          },
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                data: {
                  type: 'object',
                  required: ['runs', 'hasMore'],
                  properties: {
                    runs: { type: 'array', items: testRunResponseSchema },
                    hasMore: { type: 'boolean' },
                  },
                },
              },
            },
            400: testErrorResponseSchema,
            401: authErrorResponseSchema,
            403: authErrorResponseSchema,
            404: testErrorResponseSchema,
            500: testErrorResponseSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const {
          project = 'all',
          before,
          limit,
        } = request.query as { project?: string; before?: string; limit?: string };
        const parsedLimit = limit ? Number.parseInt(limit, 10) : 100;
        const pageLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100;

        const { result: runs, error } = await withError(
          testManagementService.getTestRunsPage(testId, project, { before, limit: pageLimit })
        );
        if (error) {
          fastify.log.error(error);
          return reply.status(500).send({ success: false, error: 'Failed to fetch test runs' });
        }
        if (!runs) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }
        return reply.send({ success: true, data: { runs, hasMore: runs.length >= pageLimit } });
      }
    );

    fastify.delete(
      '/api/test/:testId',
      {
        attachValidation: true,
        preHandler: authorize(CAPABILITIES.contentTests),
        schema: {
          tags: ['Tests'],
          summary: 'Delete a test and its run history',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: testIdParamsSchema,
          querystring: testProjectQuerySchema,
          response: {
            200: testMutationSuccessSchema,
            ...testMutationErrorsSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project } = request.query as { project: string };

        if (!project) {
          return reply
            .status(400)
            .send({ success: false, error: 'project query parameter is required' });
        }

        const lane = testDb.findByTestId(testId, project);
        if (!lane) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }

        const { error } = await withError(
          testManagementService.deleteTest(lane.testId, lane.fileId, lane.project)
        );

        if (error) {
          fastify.log.error(error);
          return reply.status(500).send({ success: false, error: 'Failed to delete test' });
        }

        return reply.send({ success: true });
      }
    );

    fastify.patch(
      '/api/test/:testId',
      {
        attachValidation: true,
        preHandler: authorize(CAPABILITIES.contentTests),
        schema: {
          tags: ['Tests'],
          summary: 'Update test quarantine status',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: testIdParamsSchema,
          querystring: testProjectQuerySchema,
          body: quarantineUpdateJsonSchema,
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                data: {
                  type: 'object',
                  required: ['testId', 'fileId', 'isQuarantined'],
                  properties: {
                    testId: { type: 'string' },
                    fileId: { type: 'string' },
                    isQuarantined: { type: 'boolean' },
                    reason: { type: 'string' },
                  },
                },
              },
            },
            400: testValidationErrorResponseSchema,
            401: authErrorResponseSchema,
            403: authErrorResponseSchema,
            404: testErrorResponseSchema,
            500: testErrorResponseSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project } = request.query as { project: string };

        if (!project) {
          return reply
            .status(400)
            .send({ success: false, error: 'project query parameter is required' });
        }

        const parsedBody = QuarantineUpdateSchema.safeParse(request.body);
        if (!parsedBody.success) {
          return reply.status(400).send({
            success: false,
            error: parsedBody.error.issues[0]?.message ?? 'Invalid request body',
            issues: parsedBody.error.issues.map((i) => ({
              field: i.path.join('.'),
              message: i.message,
            })),
          });
        }
        const body = parsedBody.data;

        const lane = testDb.findByTestId(testId, project);
        if (!lane) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }

        const { error } = await withError(
          testManagementService.updateQuarantineStatus(
            lane.testId,
            lane.fileId,
            lane.project,
            body.isQuarantined,
            body.reason
          )
        );

        if (error) {
          fastify.log.error(error);
          return reply.status(500).send({
            success: false,
            error: 'Failed to update quarantine status',
          });
        }

        return reply.send({
          success: true,
          data: {
            testId: lane.testId,
            fileId: lane.fileId,
            isQuarantined: body.isQuarantined,
            reason: body.reason,
          },
        });
      }
    );

    fastify.post(
      '/api/test/:testId/flakiness-reset',
      {
        attachValidation: true,
        preHandler: authorize(CAPABILITIES.contentTests),
        schema: {
          tags: ['Tests'],
          summary: 'Reset test flakiness history',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: testIdParamsSchema,
          querystring: testProjectQuerySchema,
          response: {
            200: testMutationSuccessSchema,
            ...testMutationErrorsSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project } = request.query as { project?: string };

        if (!project) {
          return reply
            .status(400)
            .send({ success: false, error: 'project query parameter is required' });
        }

        const lane = testDb.findByTestId(testId, project);
        if (!lane) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }

        const { error } = await withError(
          testManagementService.resetFlakiness(lane.testId, lane.fileId, lane.project)
        );

        if (error) {
          fastify.log.error(error);
          return reply
            .status(500)
            .send({ success: false, error: 'Failed to reset flakiness score' });
        }

        return reply.send({ success: true });
      }
    );

    fastify.delete(
      '/api/test/:testId/flakiness-reset',
      {
        attachValidation: true,
        preHandler: authorize(CAPABILITIES.contentTests),
        schema: {
          tags: ['Tests'],
          summary: 'Clear the test flakiness reset point',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: testIdParamsSchema,
          querystring: testProjectQuerySchema,
          response: {
            200: testMutationSuccessSchema,
            ...testMutationErrorsSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project } = request.query as { project?: string };

        if (!project) {
          return reply
            .status(400)
            .send({ success: false, error: 'project query parameter is required' });
        }

        const lane = testDb.findByTestId(testId, project);
        if (!lane) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }

        const { error } = await withError(
          testManagementService.clearFlakinessReset(lane.testId, lane.fileId, lane.project)
        );

        if (error) {
          fastify.log.error(error);
          return reply
            .status(500)
            .send({ success: false, error: 'Failed to clear flakiness reset' });
        }

        return reply.send({ success: true });
      }
    );

    fastify.get(
      '/api/test/:testId/detail',
      {
        schema: {
          tags: ['Tests'],
          summary: 'Get detailed test statistics and failure history',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: {
            type: 'object',
            required: ['testId'],
            properties: { testId: { type: 'string' } },
          },
          querystring: {
            type: 'object',
            properties: { project: { type: 'string' } },
          },
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                data: testDetailResponseSchema,
              },
            },
            401: authErrorResponseSchema,
            403: authErrorResponseSchema,
            404: testErrorResponseSchema,
            500: testErrorResponseSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project } = request.query as { project?: string };

        const lane = testDb.findByTestId(testId, project);
        if (!lane) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }

        const { result: detail, error } = await withError(
          testManagementService.getTestDetail(lane.testId, lane.fileId, lane.project)
        );

        if (error) {
          fastify.log.error(error);
          return reply.status(500).send({ success: false, error: 'Failed to fetch test detail' });
        }

        if (!detail) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }

        return reply.send({ success: true, data: detail });
      }
    );

    // GET /api/test/:testId/analysis - pre-computed LLM analysis for a test
    fastify.get(
      '/api/test/:testId/analysis',
      {
        schema: {
          tags: ['Tests'],
          summary: 'Get the latest analysis for a test in a project',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: {
            type: 'object',
            required: ['testId'],
            properties: { testId: { type: 'string' } },
          },
          querystring: {
            type: 'object',
            required: ['project'],
            properties: { project: { type: 'string' } },
          },
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                data: { ...testAnalysisRowSchema, nullable: true },
              },
            },
            400: testErrorResponseSchema,
            401: authErrorResponseSchema,
            403: authErrorResponseSchema,
            500: testErrorResponseSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project } = request.query as { project: string };

        if (!project) {
          return reply
            .status(400)
            .send({ success: false, error: 'project query parameter is required' });
        }

        const lane = testDb.findByTestId(testId, project);
        if (!lane) {
          return reply.send({ success: true, data: null });
        }

        try {
          const analysis = testAnalysisDb.getByTest(lane.testId, lane.fileId, lane.project);

          return reply.send({ success: true, data: analysis ?? null });
        } catch (error) {
          fastify.log.error(error);
          return reply.status(500).send({
            success: false,
            error: 'Failed to fetch test analysis',
          });
        }
      }
    );

    // GET /api/test-analysis/:testId - get LLM analysis for a test run (used by Playwright report viewer)
    fastify.get(
      '/api/test-analysis/:testId',
      {
        schema: {
          tags: ['Tests'],
          summary: 'Get test analysis and pending analysis status',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: {
            type: 'object',
            required: ['testId'],
            properties: { testId: { type: 'string' } },
          },
          querystring: {
            type: 'object',
            properties: { reportId: { type: 'string' } },
          },
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                data: {
                  anyOf: [
                    testAnalysisRowSchema,
                    {
                      type: 'object',
                      required: ['analysis', 'model', 'category'],
                      properties: {
                        analysis: { type: 'string' },
                        model: { type: 'string', nullable: true },
                        category: { type: 'string', nullable: true },
                      },
                    },
                    { type: 'object', nullable: true },
                  ],
                },
                pending: { ...analysisPendingSchema, nullable: true },
              },
            },
            401: authErrorResponseSchema,
            403: authErrorResponseSchema,
            500: testErrorResponseSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { reportId } = request.query as { reportId?: string };

        try {
          // retry takes precedence over the stored row: while a
          // retry-flagged task for this (testId, reportId) is still in flight,
          // surface it as pending so the viewer renders "regenerating…" instead
          // of the about-to-be-replaced analysis. Auto-queued (isRetry=0) tasks
          // do NOT preempt - those run as background fill-in and shouldn't hide
          // an existing analysis from the user.
          const retryPending = llmTasksDb.findInflightTestAnalysis(testId, reportId, {
            retryOnly: true,
          });

          if (retryPending) {
            return reply.send({
              success: true,
              data: null,
              pending: {
                taskId: retryPending.id,
                status: retryPending.status,
                etaFinishAt: getTaskEtaFinishAt(retryPending.id),
              },
            });
          }

          const analysis = reportId
            ? testAnalysisDb.getByTestAndReport(testId, reportId)
            : testAnalysisDb.getByTestAndReport(testId, '');

          if (analysis) {
            return reply.send({ success: true, data: analysis });
          }

          // Fall back to llm_tasks table - the SSE endpoint saves results there
          const taskRow = llmTasksDb.getLatestCompletedTestAnalysisResult(testId, reportId);

          if (taskRow) {
            return reply.send({ success: true, data: taskRow });
          }

          // No completed analysis yet - surface in-flight tasks so the report viewer
          // can render a loading state instead of nothing while the queue catches up.
          const pending = llmTasksDb.findInflightTestAnalysis(testId, reportId);

          return reply.send({
            success: true,
            data: null,
            pending: pending
              ? {
                  taskId: pending.id,
                  status: pending.status,
                  etaFinishAt: getTaskEtaFinishAt(pending.id),
                }
              : null,
          });
        } catch (error) {
          fastify.log.error(error);
          return reply.status(500).send({
            success: false,
            error: 'Failed to fetch test analysis',
          });
        }
      }
    );

    fastify.patch(
      '/api/test-analysis/:testId',
      {
        attachValidation: true,
        preHandler: authorize(CAPABILITIES.contentTests),
        schema: {
          tags: ['Tests'],
          summary: 'Set the root-cause category for a test analysis',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: testIdParamsSchema,
          querystring: {
            type: 'object',
            properties: { project: { type: 'string' } },
          },
          body: updateFailureCategoryJsonSchema,
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                data: {
                  type: 'object',
                  required: ['testId', 'reportId', 'category'],
                  properties: {
                    testId: { type: 'string' },
                    reportId: { type: 'string' },
                    category: { type: 'string', enum: ROOT_CAUSE_CATEGORIES },
                  },
                },
              },
            },
            400: testErrorResponseSchema,
            401: authErrorResponseSchema,
            403: authErrorResponseSchema,
            404: testErrorResponseSchema,
            500: testErrorResponseSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project } = request.query as { project?: string };
        const { reportId, category } = (request.body ?? {}) as {
          reportId?: string;
          category?: string;
        };

        if (!reportId) {
          return reply.status(400).send({ success: false, error: 'reportId is required' });
        }
        if (!category || !isRootCauseCategory(category)) {
          return reply.status(400).send({
            success: false,
            error: `category must be one of: ${ROOT_CAUSE_CATEGORIES.join(', ')}`,
          });
        }

        try {
          const updated = testAnalysisDb.setCategory(testId, reportId, category);

          // No analysis row yet (reused or task-only result) - seed one so the edit persists.
          if (updated === 0) {
            if (!project) {
              return reply
                .status(400)
                .send({ success: false, error: 'project query parameter is required' });
            }
            const lane = testDb.findByTestId(testId, project);
            if (!lane) {
              return reply.status(404).send({ success: false, error: 'Test not found' });
            }
            testAnalysisDb.upsert(
              lane.testId,
              lane.fileId,
              lane.project,
              reportId,
              undefined,
              category
            );
          }

          setFailureCategory(testId, reportId, category, 'manual');

          return reply.send({ success: true, data: { testId, reportId, category } });
        } catch (error) {
          fastify.log.error(error);
          return reply.status(500).send({ success: false, error: 'Failed to update category' });
        }
      }
    );

    // GET /api/test-analysis/:testId/prompt?reportId=...[&refresh=1]
    // The in-report Copy prompt button always passes refresh=1 and gets a
    // fresh build via the same shared builder the queue uses. Callers that
    // omit refresh get the stored llm_tasks.prompt from the latest completed
    // task (the verbatim text we sent on that run); CLI `analysis-prompt`
    // uses this path. Response `source` field is `'stored'` or `'fresh'`.
    fastify.get(
      '/api/test-analysis/:testId/prompt',
      {
        schema: {
          tags: ['Tests'],
          summary: 'Get a stored or freshly generated analysis prompt',
          security: [{ sessionCookie: [] }, { bearerAuth: [] }] as const,
          params: {
            type: 'object',
            required: ['testId'],
            properties: { testId: { type: 'string' } },
          },
          querystring: {
            type: 'object',
            required: ['reportId'],
            properties: {
              reportId: { type: 'string' },
              refresh: { type: 'string', enum: ['1', 'true'] },
            },
          },
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                data: {
                  anyOf: [
                    {
                      type: 'object',
                      required: ['prompt', 'source', 'taskId', 'model', 'completedAt'],
                      properties: {
                        prompt: { type: 'string' },
                        source: { type: 'string', enum: ['stored'] },
                        taskId: { type: 'string' },
                        model: { type: 'string', nullable: true },
                        completedAt: { type: 'string', nullable: true },
                      },
                    },
                    {
                      type: 'object',
                      required: ['prompt', 'source'],
                      properties: {
                        prompt: { type: 'string' },
                        source: { type: 'string', enum: ['fresh'] },
                        heuristicCategory: { type: 'string' },
                      },
                    },
                  ],
                },
              },
            },
            400: testErrorResponseSchema,
            401: authErrorResponseSchema,
            403: authErrorResponseSchema,
            404: testErrorResponseSchema,
            500: testErrorResponseSchema,
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { reportId, refresh } = request.query as { reportId?: string; refresh?: string };
        if (!reportId) {
          return reply
            .status(400)
            .send({ success: false, error: 'reportId query parameter is required' });
        }
        // `refresh=1` forces a fresh build, bypassing the stored task. Used by
        // the "Copy prompt (full)" button so the user always sees the prompt
        // the queue would build right now (with the latest evidence shape,
        // the latest history, etc.) - distinct from the verbatim historical
        // prompt the in-analysis Copy prompt button returns.
        const forceFresh = refresh === '1' || refresh === 'true';
        const task = forceFresh
          ? null
          : llmTasksDb.getLatestCompletedTestAnalysisTask(testId, reportId);
        if (task?.prompt) {
          return reply.send({
            success: true,
            data: {
              prompt: task.prompt,
              source: 'stored',
              taskId: task.id,
              model: task.model,
              completedAt: task.completedAt,
            },
          });
        }

        // No completed task - build a fresh would-be prompt. Resolve
        // (fileId, project) from `test_runs` so the shared builder has
        // everything it needs.
        const row = testDb.getRunByReportAndTest(reportId, testId);
        if (!row) {
          return reply.status(404).send({
            success: false,
            error: 'No test run found for this test+report',
          });
        }
        const built = await buildTestAnalysisRequest({
          testId,
          fileId: row.fileId,
          project: row.project,
          reportId,
        });
        if ('error' in built) {
          return reply.status(404).send({ success: false, error: built.error });
        }
        return reply.send({
          success: true,
          data: {
            prompt: built.debugPrompt,
            source: 'fresh',
            heuristicCategory: built.heuristicCategory,
          },
        });
      }
    );
  });
}
