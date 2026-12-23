/**
 * Routes exclusively consumed by the pwrs-cli (and the matching Claude Code
 * skill). Lives in its own file so the CLI's contract evolves without polluting
 * the dashboard routes, and so adding/removing CLI surface is a single-file
 * change.
 */
import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseFailureDetails } from '../lib/failure-clustering/extractors/failure-details.js';
import { FAILED_OUTCOMES } from '../lib/failure-clustering/types.js';
import { buildTestAnalysisRequest } from '../lib/llm/queue/index.js';
import {
  SubmitProjectSummaryRequestSchema,
  SubmitReportSummaryRequestSchema,
  SubmitTestAnalysisRequestSchema,
} from '../lib/schemas/index.js';
import {
  buildAttachmentUrls,
  buildClusterBrief,
  buildFailureCategories,
  buildProjectSummary,
  buildReportBrief,
  buildReportResolve,
  buildReportSummary,
  buildTestAnalysis,
  buildTestBrief,
  buildTestHistory,
  DEFAULT_HISTORY_LIMIT,
  MAX_HISTORY_LIMIT,
  resolveTestIdentity,
  resolveTestRun,
} from '../lib/service/cli-briefs.js';
import {
  failureSummaryDb,
  llmTasksDb,
  projectSummaryDb,
  regressionsDb,
  reportDb,
  testAnalysisDb,
  testDb,
} from '../lib/service/db/index.js';
import { setFailureCategory } from '../lib/service/index.js';
import { zodErrorResponse } from '../lib/validation/index.js';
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
const errorSchema = {
  type: 'object',
  properties: { success: { const: false }, error: { type: 'string' } },
  required: ['success', 'error'],
  additionalProperties: false,
} as const;
const responseObject = (properties: Record<string, object>, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const badRequestSchema = {
  anyOf: [
    responseObject(
      { statusCode: { const: 400 }, error: { type: 'string' }, message: { type: 'string' } },
      ['statusCode', 'error', 'message']
    ),
    errorSchema,
    {
      type: 'object',
      properties: {
        success: { const: false },
        error: { type: 'string' },
        issues: {
          type: 'array',
          items: responseObject({ field: { type: 'string' }, message: { type: 'string' } }, [
            'field',
            'message',
          ]),
        },
      },
      required: ['success', 'error', 'issues'],
      additionalProperties: false,
    },
  ],
};
const params = (shape: Record<string, z.ZodType>) => toInputJsonSchema(z.object(shape));
const query = (shape: Record<string, z.ZodType>) => toInputJsonSchema(z.object(shape));
const routeSchema = (
  parameters: object,
  querystring: object,
  response: Record<number, object> = {}
) => ({ schema: { params: parameters, querystring, response } });
const envelope = (data: object) => ({
  type: 'object',
  properties: { success: { const: true }, data },
  required: ['success', 'data'],
  additionalProperties: false,
});
const nullableString = { anyOf: [{ type: 'string' }, { type: 'null' }] } as const;
const testAnalysisResponse = envelope({
  type: 'object',
  properties: {
    testId: { type: 'string' },
    fileId: { type: 'string' },
    project: { type: 'string' },
    analysis: nullableString,
    model: nullableString,
    category: nullableString,
    createdAt: nullableString,
    updatedAt: nullableString,
  },
  required: [
    'testId',
    'fileId',
    'project',
    'analysis',
    'model',
    'category',
    'createdAt',
    'updatedAt',
  ],
  additionalProperties: false,
});
const testBriefSchema = {
  type: 'object',
  properties: {
    testId: { type: 'string' },
    fileId: { type: 'string' },
    project: { type: 'string' },
    title: { type: 'string' },
    filePath: { type: 'string' },
    signals: {
      type: 'object',
      properties: {
        quarantined: { type: 'boolean' },
        flakinessScore: { type: 'number' },
        flakyTier: { enum: ['stable', 'flaky', 'critical'] },
        signatureOccurrenceCount: { type: 'integer' },
        signatureFirstSeen: { type: 'string' },
      },
      required: ['quarantined', 'flakinessScore', 'flakyTier', 'signatureOccurrenceCount'],
      additionalProperties: false,
    },
    latestFailure: {
      anyOf: [
        {
          type: 'object',
          properties: {
            error: { type: 'string' },
            category: { type: 'string' },
            signature: { type: 'string' },
            location: {
              type: 'object',
              properties: {
                file: { type: 'string' },
                line: { type: 'integer' },
                column: { type: 'integer' },
              },
              required: ['file'],
              additionalProperties: false,
            },
            appFrame: { type: 'string' },
            reportId: { type: 'string' },
            reportUrl: nullableString,
            createdAt: { type: 'string' },
            attachments: {
              type: 'object',
              properties: {
                screenshotUrl: { type: 'string' },
                errorContextUrl: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          required: ['error', 'reportId', 'createdAt'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
    llmAnalysis: {
      anyOf: [
        {
          type: 'object',
          properties: {
            rootCause: { type: 'string' },
            fix: { type: 'string' },
            model: { type: 'string' },
          },
          required: ['rootCause', 'fix'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
    feedback: {
      anyOf: [
        {
          type: 'object',
          properties: { comment: { type: 'string' }, updatedAt: { type: 'string' } },
          required: ['comment', 'updatedAt'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
    cluster: {
      anyOf: [
        {
          type: 'object',
          properties: {
            id: { type: 'string' },
            kind: { enum: ['fixture', 'selector', 'frame', 'signature', 'unmatched'] },
            name: { type: 'string' },
            sampleError: { type: 'string' },
            otherTests: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  testId: { type: 'string' },
                  fileId: { type: 'string' },
                  project: { type: 'string' },
                  title: { type: 'string' },
                },
                required: ['testId', 'fileId', 'project', 'title'],
                additionalProperties: false,
              },
            },
            otherTestsTotal: { type: 'integer' },
            otherTestsTruncated: { type: 'boolean' },
          },
          required: [
            'id',
            'kind',
            'name',
            'sampleError',
            'otherTests',
            'otherTestsTotal',
            'otherTestsTruncated',
          ],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
    regression: {
      anyOf: [
        {
          type: 'object',
          properties: {
            id: { type: 'string' },
            regressedAtReportId: { type: 'string' },
            regressedAtDisplayNumber: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
            regressedAtCreatedAt: { type: 'string' },
            regressedAtCommit: nullableString,
            regressedAtCategory: nullableString,
            lastGreenReportId: nullableString,
            lastGreenDisplayNumber: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
            lastGreenCreatedAt: nullableString,
            lastGreenCommit: nullableString,
            daysOpen: { type: 'number' },
            failureCount: { type: 'integer' },
            flakyCount: { type: 'integer' },
          },
          required: [
            'id',
            'regressedAtReportId',
            'regressedAtDisplayNumber',
            'regressedAtCreatedAt',
            'regressedAtCommit',
            'regressedAtCategory',
            'lastGreenReportId',
            'lastGreenDisplayNumber',
            'lastGreenCreatedAt',
            'lastGreenCommit',
            'daysOpen',
            'failureCount',
            'flakyCount',
          ],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
  },
  required: [
    'testId',
    'fileId',
    'project',
    'title',
    'filePath',
    'signals',
    'latestFailure',
    'llmAnalysis',
    'feedback',
    'cluster',
    'regression',
  ],
  additionalProperties: false,
};
const testBriefResponse = envelope(testBriefSchema);
const reportBriefEntrySchema = {
  type: 'object',
  properties: {
    testId: { type: 'string' },
    fileId: { type: 'string' },
    project: { type: 'string' },
    title: { type: 'string' },
    filePath: { type: 'string' },
    category: { type: 'string' },
    errorFirstLine: { type: 'string' },
  },
  required: ['testId', 'fileId', 'project', 'title', 'filePath'],
  additionalProperties: false,
};
const reportBriefBaseProperties = {
  reportId: { type: 'string' },
  displayNumber: { type: 'integer' },
  title: { type: 'string' },
  project: { type: 'string' },
  createdAt: { type: 'string' },
  reportUrl: nullableString,
  stats: {
    type: 'object',
    properties: {
      total: { type: 'integer' },
      passed: { type: 'integer' },
      failed: { type: 'integer' },
      flaky: { type: 'integer' },
      skipped: { type: 'integer' },
    },
    required: ['total', 'passed', 'failed', 'flaky', 'skipped'],
    additionalProperties: false,
  },
  clusterSummary: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        kind: { enum: ['fixture', 'selector', 'frame', 'signature', 'unmatched'] },
        name: { type: 'string' },
        sampleError: { type: 'string' },
        testCount: { type: 'integer' },
        testIds: { type: 'array', items: { type: 'string' } },
        sampleFailedTests: { type: 'array', items: reportBriefEntrySchema },
      },
      required: ['id', 'kind', 'name', 'sampleError', 'testCount', 'testIds', 'sampleFailedTests'],
      additionalProperties: false,
    },
  },
  unclusteredFailures: { type: 'integer' },
  failedTestsTruncated: { type: 'boolean' },
  regressions: {
    anyOf: [
      {
        type: 'object',
        properties: { newHere: { type: 'integer' }, resolvedHere: { type: 'integer' } },
        required: ['newHere', 'resolvedHere'],
        additionalProperties: false,
      },
      { type: 'null' },
    ],
  },
  runContext: {
    type: 'object',
    properties: {
      gitCommit: {
        type: 'object',
        properties: {
          hash: { type: 'string' },
          shortHash: { type: 'string' },
          branch: { type: 'string' },
          subject: { type: 'string' },
        },
        additionalProperties: false,
      },
      ciBuild: {
        type: 'object',
        properties: {
          buildHref: { type: 'string' },
          commitHref: { type: 'string' },
          commitHash: { type: 'string' },
        },
        additionalProperties: false,
      },
      appCommit: { type: 'string' },
      appVersion: { type: 'string' },
      releaseVersion: { type: 'string' },
      deployedSha: { type: 'string' },
    },
    additionalProperties: false,
  },
};
const reportBriefRequired = [
  'reportId',
  'project',
  'createdAt',
  'reportUrl',
  'stats',
  'clusterSummary',
  'unclusteredFailures',
  'failedTestsTruncated',
  'regressions',
];
const reportBriefResponse = envelope({
  oneOf: [
    {
      type: 'object',
      properties: {
        ...reportBriefBaseProperties,
        mode: { const: 'summary' },
        sampleUnclusteredFailures: { type: 'array', items: reportBriefEntrySchema },
      },
      required: [...reportBriefRequired, 'mode', 'sampleUnclusteredFailures'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        ...reportBriefBaseProperties,
        mode: { const: 'full' },
        failedTests: { type: 'array', items: testBriefSchema },
      },
      required: [...reportBriefRequired, 'mode', 'failedTests'],
      additionalProperties: false,
    },
  ],
});
const clusterAnchorSchema = {
  oneOf: [
    {
      type: 'object',
      properties: {
        kind: { const: 'fixture' },
        verb: { type: 'string' },
        phase: { enum: ['beforeAll', 'beforeEach', 'afterAll', 'afterEach'] },
        filePath: { type: 'string' },
      },
      required: ['kind', 'verb', 'phase', 'filePath'],
      additionalProperties: false,
    },
    ...(['selector', 'frame', 'signature'] as const).map((kind) => ({
      type: 'object',
      properties: { kind: { const: kind }, verb: { type: 'string' }, [kind]: { type: 'string' } },
      required: ['kind', 'verb', kind],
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
};
const clusterBriefResponse = envelope({
  type: 'object',
  properties: {
    cluster: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        kind: { enum: ['fixture', 'selector', 'frame', 'signature', 'unmatched'] },
        name: { type: 'string' },
        sampleError: { type: 'string' },
        category: { type: 'string' },
        confidence: { enum: ['high', 'medium', 'low'] },
        testCount: { type: 'integer' },
        failureCount: { type: 'integer' },
        anchor: clusterAnchorSchema,
      },
      required: [
        'id',
        'kind',
        'name',
        'sampleError',
        'confidence',
        'testCount',
        'failureCount',
        'anchor',
      ],
      additionalProperties: false,
    },
    members: { type: 'array', items: testBriefSchema },
    membersTruncated: { type: 'boolean' },
    regressionContext: {
      anyOf: [
        {
          type: 'object',
          properties: {
            membersInRegression: { type: 'integer' },
            totalMembers: { type: 'integer' },
            sharedRegressionCommit: nullableString,
            earliestRegression: nullableString,
          },
          required: [
            'membersInRegression',
            'totalMembers',
            'sharedRegressionCommit',
            'earliestRegression',
          ],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
  },
  required: ['cluster', 'members', 'membersTruncated', 'regressionContext'],
  additionalProperties: false,
});
const perFileStepSchema = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    duration: { type: 'number' },
    startTime: { anyOf: [{ type: 'string' }, { type: 'number' }] },
    location: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        line: { type: 'integer' },
        column: { type: 'integer' },
      },
      additionalProperties: false,
    },
    count: { type: 'integer' },
    skipped: { type: 'boolean' },
    attachments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          path: { type: 'string' },
          contentType: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    steps: { type: 'array', items: { $ref: '#/definitions/PerFileStep' } },
    error: {
      type: 'object',
      properties: { message: { type: 'string' } },
      additionalProperties: false,
    },
    snippet: { type: 'string' },
  },
  additionalProperties: false,
};
const failureContextResponse = {
  ...envelope({
    type: 'object',
    properties: {
      markdown: { type: 'string' },
      segments: {
        type: 'object',
        properties: {
          segments: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                role: { enum: ['system', 'user'] },
                stable: { type: 'boolean' },
                content: { type: 'string' },
                images: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      data: { type: 'string' },
                      mediaType: { type: 'string' },
                      source: { type: 'string' },
                    },
                    required: ['data', 'mediaType'],
                    additionalProperties: false,
                  },
                },
              },
              required: ['id', 'role', 'stable', 'content'],
              additionalProperties: false,
            },
          },
        },
        required: ['segments'],
        additionalProperties: false,
      },
      heuristicCategory: { type: 'string' },
      attachments: {
        type: 'object',
        properties: { screenshotUrl: { type: 'string' }, errorContextUrl: { type: 'string' } },
        additionalProperties: false,
      },
      evidence: {
        anyOf: [
          {
            type: 'object',
            properties: {
              errorMessage: { type: 'string' },
              stackTrace: { type: 'string' },
              testSourceFrame: { type: 'string' },
              pageSnapshot: { type: 'string' },
              stdout: { type: 'string' },
              stderr: { type: 'string' },
              gitDiff: { type: 'string' },
              stepTree: { type: 'array', items: { $ref: '#/definitions/PerFileStep' } },
              testMeta: {
                type: 'object',
                properties: {
                  titlePath: { type: 'array', items: { type: 'string' } },
                  tags: { type: 'array', items: { type: 'string' } },
                  annotations: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: { type: { type: 'string' }, description: { type: 'string' } },
                      additionalProperties: false,
                    },
                  },
                },
                additionalProperties: false,
              },
              gitCommit: {
                type: 'object',
                properties: {
                  hash: { type: 'string' },
                  shortHash: { type: 'string' },
                  branch: { type: 'string' },
                  subject: { type: 'string' },
                },
                additionalProperties: false,
              },
              ciBuild: {
                type: 'object',
                properties: {
                  buildHref: { type: 'string' },
                  commitHref: { type: 'string' },
                  commitHash: { type: 'string' },
                },
                additionalProperties: false,
              },
              environment: {
                type: 'object',
                properties: {
                  browserName: { type: 'string' },
                  browserChannel: { type: 'string' },
                  viewport: {
                    type: 'object',
                    properties: { width: { type: 'number' }, height: { type: 'number' } },
                    required: ['width', 'height'],
                    additionalProperties: false,
                  },
                  baseURL: { type: 'string' },
                  userAgent: { type: 'string' },
                  locale: { type: 'string' },
                  timezone: { type: 'string' },
                  sdkLanguage: { type: 'string' },
                  playwrightVersion: { type: 'string' },
                },
                additionalProperties: false,
              },
              consoleEvents: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    level: { enum: ['error', 'warning', 'log', 'info', 'debug', 'trace'] },
                    text: { type: 'string' },
                    timestamp: { type: 'number' },
                    location: {
                      type: 'object',
                      properties: { url: { type: 'string' }, lineNumber: { type: 'integer' } },
                      additionalProperties: false,
                    },
                  },
                  required: ['level', 'text'],
                  additionalProperties: false,
                },
              },
              networkEvents: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    method: { type: 'string' },
                    url: { type: 'string' },
                    status: { type: 'number' },
                    requestHeaders: { type: 'object', additionalProperties: { type: 'string' } },
                    responseHeaders: { type: 'object', additionalProperties: { type: 'string' } },
                    requestBody: { type: 'string' },
                    responseBody: { type: 'string' },
                    failureText: { type: 'string' },
                    pending: { type: 'boolean' },
                    timestamp: { type: 'number' },
                  },
                  required: ['method', 'url'],
                  additionalProperties: false,
                },
              },
              actionLog: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    action: { type: 'string' },
                    namespace: { type: 'string' },
                    target: { type: 'string' },
                    startTime: { type: 'number' },
                    endTime: { type: 'number' },
                    error: { type: 'string' },
                  },
                  required: ['action'],
                  additionalProperties: false,
                },
              },
            },
            required: ['errorMessage', 'consoleEvents', 'networkEvents', 'actionLog'],
            additionalProperties: false,
          },
          { type: 'null' },
        ],
      },
      meta: {
        type: 'object',
        properties: {
          testId: { type: 'string' },
          fileId: { type: 'string' },
          project: { type: 'string' },
          reportId: { type: 'string' },
        },
        required: ['testId', 'fileId', 'project', 'reportId'],
        additionalProperties: false,
      },
    },
    required: ['markdown', 'segments', 'heuristicCategory', 'evidence', 'meta'],
    additionalProperties: false,
  }),
  definitions: { PerFileStep: perFileStepSchema },
};
const testHistoryResponse = envelope({
  type: 'object',
  properties: {
    testId: { type: 'string' },
    fileId: { type: 'string' },
    project: { type: 'string' },
    title: { type: 'string' },
    filePath: { type: 'string' },
    totalReturned: { type: 'integer' },
    appliedLimit: { type: 'integer' },
    limitClamped: { type: 'boolean' },
    hasMore: { type: 'boolean' },
    stats: {
      type: 'object',
      properties: {
        runs: { type: 'integer' },
        passed: { type: 'integer' },
        failed: { type: 'integer' },
        flaky: { type: 'integer' },
        skipped: { type: 'integer' },
      },
      required: ['runs', 'passed', 'failed', 'flaky', 'skipped'],
      additionalProperties: false,
    },
    signatureGroups: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          signature: { type: 'string' },
          category: { type: 'string' },
          count: { type: 'integer' },
          firstSeen: { type: 'string' },
          lastSeen: { type: 'string' },
        },
        required: ['signature', 'count', 'firstSeen', 'lastSeen'],
        additionalProperties: false,
      },
    },
    runs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          reportId: { type: 'string' },
          reportDisplayNumber: { type: 'integer' },
          reportTitle: { type: 'string' },
          outcome: { enum: ['passed', 'failed', 'flaky', 'skipped'] },
          durationMs: { type: 'number' },
          errorSignature: { type: 'string' },
          category: { type: 'string' },
          createdAt: { type: 'string' },
        },
        required: ['reportId', 'outcome', 'createdAt'],
        additionalProperties: false,
      },
    },
  },
  required: [
    'testId',
    'fileId',
    'project',
    'title',
    'filePath',
    'totalReturned',
    'appliedLimit',
    'limitClamped',
    'hasMore',
    'stats',
    'signatureGroups',
    'runs',
  ],
  additionalProperties: false,
});
const analysisPromptResponse = envelope({
  type: 'object',
  properties: {
    markdown: { type: 'string' },
    taskId: { type: 'string' },
    model: nullableString,
    completedAt: nullableString,
    status: { type: 'string' },
    category: nullableString,
    analysisText: nullableString,
    meta: {
      type: 'object',
      properties: {
        testId: { type: 'string' },
        fileId: { type: 'string' },
        project: { type: 'string' },
        reportId: { type: 'string' },
      },
      required: ['testId', 'fileId', 'project', 'reportId'],
      additionalProperties: false,
    },
  },
  required: [
    'markdown',
    'taskId',
    'model',
    'completedAt',
    'status',
    'category',
    'analysisText',
    'meta',
  ],
  additionalProperties: false,
});
const reportSummaryResponse = envelope({
  type: 'object',
  properties: {
    reportId: { type: 'string' },
    project: { type: 'string' },
    displayNumber: { type: 'integer' },
    hasFailures: { type: 'boolean' },
    summary: {
      anyOf: [
        {
          type: 'object',
          properties: {
            reportId: { type: 'string' },
            project: { type: 'string' },
            totalFailures: { type: 'integer' },
            categories: { type: 'object', additionalProperties: { type: 'integer' } },
            llmSummary: nullableString,
            llmSummaryStructured: {
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    verdict: { enum: ['isolated', 'clustered', 'widespread', 'systemic'] },
                    summary: { type: 'string' },
                    sections: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          heading: { type: 'string' },
                          body: { type: 'string' },
                          impact: { enum: ['high', 'medium', 'low'] },
                          codeRefs: {
                            type: 'array',
                            items: {
                              type: 'object',
                              properties: {
                                kind: { enum: ['test', 'file'] },
                                label: { type: 'string' },
                                testId: { type: 'string' },
                                fileId: { type: 'string' },
                                filePath: { type: 'string' },
                                project: { type: 'string' },
                                line: { type: 'integer' },
                              },
                              required: ['kind', 'label'],
                              additionalProperties: false,
                            },
                          },
                        },
                        required: ['heading', 'body'],
                        additionalProperties: false,
                      },
                    },
                    reportId: { type: 'string' },
                  },
                  required: ['verdict', 'summary', 'sections'],
                  additionalProperties: false,
                },
                { type: 'null' },
              ],
            },
            llmModel: nullableString,
            createdAt: { type: 'string' },
            updatedAt: nullableString,
          },
          required: [
            'reportId',
            'project',
            'totalFailures',
            'categories',
            'llmSummary',
            'llmSummaryStructured',
            'llmModel',
            'createdAt',
            'updatedAt',
          ],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
    regressions: {
      anyOf: [
        {
          type: 'object',
          properties: { newHere: { type: 'integer' }, resolvedHere: { type: 'integer' } },
          required: ['newHere', 'resolvedHere'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
  },
  required: ['reportId', 'project', 'displayNumber', 'hasFailures', 'summary', 'regressions'],
  additionalProperties: false,
});
const projectSummaryResponse = envelope({
  type: 'object',
  properties: {
    project: { type: 'string' },
    summary: {
      anyOf: [
        {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            structured: {
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    verdict: { enum: ['healthy', 'stabilizing', 'degrading', 'failing'] },
                    summary: { type: 'string' },
                    sections: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          heading: { type: 'string' },
                          body: { type: 'string' },
                          codeRefs: {
                            type: 'array',
                            items: {
                              type: 'object',
                              properties: {
                                kind: { enum: ['test', 'file'] },
                                label: { type: 'string' },
                                testId: { type: 'string' },
                                fileId: { type: 'string' },
                                filePath: { type: 'string' },
                                project: { type: 'string' },
                                reportId: { type: 'string' },
                                line: { type: 'integer' },
                              },
                              required: ['kind', 'label'],
                              additionalProperties: false,
                            },
                          },
                        },
                        required: ['heading', 'body'],
                        additionalProperties: false,
                      },
                    },
                    latestReportId: { type: 'string' },
                  },
                  required: ['verdict', 'summary', 'sections'],
                  additionalProperties: false,
                },
                { type: 'null' },
              ],
            },
            model: { type: 'string' },
            lastReportId: nullableString,
            reportCount: { type: 'integer' },
            firstReportAt: nullableString,
            lastReportAt: nullableString,
            updatedAt: { type: 'string' },
          },
          required: [
            'summary',
            'structured',
            'model',
            'lastReportId',
            'reportCount',
            'firstReportAt',
            'lastReportAt',
            'updatedAt',
          ],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
  },
  required: ['project', 'summary'],
  additionalProperties: false,
});
const reportResolveResponse = envelope({
  type: 'object',
  properties: {
    displayNumber: { type: 'integer' },
    project: nullableString,
    matches: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          reportId: { type: 'string' },
          project: { type: 'string' },
          title: { type: 'string' },
          displayNumber: { type: 'integer' },
          createdAt: { type: 'string' },
          reportUrl: nullableString,
        },
        required: ['reportId', 'project', 'displayNumber', 'createdAt', 'reportUrl'],
        additionalProperties: false,
      },
    },
  },
  required: ['displayNumber', 'project', 'matches'],
  additionalProperties: false,
});
const proximityResponse = envelope({
  type: 'object',
  properties: {
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          testId: { type: 'string' },
          filePath: { type: 'string' },
          line: { type: 'integer' },
          column: { type: 'integer' },
        },
        required: ['testId'],
        additionalProperties: false,
      },
    },
  },
  required: ['rows'],
  additionalProperties: false,
});
const regressionListResponse = envelope({
  type: 'object',
  properties: {
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          testId: { type: 'string' },
          fileId: { type: 'string' },
          project: { type: 'string' },
          title: nullableString,
          filePath: nullableString,
          regressedAtReportId: { type: 'string' },
          regressedAtDisplayNumber: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          regressedAtCreatedAt: { type: 'string' },
          regressedAtCommit: nullableString,
          regressedAtCategory: nullableString,
          lastGreenReportId: nullableString,
          lastGreenDisplayNumber: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          lastGreenCreatedAt: nullableString,
          lastGreenCommit: nullableString,
          recoveredAtReportId: nullableString,
          recoveredAtCreatedAt: nullableString,
          recoveredAtCommit: nullableString,
          daysOpen: { type: 'number' },
          failureCount: { type: 'integer' },
          flakyCount: { type: 'integer' },
          isActive: { type: 'boolean' },
        },
        required: [
          'id',
          'testId',
          'fileId',
          'project',
          'title',
          'filePath',
          'regressedAtReportId',
          'regressedAtDisplayNumber',
          'regressedAtCreatedAt',
          'regressedAtCommit',
          'regressedAtCategory',
          'lastGreenReportId',
          'lastGreenDisplayNumber',
          'lastGreenCreatedAt',
          'lastGreenCommit',
          'recoveredAtReportId',
          'recoveredAtCreatedAt',
          'recoveredAtCommit',
          'daysOpen',
          'failureCount',
          'flakyCount',
          'isActive',
        ],
        additionalProperties: false,
      },
    },
    total: { type: 'integer' },
    hasMore: { type: 'boolean' },
  },
  required: ['rows', 'total', 'hasMore'],
  additionalProperties: false,
});
const categoriesResponse = envelope({
  type: 'object',
  properties: {
    project: nullableString,
    categories: {
      type: 'array',
      items: responseObject({ category: { type: 'string' }, occurrences: { type: 'integer' } }, [
        'category',
        'occurrences',
      ]),
    },
  },
  required: ['project', 'categories'],
  additionalProperties: false,
});
const analysisSubmitResponse = envelope(
  responseObject(
    {
      testId: { type: 'string' },
      fileId: { type: 'string' },
      project: { type: 'string' },
      reportId: { type: 'string' },
      model: { type: 'string' },
      category: nullableString,
      updatedAt: { type: 'string' },
      overwrote: { type: 'boolean' },
    },
    ['testId', 'fileId', 'project', 'reportId', 'model', 'updatedAt', 'overwrote']
  )
);
const reportSummarySubmitResponse = envelope(
  responseObject(
    {
      reportId: { type: 'string' },
      project: { type: 'string' },
      model: { type: 'string' },
      updatedAt: { type: 'string' },
      overwrote: { type: 'boolean' },
    },
    ['reportId', 'project', 'model', 'overwrote']
  )
);
const projectSummarySubmitResponse = envelope(
  responseObject(
    {
      project: { type: 'string' },
      model: { type: 'string' },
      updatedAt: { type: 'string' },
      overwrote: { type: 'boolean' },
    },
    ['project', 'model', 'overwrote']
  )
);
const conflictResponse = (properties: Record<string, object>, required: string[]) => ({
  type: 'object',
  properties: {
    success: { const: false },
    error: { type: 'string' },
    data: responseObject(properties, required),
  },
  required: ['success', 'error', 'data'],
  additionalProperties: false,
});

// Resolves a testId (+ optional project) to its run identity, or sends the
// standard 404 and returns null so the caller bails with `if (!resolved) return`.
function resolveTestOr404(
  reply: FastifyReply,
  testId: string,
  project: string | undefined
): NonNullable<ReturnType<typeof resolveTestIdentity>> | null {
  const resolved = resolveTestIdentity(testId, project);
  if (!resolved) {
    reply.status(404).send({
      success: false,
      error: 'Test not found - pass --project, or ensure the testId has a run',
    });
    return null;
  }
  return resolved;
}

export async function registerCliRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(async (api) => {
    api.addHook('preHandler', authorize(CAPABILITIES.view));

    api.get(
      '/api/cli/test/:testId/brief',
      routeSchema(params({ testId: z.string() }), query({ project: z.string().optional() }), {
        200: testBriefResponse,
        404: errorSchema,
        500: errorSchema,
      }),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project } = request.query as { project?: string };
        const resolved = resolveTestOr404(reply, testId, project);
        if (!resolved) return;
        const { result: brief, error } = await withError(
          buildTestBrief(resolved.testId, resolved.fileId, resolved.project)
        );
        if (error) {
          fastify.log.error(error);
          return reply.status(500).send({ success: false, error: 'Failed to build test brief' });
        }
        if (!brief) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }
        return reply.send({ success: true, data: brief });
      }
    );

    api.get(
      '/api/cli/test/:testId/analysis',
      routeSchema(params({ testId: z.string() }), query({ project: z.string().optional() }), {
        200: testAnalysisResponse,
        404: errorSchema,
        500: errorSchema,
      }),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project } = request.query as { project?: string };
        const resolved = resolveTestOr404(reply, testId, project);
        if (!resolved) return;
        const { result: analysis, error } = await withError(
          buildTestAnalysis(resolved.testId, resolved.fileId, resolved.project)
        );
        if (error) {
          fastify.log.error(error);
          return reply.status(500).send({ success: false, error: 'Failed to fetch test analysis' });
        }
        return reply.send({ success: true, data: analysis });
      }
    );

    api.get(
      '/api/cli/test/:testId/failure-context',
      routeSchema(
        params({ testId: z.string() }),
        query({
          project: z.string().optional(),
          reportId: z.string().optional(),
        }),
        {
          200: failureContextResponse,
          400: badRequestSchema,
          404: errorSchema,
          500: errorSchema,
        }
      ),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project, reportId } = request.query as { project?: string; reportId?: string };
        if (!reportId) {
          return reply
            .status(400)
            .send({ success: false, error: 'reportId query parameter is required' });
        }
        const resolved = resolveTestOr404(reply, testId, project);
        if (!resolved) return;
        const { result: built, error } = await withError(
          buildTestAnalysisRequest({
            testId: resolved.testId,
            fileId: resolved.fileId,
            project: resolved.project,
            reportId,
          })
        );
        if (error) {
          fastify.log.error(error);
          return reply
            .status(500)
            .send({ success: false, error: 'Failed to build failure context' });
        }
        if (!built) {
          return reply
            .status(404)
            .send({ success: false, error: 'No failure details for this test+report' });
        }
        if ('error' in built) {
          return reply.status(404).send({ success: false, error: built.error });
        }
        const evidence = built.details.evidence;
        const reportRow = reportDb.getByID(reportId);
        const attachmentUrls = buildAttachmentUrls(reportRow?.reportUrl, built.details.attachments);
        return reply.send({
          success: true,
          data: {
            markdown: built.debugPrompt,
            segments: built.segmentedPrompt,
            heuristicCategory: built.heuristicCategory,
            attachments: attachmentUrls,
            evidence: evidence
              ? {
                  errorMessage: evidence.errorMessage,
                  stackTrace: evidence.stackTrace,
                  testSourceFrame: evidence.testSourceFrame,
                  stepTree: evidence.stepTree,
                  pageSnapshot: evidence.pageSnapshot,
                  stdout: evidence.stdout,
                  stderr: evidence.stderr,
                  testMeta: evidence.testMeta,
                  gitCommit: evidence.gitCommit,
                  ciBuild: evidence.ciBuild,
                  gitDiff: evidence.gitDiff,
                  environment: evidence.environment,
                  consoleEvents: evidence.consoleEvents,
                  networkEvents: evidence.networkEvents,
                  actionLog: evidence.actionLog,
                }
              : null,
            meta: {
              testId: resolved.testId,
              fileId: resolved.fileId,
              project: resolved.project,
              reportId,
            },
          },
        });
      }
    );

    api.get(
      '/api/cli/test/:testId/analysis-prompt',
      routeSchema(
        params({ testId: z.string() }),
        query({
          project: z.string().optional(),
          reportId: z.string().optional(),
          taskId: z.string().optional(),
        }),
        { 200: analysisPromptResponse, 400: badRequestSchema, 404: errorSchema }
      ),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project, reportId, taskId } = request.query as {
          project?: string;
          reportId?: string;
          taskId?: string;
        };
        if (!reportId) {
          return reply
            .status(400)
            .send({ success: false, error: 'reportId query parameter is required' });
        }
        const resolved = resolveTestIdentity(testId, project);
        if (!resolved) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }
        let task = taskId ? llmTasksDb.getById(taskId) : null;
        if (!task) {
          task = llmTasksDb.getLatestCompletedTestAnalysisTask(resolved.testId, reportId);
        }
        if (!task || !task.prompt) {
          return reply
            .status(404)
            .send({ success: false, error: 'No completed analysis task for this test+report' });
        }
        return reply.send({
          success: true,
          data: {
            markdown: task.prompt,
            taskId: task.id,
            model: task.model,
            completedAt: task.completedAt,
            status: task.status,
            category: task.category,
            analysisText: task.result,
            meta: {
              testId: resolved.testId,
              fileId: resolved.fileId,
              project: resolved.project,
              reportId,
            },
          },
        });
      }
    );

    api.get(
      '/api/cli/test/:testId/history',
      routeSchema(
        params({ testId: z.string() }),
        query({
          project: z.string().optional(),
          limit: z.string().optional(),
        }),
        { 200: testHistoryResponse, 404: errorSchema, 500: errorSchema }
      ),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const { project, limit } = request.query as { project?: string; limit?: string };
        const resolved = resolveTestOr404(reply, testId, project);
        if (!resolved) return;
        const requestedLimit = limit ? Number.parseInt(limit, 10) : DEFAULT_HISTORY_LIMIT;
        const normalizedRequest = Number.isFinite(requestedLimit)
          ? requestedLimit
          : DEFAULT_HISTORY_LIMIT;
        const cappedLimit = Math.min(Math.max(normalizedRequest, 1), MAX_HISTORY_LIMIT);
        const { result: history, error } = await withError(
          buildTestHistory(
            resolved.testId,
            resolved.fileId,
            resolved.project,
            cappedLimit,
            normalizedRequest
          )
        );
        if (error) {
          fastify.log.error(error);
          return reply.status(500).send({ success: false, error: 'Failed to build test history' });
        }
        if (!history) {
          return reply.status(404).send({ success: false, error: 'Test not found' });
        }
        return reply.send({ success: true, data: history });
      }
    );

    api.get(
      '/api/cli/report/:id/brief',
      routeSchema(params({ id: z.string() }), query({ mode: z.string().optional() }), {
        200: reportBriefResponse,
        404: errorSchema,
        500: errorSchema,
      }),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { id } = request.params as { id: string };
        const { mode } = request.query as { mode?: string };
        const full = mode === 'full';
        const { result: brief, error } = await withError(buildReportBrief(id, full));
        if (error) {
          fastify.log.error(error);
          return reply.status(500).send({ success: false, error: 'Failed to build report brief' });
        }
        if (!brief) {
          return reply.status(404).send({ success: false, error: 'Report not found' });
        }
        return reply.send({ success: true, data: brief });
      }
    );

    api.get(
      '/api/cli/cluster/:id/brief',
      routeSchema(params({ id: z.string() }), query({ project: z.string().optional() }), {
        200: clusterBriefResponse,
        404: errorSchema,
        500: errorSchema,
      }),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { id } = request.params as { id: string };
        const { project } = request.query as { project?: string };
        const { result: brief, error } = await withError(buildClusterBrief(id, project));
        if (error) {
          fastify.log.error(error);
          return reply.status(500).send({ success: false, error: 'Failed to build cluster brief' });
        }
        if (!brief) {
          return reply.status(404).send({ success: false, error: 'Cluster not found' });
        }
        return reply.send({ success: true, data: brief });
      }
    );

    api.get(
      '/api/cli/report/:id/summary',
      routeSchema(params({ id: z.string() }), emptyRequestSchema, {
        200: reportSummaryResponse,
        404: errorSchema,
        500: errorSchema,
      }),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { id } = request.params as { id: string };
        const { result: summary, error } = await withError(buildReportSummary(id));
        if (error) {
          fastify.log.error(error);
          return reply
            .status(500)
            .send({ success: false, error: 'Failed to fetch report summary' });
        }
        if (!summary) {
          return reply.status(404).send({ success: false, error: 'Report not found' });
        }
        return reply.send({ success: true, data: summary });
      }
    );

    api.get(
      '/api/cli/project/:project/summary',
      routeSchema(params({ project: z.string() }), emptyRequestSchema, {
        200: projectSummaryResponse,
        500: errorSchema,
      }),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { project } = request.params as { project: string };
        const { result: summary, error } = await withError(buildProjectSummary(project || 'all'));
        if (error) {
          fastify.log.error(error);
          return reply
            .status(500)
            .send({ success: false, error: 'Failed to fetch project summary' });
        }
        return reply.send({ success: true, data: summary });
      }
    );

    api.get(
      '/api/cli/report/resolve',
      routeSchema(
        emptyRequestSchema,
        query({ displayNumber: z.string().optional(), project: z.string().optional() }),
        { 200: reportResolveResponse, 400: badRequestSchema, 500: errorSchema }
      ),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { displayNumber, project } = request.query as {
          displayNumber?: string;
          project?: string;
        };
        if (!displayNumber) {
          return reply.status(400).send({
            success: false,
            error: 'displayNumber query parameter is required',
          });
        }
        const parsed = Number.parseInt(displayNumber, 10);
        if (!Number.isFinite(parsed)) {
          return reply.status(400).send({
            success: false,
            error: `displayNumber must be an integer (got '${displayNumber}')`,
          });
        }
        const { result: matches, error } = await withError(buildReportResolve(parsed, project));
        if (error) {
          fastify.log.error(error);
          return reply
            .status(500)
            .send({ success: false, error: 'Failed to resolve displayNumber' });
        }
        return reply.send({
          success: true,
          data: { displayNumber: parsed, project: project ?? null, matches: matches ?? [] },
        });
      }
    );

    api.get(
      '/api/cli/test/proximity',
      routeSchema(
        emptyRequestSchema,
        query({ testIds: z.string().optional(), project: z.string().optional() }),
        { 200: proximityResponse, 400: badRequestSchema }
      ),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testIds: testIdsRaw, project } = request.query as {
          testIds?: string;
          project?: string;
        };
        if (!testIdsRaw) {
          return reply.status(400).send({
            success: false,
            error: 'testIds query parameter is required (comma-separated)',
          });
        }
        const ids = testIdsRaw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        const PROXIMITY_MAX_IDS = 200;
        if (ids.length === 0) {
          return reply.send({ success: true, data: { rows: [] } });
        }
        if (ids.length > PROXIMITY_MAX_IDS) {
          return reply.status(400).send({
            success: false,
            error: `Too many testIds (got ${ids.length}, max ${PROXIMITY_MAX_IDS})`,
          });
        }
        const rows = testDb.getLatestFailedRunsByTestIds(ids, project);
        const out: Array<{ testId: string; filePath?: string; line?: number; column?: number }> =
          [];
        for (const row of rows.values()) {
          const parsed = parseFailureDetails(row.failureDetails);
          const location = parsed?.location;
          out.push({
            testId: row.testId,
            filePath: location?.file ?? parsed?.filePath,
            line: location?.line,
            column: location?.column,
          });
        }
        return reply.send({ success: true, data: { rows: out } });
      }
    );

    api.get(
      '/api/cli/regression/list',
      routeSchema(
        emptyRequestSchema,
        query({
          project: z.string().optional(),
          active: z.string().optional(),
          resolved: z.string().optional(),
          from: z.string().optional(),
          to: z.string().optional(),
          sort: z.string().optional(),
          limit: z.string().optional(),
        }),
        { 200: regressionListResponse }
      ),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { project, active, resolved, from, to, sort, limit } = request.query as {
          project?: string;
          active?: string;
          resolved?: string;
          from?: string;
          to?: string;
          sort?: string;
          limit?: string;
        };
        const openFilter = active === 'true' ? true : resolved === 'true' ? false : undefined;
        const sortKey =
          sort === 'recent' || sort === 'oldest' || sort === 'impact' ? sort : 'impact';
        const parsedLimit = limit ? Number.parseInt(limit, 10) : 25;
        const cappedLimit =
          Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 200) : 25;

        const { data, total } = regressionsDb.list({
          project: project && project !== 'all' ? project : undefined,
          open: openFilter,
          since: from,
          until: to,
          limit: cappedLimit,
          sort: sortKey,
        });

        const rows = data.map((r) => {
          const live = r.daysOpen ?? (Date.now() - Date.parse(r.regressedAtCreatedAt)) / 86_400_000;
          return {
            id: r.id,
            testId: r.testId,
            fileId: r.fileId,
            project: r.project,
            title: r.title ?? null,
            filePath: r.filePath ?? null,
            regressedAtReportId: r.regressedAtReportId,
            regressedAtDisplayNumber: r.regressedDisplayNumber,
            regressedAtCreatedAt: r.regressedAtCreatedAt,
            regressedAtCommit: r.regressedAtCommit,
            regressedAtCategory: r.regressedAtCategory,
            lastGreenReportId: r.lastGreenReportId,
            lastGreenDisplayNumber: r.lastGreenDisplayNumber,
            lastGreenCreatedAt: r.lastGreenCreatedAt,
            lastGreenCommit: r.lastGreenCommit,
            recoveredAtReportId: r.recoveredAtReportId,
            recoveredAtCreatedAt: r.recoveredAtCreatedAt,
            recoveredAtCommit: r.recoveredAtCommit,
            daysOpen: Math.round(live * 10) / 10,
            failureCount: r.failureCount,
            flakyCount: r.flakyCount,
            isActive: r.recoveredAtReportId === null,
          };
        });

        return reply.send({
          success: true,
          data: { rows, total, hasMore: total > rows.length },
        });
      }
    );

    api.get(
      '/api/cli/categories',
      routeSchema(emptyRequestSchema, query({ project: z.string().optional() }), {
        200: categoriesResponse,
        500: errorSchema,
      }),
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { project } = request.query as { project?: string };
        const { result: categories, error } = await withError(buildFailureCategories(project));
        if (error) {
          fastify.log.error(error);
          return reply
            .status(500)
            .send({ success: false, error: 'Failed to fetch failure categories' });
        }
        return reply.send({ success: true, data: { project: project ?? null, categories } });
      }
    );

    api.post(
      '/api/cli/test/:testId/analysis',
      {
        preHandler: authorize(CAPABILITIES.contentLlm),
        ...routeSchema(params({ testId: z.string() }), emptyRequestSchema, {
          200: analysisSubmitResponse,
          400: badRequestSchema,
          404: errorSchema,
          409: conflictResponse(
            { existingModel: nullableString, existingUpdatedAt: { type: 'string' } },
            ['existingModel', 'existingUpdatedAt']
          ),
        }),
        schema: {
          ...routeSchema(params({ testId: z.string() }), emptyRequestSchema).schema,
          body: toInputJsonSchema(SubmitTestAnalysisRequestSchema),
          response: {
            200: analysisSubmitResponse,
            400: badRequestSchema,
            404: errorSchema,
            409: conflictResponse(
              { existingModel: nullableString, existingUpdatedAt: { type: 'string' } },
              ['existingModel', 'existingUpdatedAt']
            ),
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { testId } = request.params as { testId: string };
        const parsed = SubmitTestAnalysisRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send(zodErrorResponse(parsed.error));
        }
        const body = parsed.data;
        const tr = resolveTestRun(testId, body.reportId);
        if (!tr) {
          return reply.status(404).send({
            success: false,
            error: `No test_run for testId=${testId} in report=${body.reportId}`,
          });
        }
        const existing = testAnalysisDb.getByTestAndReport(testId, body.reportId);
        if (existing && !body.force) {
          return reply.status(409).send({
            success: false,
            error:
              'Analysis already exists for this (testId, reportId). Use feedback to dissent, or pass force=true to overwrite.',
            data: {
              existingModel: existing.model,
              existingUpdatedAt: existing.updatedAt ?? existing.createdAt,
            },
          });
        }
        const row = testAnalysisDb.upsert(
          testId,
          tr.fileId,
          tr.project,
          body.reportId,
          body.analysis,
          body.category,
          body.model,
          existing?.attempt ?? 1
        );
        if (body.category) {
          setFailureCategory(testId, body.reportId, body.category, 'llm');
        }
        return reply.send({
          success: true,
          data: {
            testId: row.testId,
            fileId: row.fileId,
            project: row.project,
            reportId: row.reportId,
            model: row.model,
            category: row.category,
            updatedAt: row.updatedAt,
            overwrote: !!existing,
          },
        });
      }
    );

    api.post(
      '/api/cli/report/:id/summary',
      {
        preHandler: authorize(CAPABILITIES.contentLlm),
        schema: {
          params: params({ id: z.string() }),
          querystring: emptyRequestSchema,
          body: toInputJsonSchema(SubmitReportSummaryRequestSchema),
          response: {
            200: reportSummarySubmitResponse,
            400: badRequestSchema,
            404: errorSchema,
            409: conflictResponse(
              { existingModel: nullableString, existingUpdatedAt: { type: 'string' } },
              ['existingModel', 'existingUpdatedAt']
            ),
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { id: reportId } = request.params as { id: string };
        const parsed = SubmitReportSummaryRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send(zodErrorResponse(parsed.error));
        }
        const body = parsed.data;
        const report = reportDb.getByID(reportId);
        if (!report) {
          return reply.status(404).send({ success: false, error: `Report ${reportId} not found` });
        }
        const existing = failureSummaryDb.getSummary(reportId);
        if (existing?.llmSummary && !body.force) {
          return reply.status(409).send({
            success: false,
            error:
              'Summary already exists for this report. Pass force=true to overwrite (do so only after user confirmation).',
            data: {
              existingModel: existing.llmModel,
              existingUpdatedAt: existing.updatedAt ?? existing.createdAt,
            },
          });
        }
        if (!existing) {
          const runs = testDb.getTestRunsByReport(reportId);
          const categories: Record<string, number> = {};
          let totalFailures = 0;
          for (const r of runs) {
            if (!FAILED_OUTCOMES.has(r.outcome)) continue;
            totalFailures++;
            if (r.failureCategory) {
              categories[r.failureCategory] = (categories[r.failureCategory] ?? 0) + 1;
            }
          }
          failureSummaryDb.upsertSummary(reportId, report.project, totalFailures, categories);
        }
        failureSummaryDb.updateLlmSummary(
          reportId,
          body.llmSummary,
          body.llmSummaryStructured ?? null,
          body.model
        );
        const after = failureSummaryDb.getSummary(reportId);
        return reply.send({
          success: true,
          data: {
            reportId,
            project: report.project,
            model: after?.llmModel ?? body.model,
            updatedAt: after?.updatedAt,
            overwrote: !!existing?.llmSummary,
          },
        });
      }
    );

    api.post(
      '/api/cli/project/:project/summary',
      {
        preHandler: authorize(CAPABILITIES.contentLlm),
        schema: {
          params: params({ project: z.string() }),
          querystring: emptyRequestSchema,
          body: toInputJsonSchema(SubmitProjectSummaryRequestSchema),
          response: {
            200: projectSummarySubmitResponse,
            400: badRequestSchema,
            409: conflictResponse(
              {
                existingModel: { type: 'string' },
                existingUpdatedAt: { type: 'string' },
                existingLastReportId: nullableString,
              },
              ['existingModel', 'existingUpdatedAt', 'existingLastReportId']
            ),
          },
        },
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { project } = request.params as { project: string };
        const parsed = SubmitProjectSummaryRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send(zodErrorResponse(parsed.error));
        }
        const body = parsed.data;
        const existing = projectSummaryDb.get(project);
        if (existing && !body.force) {
          return reply.status(409).send({
            success: false,
            error:
              'Project summary already exists. Pass force=true to overwrite (do so only after user confirmation).',
            data: {
              existingModel: existing.model,
              existingUpdatedAt: existing.updatedAt,
              existingLastReportId: existing.lastReportId,
            },
          });
        }
        projectSummaryDb.upsert({
          project,
          summary: body.summary,
          structured: body.structured ? JSON.stringify(body.structured) : null,
          model: body.model,
          lastReportId: body.lastReportId,
          reportCount: body.reportCount,
          firstReportAt: body.firstReportAt,
          lastReportAt: body.lastReportAt,
        });
        const after = projectSummaryDb.get(project);
        return reply.send({
          success: true,
          data: {
            project,
            model: after?.model ?? body.model,
            updatedAt: after?.updatedAt,
            overwrote: !!existing,
          },
        });
      }
    );
  });
}
