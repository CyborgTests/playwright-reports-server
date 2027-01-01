import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CAPABILITIES, type ReportTestFailure } from '@playwright-reports/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { serveReportRoute } from '../lib/constants.js';
import { parseFailureDetails } from '../lib/failure-clustering/extractors/failure-details.js';
import { getReportEtaFinishAt } from '../lib/llm/queueEta.js';
import { parseOffsetQuery } from '../lib/pagination.js';
import {
  buildReportPdf,
  isFailingOutcome,
  type PdfDiff,
  type PdfFailureCard,
  type PdfTestRow,
} from '../lib/pdf/reportPdf.js';
import {
  CompareReportsQuerySchema,
  DeleteReportsRequestSchema,
  EditReportsRequestSchema,
  ExportReportPdfQuerySchema,
  GenerateReportRequestSchema,
  GetReportParamsSchema,
  type GetReportTestParamsSchema,
  ListReportsQuerySchema,
  UploadReportRequestSchema,
} from '../lib/schemas/index.js';
import {
  failureSummaryDb,
  llmTasksDb,
  regressionsDb,
  removedAttachmentKinds,
  reportDb,
  testAnalysisDb,
  testDb,
  testQueriesDb,
} from '../lib/service/db/index.js';
import { processReportOrRollback, service } from '../lib/service/index.js';
import { compareReports } from '../lib/service/reportCompare.js';
import { attachmentKindOf } from '../lib/storage/attachments.js';
import { storage } from '../lib/storage/index.js';
import {
  skipStreamedBodyValidation,
  ValidationError,
  validateSchema,
  validationErrorDetails,
} from '../lib/validation/index.js';
import { withError } from '../lib/withError.js';
import { authorize } from './auth.js';

const COMPARE_KEYWORDS = new Set(['latest', 'prev', 'previous']);

const reportAuthErrorSchema = {
  type: 'object',
  required: ['error'],
  properties: { error: { type: 'string' } },
};

const reportErrorSchema = {
  type: 'object',
  required: ['error'],
  properties: {
    error: { type: 'string' },
    details: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field: { type: 'string' },
          message: { type: 'string' },
        },
      },
    },
  },
  additionalProperties: true,
};

const reportUploadResponseSchema = {
  type: 'object',
  required: ['reportId', 'reportUrl', 'metadata'],
  properties: {
    reportId: { type: 'string' },
    reportUrl: { type: 'string' },
    metadata: { type: 'object', additionalProperties: true },
  },
};

const regressionTestRefSchema = {
  type: 'object',
  required: ['testId', 'fileId', 'project', 'title', 'filePath'],
  properties: {
    testId: { type: 'string' },
    fileId: { type: 'string' },
    project: { type: 'string' },
    title: { type: 'string' },
    filePath: { type: 'string' },
  },
};

const reportListResponseSchema = {
  type: 'object',
  required: ['reports', 'total'],
  properties: {
    reports: {
      type: 'array',
      items: {
        type: 'object',
        required: ['reportID', 'project', 'reportUrl', 'createdAt', 'sizeBytes', 'stats'],
        properties: {
          reportID: { type: 'string' },
          title: { type: 'string' },
          displayNumber: { type: 'integer' },
          project: { type: 'string' },
          reportUrl: { type: 'string', nullable: true },
          createdAt: { type: 'string' },
          size: { type: 'string' },
          sizeBytes: { type: 'number' },
          stats: {
            type: 'object',
            required: ['total'],
            properties: {
              total: { type: 'integer' },
              expected: { type: 'integer' },
              unexpected: { type: 'integer' },
              flaky: { type: 'integer' },
              skipped: { type: 'integer' },
              ok: { type: 'boolean' },
            },
          },
          metadata: { type: 'object', additionalProperties: true },
          environment: { type: 'string' },
          regressions: {
            type: 'object',
            required: ['newHere', 'resolvedHere'],
            properties: {
              newHere: { type: 'integer' },
              resolvedHere: { type: 'integer' },
              newTests: { type: 'array', items: regressionTestRefSchema },
              resolvedTests: {
                type: 'array',
                items: regressionTestRefSchema,
              },
            },
          },
        },
        additionalProperties: true,
      },
    },
    total: { type: 'integer' },
  },
};

const reportDetailResponseSchema = {
  ...reportListResponseSchema.properties.reports.items,
  properties: {
    ...reportListResponseSchema.properties.reports.items.properties,
    duration: { type: 'number' },
    previousReportId: { type: 'string', nullable: true },
    storagePath: { type: 'string', nullable: true },
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          fileId: { type: 'string' },
          fileName: { type: 'string' },
          stats: reportListResponseSchema.properties.reports.items.properties.stats,
          tests: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                testId: { type: 'string' },
                title: { type: 'string' },
                outcome: { type: 'string' },
                duration: { type: 'number' },
                project: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
              },
              additionalProperties: true,
            },
          },
        },
        additionalProperties: true,
      },
    },
  },
  additionalProperties: true,
};

const compareReportRefSchema = {
  type: 'object',
  required: ['reportID', 'project', 'createdAt', 'reportUrl'],
  properties: {
    reportID: { type: 'string' },
    title: { type: 'string' },
    displayNumber: { type: 'integer' },
    project: { type: 'string' },
    createdAt: { type: 'string' },
    reportUrl: { type: 'string', nullable: true },
    stats: reportListResponseSchema.properties.reports.items.properties.stats,
  },
};

const compareTestEntrySchema = {
  type: 'object',
  required: ['testId', 'fileId', 'project', 'title', 'filePath'],
  properties: {
    testId: { type: 'string' },
    fileId: { type: 'string' },
    project: { type: 'string' },
    title: { type: 'string' },
    filePath: { type: 'string' },
    outcomeA: { type: 'string', enum: ['pass', 'fail', 'flaky', 'skipped', 'unknown'] },
    outcomeB: { type: 'string', enum: ['pass', 'fail', 'flaky', 'skipped', 'unknown'] },
    rawOutcomeA: { type: 'string' },
    rawOutcomeB: { type: 'string' },
    durationA: { type: 'number' },
    durationB: { type: 'number' },
  },
};

const compareSummarySchema = {
  type: 'object',
  required: [
    'totalA',
    'totalB',
    'newlyFailedCount',
    'fixedCount',
    'stillFailingCount',
    'flakyToPassCount',
    'passToFlakyCount',
    'newTestsCount',
    'removedTestsCount',
    'durationRegressionsCount',
    'durationImprovementsCount',
    'regressionsOpenedBetween',
    'regressionsResolvedBetween',
  ],
  properties: {
    totalA: { type: 'integer' },
    totalB: { type: 'integer' },
    newlyFailedCount: { type: 'integer' },
    fixedCount: { type: 'integer' },
    stillFailingCount: { type: 'integer' },
    flakyToPassCount: { type: 'integer' },
    passToFlakyCount: { type: 'integer' },
    newTestsCount: { type: 'integer' },
    removedTestsCount: { type: 'integer' },
    durationRegressionsCount: { type: 'integer' },
    durationImprovementsCount: { type: 'integer' },
    regressionsOpenedBetween: { type: 'integer' },
    regressionsResolvedBetween: { type: 'integer' },
  },
};

const reportCompareResponseSchema = {
  type: 'object',
  required: [
    'reportA',
    'reportB',
    'summary',
    'newlyFailed',
    'fixed',
    'stillFailing',
    'flakyToPass',
    'passToFlaky',
    'newTests',
    'removedTests',
    'durationDeltas',
  ],
  properties: {
    reportA: compareReportRefSchema,
    reportB: compareReportRefSchema,
    summary: compareSummarySchema,
    newlyFailed: { type: 'array', items: compareTestEntrySchema },
    fixed: { type: 'array', items: compareTestEntrySchema },
    stillFailing: { type: 'array', items: compareTestEntrySchema },
    flakyToPass: { type: 'array', items: compareTestEntrySchema },
    passToFlaky: { type: 'array', items: compareTestEntrySchema },
    newTests: { type: 'array', items: compareTestEntrySchema },
    removedTests: { type: 'array', items: compareTestEntrySchema },
    durationDeltas: {
      type: 'array',
      items: {
        ...compareTestEntrySchema,
        required: [
          ...compareTestEntrySchema.required,
          'durationA',
          'durationB',
          'deltaMs',
          'deltaPct',
        ],
        properties: {
          ...compareTestEntrySchema.properties,
          durationA: { type: 'number' },
          durationB: { type: 'number' },
          deltaMs: { type: 'number' },
          deltaPct: { type: 'number' },
        },
      },
    },
  },
};

const failureSummaryRowSchema = {
  type: 'object',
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
  properties: {
    reportId: { type: 'string' },
    project: { type: 'string' },
    totalFailures: { type: 'integer' },
    categories: { type: 'object', additionalProperties: { type: 'integer' } },
    llmSummary: { type: 'string', nullable: true },
    llmSummaryStructured: { type: 'object', nullable: true, additionalProperties: true },
    llmModel: { type: 'string', nullable: true },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string', nullable: true },
  },
};

const reportTestFailureResponseSchema = {
  type: 'object',
  required: [
    'message',
    'stackTrace',
    'location',
    'artifactsAvailable',
    'removedAttachmentKinds',
    'attachments',
    'traceViewerBase',
    'history',
    'crossProject',
  ],
  properties: {
    message: { type: 'string', nullable: true },
    stackTrace: { type: 'string', nullable: true },
    location: {
      type: 'object',
      nullable: true,
      required: ['file'],
      properties: {
        file: { type: 'string' },
        line: { type: 'integer' },
        column: { type: 'integer' },
      },
    },
    artifactsAvailable: { type: 'boolean' },
    removedAttachmentKinds: { type: 'array', items: { type: 'string' } },
    attachments: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'contentType', 'url'],
        properties: {
          name: { type: 'string' },
          contentType: { type: 'string' },
          url: { type: 'string' },
        },
      },
    },
    traceViewerBase: { type: 'string', nullable: true },
    history: {
      type: 'object',
      required: [
        'priorOccurrenceCount',
        'firstOccurrence',
        'distinctErrors',
        'totalFailures',
        'previousFailure',
      ],
      properties: {
        priorOccurrenceCount: { type: 'integer', nullable: true },
        firstOccurrence: {
          type: 'object',
          nullable: true,
          required: ['reportId', 'createdAt', 'displayNumber', 'title'],
          properties: {
            reportId: { type: 'string' },
            createdAt: { type: 'string' },
            displayNumber: { type: 'integer', nullable: true },
            title: { type: 'string', nullable: true },
          },
        },
        distinctErrors: { type: 'integer' },
        totalFailures: { type: 'integer' },
        previousFailure: {
          type: 'object',
          nullable: true,
          required: ['at', 'sameError'],
          properties: {
            at: { type: 'string' },
            sameError: { type: 'boolean', nullable: true },
          },
        },
      },
    },
    crossProject: {
      type: 'array',
      items: {
        type: 'object',
        required: ['project', 'isQuarantined', 'lastRunAt', 'stats'],
        properties: {
          project: { type: 'string' },
          isQuarantined: { type: 'boolean' },
          lastRunAt: { type: 'string', nullable: true },
          stats: {
            type: 'object',
            required: ['total', 'expected', 'unexpected', 'flaky', 'skipped'],
            properties: {
              total: { type: 'integer' },
              expected: { type: 'integer' },
              unexpected: { type: 'integer' },
              flaky: { type: 'integer' },
              skipped: { type: 'integer' },
            },
          },
        },
      },
    },
  },
};

const reportCatalogResponseSchema = {
  200: { type: 'array', items: { type: 'string' } },
  400: reportErrorSchema,
  401: reportAuthErrorSchema,
  403: reportAuthErrorSchema,
  500: reportErrorSchema,
};

const reportSecurity = [{ sessionCookie: [] }, { bearerAuth: [] }] as const;

interface ReportMetadataExtras {
  playwrightVersion?: string;
  gitCommit?: { shortHash?: string; hash?: string; branch?: string; subject?: string };
  ci?: { buildHref?: string };
}

async function streamToBuffer(stream: Readable, maxBytes = 32 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error(`streamToBuffer: payload exceeds ${maxBytes} bytes`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Resolve `latest` / `prev` / `previous` keywords for `report compare`. The
 * keywords are recognized case-insensitively. Non-keyword strings pass through
 * unchanged (they're treated as UUID reportIds by `compareReports`).
 */
function resolveCompareKeywords(
  ids: [string, string],
  project: string | undefined
): { resolved: [string, string]; error?: string } {
  const needs = ids.some((v) => COMPARE_KEYWORDS.has(v.toLowerCase()));
  if (!needs) return { resolved: ids };

  const latest = reportDb.getLatestByProject(project, 2);
  if (latest.length === 0) {
    return {
      resolved: ids,
      error: `Cannot resolve 'latest'/'prev' - no reports found${project ? ` for project '${project}'` : ''}.`,
    };
  }
  const resolve = (raw: string): string | { error: string } => {
    const key = raw.toLowerCase();
    if (key === 'latest') return latest[0].reportID;
    if (key === 'prev' || key === 'previous') {
      if (latest.length < 2) {
        return {
          error: `Cannot resolve 'prev' - only one report found${project ? ` for project '${project}'` : ''}.`,
        };
      }
      return latest[1].reportID;
    }
    return raw;
  };
  const a = resolve(ids[0]);
  if (typeof a !== 'string') return { resolved: ids, error: a.error };
  const b = resolve(ids[1]);
  if (typeof b !== 'string') return { resolved: ids, error: b.error };
  return { resolved: [a, b] };
}

export async function registerReportRoutes(fastify: FastifyInstance) {
  await fastify.register(async (fastify) => {
    fastify.addHook('preHandler', authorize(CAPABILITIES.view));

    fastify.get(
      '/api/report/list',
      {
        attachValidation: true,
        schema: {
          tags: ['Reports'],
          summary: 'List reports',
          security: reportSecurity,
          querystring: z.toJSONSchema(ListReportsQuerySchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
          response: {
            200: reportListResponseSchema,
            400: reportErrorSchema,
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
            500: reportErrorSchema,
          },
        },
      },
      async (request, reply) => {
        if (request.validationError) {
          return reply.status(400).send({
            error: 'Validation failed',
            details: validationErrorDetails(request.validationError),
          });
        }

        try {
          const input = request.query as z.input<typeof ListReportsQuerySchema>;
          const query: z.output<typeof ListReportsQuerySchema> = {
            ...input,
            project: input.project ?? '',
            search: input.search ?? '',
            regressionsOnly: input.regressionsOnly === 'true' || input.regressionsOnly === '1',
            limit: input.limit === undefined ? undefined : Number(input.limit),
            offset: input.offset === undefined ? undefined : Number(input.offset),
          };
          const pagination = parseOffsetQuery(query);
          const tags = query.tags ? query.tags.split(',').filter(Boolean) : undefined;
          const passRate = query.passRate && query.passRate !== 'all' ? query.passRate : undefined;

          const { result: reports, error } = await withError(
            service.getReports({
              pagination,
              project: query.project,
              search: query.search,
              tags,
              environment: query.environment,
              from: query.from,
              to: query.to,
              passRate,
              regressionsOnly: query.regressionsOnly,
            })
          );

          if (error) {
            return reply.status(400).send({ error: error.message });
          }

          if (reports?.reports?.length) {
            const ids = reports.reports.map((r) => r.reportID);
            const countsByReport = regressionsDb.countsForReports(ids);
            for (const r of reports.reports) {
              const counts = countsByReport.get(r.reportID);
              if (counts && (counts.newHere > 0 || counts.resolvedHere > 0)) {
                r.regressions = counts;
              }
            }
          }

          return reports;
        } catch (error) {
          if (error instanceof ValidationError) {
            return reply.status(400).send({ error: error.message, details: error.details });
          }
          console.error('[routes] list reports error:', error);
          return reply.status(500).send({ error: 'Internal server error' });
        }
      }
    );

    fastify.get(
      '/api/report/compare',
      {
        attachValidation: true,
        schema: {
          tags: ['Reports'],
          summary: 'Compare two reports',
          security: reportSecurity,
          querystring: z.toJSONSchema(CompareReportsQuerySchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
          response: {
            200: reportCompareResponseSchema,
            400: reportErrorSchema,
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
            500: reportErrorSchema,
          },
        },
      },
      async (request, reply) => {
        if (request.validationError) {
          return reply.status(400).send({
            error: 'Validation failed',
            details: validationErrorDetails(request.validationError),
          });
        }

        try {
          const query = request.query as z.infer<typeof CompareReportsQuerySchema>;
          const { resolved, error: resolveError } = resolveCompareKeywords(
            [query.a, query.b],
            query.project
          );
          if (resolveError) {
            return reply.status(400).send({ error: resolveError });
          }
          const [resolvedA, resolvedB] = resolved;
          const { result, error } = compareReports(resolvedA, resolvedB);

          if (error || !result) {
            const message = error ?? 'Failed to compare reports';
            const status = message.includes('not found') || message.includes('itself') ? 400 : 500;
            return reply.status(status).send({ error: message });
          }

          return result;
        } catch (error) {
          if (error instanceof ValidationError) {
            return reply.status(400).send({ error: error.message, details: error.details });
          }
          console.error('[routes] compare reports error:', error);
          return reply.status(500).send({ error: 'Internal server error' });
        }
      }
    );

    fastify.get(
      '/api/report/:id',
      {
        schema: {
          tags: ['Reports'],
          summary: 'Get report details',
          security: reportSecurity,
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string' } },
          },
          response: {
            200: reportDetailResponseSchema,
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
            404: reportErrorSchema,
            500: reportErrorSchema,
          },
        },
      },
      async (request, reply) => {
        try {
          const params = request.params as z.infer<typeof GetReportParamsSchema>;
          const { result: report, error } = await withError(service.getReport(params.id));

          if (error) {
            return reply.status(404).send({ error: error.message });
          }

          if (report) {
            const counts = regressionsDb.countsForReport(report.reportID);
            if (counts.newHere > 0 || counts.resolvedHere > 0) {
              const details = regressionsDb.detailsForReports([report.reportID], 500);
              const entry = details.get(report.reportID);
              report.regressions = {
                ...counts,
                newTests: entry && entry.newHere.length > 0 ? entry.newHere : undefined,
                resolvedTests:
                  entry && entry.resolvedHere.length > 0 ? entry.resolvedHere : undefined,
              };
            }
          }

          return report;
        } catch (error) {
          console.error('[routes] get report error:', error);
          return reply.status(500).send({ error: 'Internal server error' });
        }
      }
    );

    fastify.get(
      '/api/report/:id/export.pdf',
      {
        schema: {
          tags: ['Reports'],
          summary: 'Export a report as PDF',
          security: reportSecurity,
          params: z.toJSONSchema(GetReportParamsSchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
          querystring: z.toJSONSchema(ExportReportPdfQuerySchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
          produces: ['application/pdf'],
          response: {
            200: { type: 'string', format: 'binary' },
            400: reportErrorSchema,
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
            404: reportErrorSchema,
            500: reportErrorSchema,
          },
        },
      },
      async (request, reply) => {
        try {
          const params = validateSchema(GetReportParamsSchema, request.params);
          const query = validateSchema(ExportReportPdfQuerySchema, request.query);
          const { result: report, error } = await withError(service.getReport(params.id));
          if (error || !report) {
            return reply.status(404).send({ error: error?.message ?? 'Report not found' });
          }

          const wantScreenshots = query.screenshots === '1';
          const wantAnalysis = query.analysis === '1';
          const reportExtras = report as unknown as {
            duration?: number;
            metadata?: ReportMetadataExtras;
          };
          const meta = reportExtras.metadata ?? {};
          const stats = {
            total: report.stats?.total ?? 0,
            expected: report.stats?.expected ?? 0,
            unexpected: report.stats?.unexpected ?? 0,
            flaky: report.stats?.flaky ?? 0,
            skipped: report.stats?.skipped ?? 0,
          };
          const passDenominator = stats.expected + stats.unexpected + stats.flaky;
          const passRate = passDenominator > 0 ? (stats.expected / passDenominator) * 100 : null;

          const testMeta = new Map<string, { title: string; file: string }>();
          const allTests: PdfTestRow[] = [];
          for (const file of report.files ?? []) {
            for (const test of file.tests) {
              testMeta.set(test.testId, { title: test.title, file: file.fileName });
              allTests.push({
                title: test.title,
                file: file.fileName,
                outcome: test.outcome,
                durationMs: test.duration,
              });
            }
          }
          allTests.sort(
            (a, b) => a.outcome.localeCompare(b.outcome) || a.file.localeCompare(b.file)
          );

          const seen = new Set<string>();
          const failures: PdfFailureCard[] = [];
          for (const run of testDb.getTestRunsByReport(params.id)) {
            if (seen.has(run.testId)) continue;
            seen.add(run.testId);
            if (!isFailingOutcome(run.outcome)) continue;

            const details = parseFailureDetails(run.failureDetails);
            const fallback = testMeta.get(run.testId);
            const specFile = fallback?.file ?? details?.location?.file ?? details?.filePath ?? '';
            const line = details?.location?.line;
            const location = specFile && line != null ? `${specFile}:${line}` : specFile;

            const card: PdfFailureCard = {
              testId: run.testId,
              title: fallback?.title ?? run.testId,
              location,
              outcome: run.outcome,
              durationMs: run.duration,
              category: run.failureCategory,
              errorMessage: details?.message || undefined,
            };

            if (wantAnalysis) {
              const analysis = testAnalysisDb.getByTestAndReport(run.testId, params.id);
              if (analysis?.analysis) {
                card.analysis = { text: analysis.analysis, model: analysis.model ?? 'unknown' };
              }
            }

            if (wantScreenshots) {
              const shot = details?.attachments?.find(
                (attachment) =>
                  /image\/(png|jpe?g)/i.test(attachment.contentType) &&
                  /screenshot/i.test(attachment.name)
              );
              if (shot) {
                const file = await storage.readFile(`${params.id}/${shot.path}`, shot.contentType);
                if (file) {
                  card.screenshot = {
                    data: await streamToBuffer(file.body),
                    contentType: shot.contentType,
                  };
                }
              }
            }

            failures.push(card);
          }

          let diff: PdfDiff | null = null;
          if (query.compare) {
            const baselineId = COMPARE_KEYWORDS.has(query.compare.toLowerCase())
              ? report.previousReportId
              : query.compare;
            if (baselineId) {
              const { result: compared } = compareReports(baselineId, params.id);
              if (compared) {
                diff = {
                  baselineDisplayNumber: compared.reportA.displayNumber,
                  baselineTitle: compared.reportA.title,
                  baselineCreatedAt: compared.reportA.createdAt,
                  newlyFailed: compared.newlyFailed.map((e) => ({
                    title: e.title,
                    file: e.filePath,
                  })),
                  fixed: compared.fixed.map((e) => ({ title: e.title, file: e.filePath })),
                  stillFailing: compared.stillFailing.map((e) => ({
                    title: e.title,
                    file: e.filePath,
                  })),
                };
              }
            }
          }

          const baseUrl = `${request.protocol}://${request.headers.host ?? ''}`;
          const summary = wantAnalysis ? failureSummaryDb.getSummary(params.id) : null;

          const pdf = await buildReportPdf({
            report: {
              reportID: report.reportID,
              project: report.project,
              title: report.title,
              displayNumber: report.displayNumber,
              createdAt: report.createdAt,
              durationMs: reportExtras.duration,
              stats,
              passRate,
              gitShortHash: meta.gitCommit?.shortHash,
              gitBranch: meta.gitCommit?.branch,
              gitSubject: meta.gitCommit?.subject,
              ciBuildHref: meta.ci?.buildHref,
              playwrightVersion: meta.playwrightVersion,
            },
            failures,
            allTests: query.scope === 'all' ? allTests : undefined,
            structured: summary?.llmSummaryStructured ?? null,
            categories: summary?.categories,
            llmModel: summary?.llmModel,
            diff,
            baseUrl,
            generatedAt: new Date().toISOString(),
            onePerPage: query.onePerPage === '1',
          });

          const safeProject = report.project.replace(/[^a-zA-Z0-9._-]+/g, '-');
          const stamp = report.createdAt.slice(0, 10).replace(/-/g, '');
          const filename = `${safeProject}-${report.displayNumber ?? report.reportID.slice(0, 8)}-${stamp}.pdf`;

          return reply
            .header('Content-Type', 'application/pdf')
            .header('Content-Disposition', `attachment; filename="${filename}"`)
            .send(Buffer.from(pdf));
        } catch (caught) {
          if (caught instanceof ValidationError) {
            return reply.status(400).send({ error: caught.message, details: caught.details });
          }
          console.error('[routes] export report pdf error:', caught);
          return reply.status(500).send({ error: 'Internal server error' });
        }
      }
    );

    fastify.get(
      '/api/report/projects',
      {
        schema: {
          tags: ['Reports'],
          summary: 'List report projects',
          security: reportSecurity,
          querystring: { type: 'object', properties: {} },
          response: reportCatalogResponseSchema,
        },
      },
      async (_request, reply) => {
        const { result: projects, error } = await withError(service.getReportsProjects());

        if (error) {
          return reply.status(400).send({ error: error.message });
        }

        return projects;
      }
    );

    fastify.get(
      '/api/report/tags',
      {
        schema: {
          tags: ['Reports'],
          summary: 'List report tags',
          security: reportSecurity,
          querystring: {
            type: 'object',
            properties: { project: { type: 'string' } },
          },
          response: reportCatalogResponseSchema,
        },
      },
      async (request, reply) => {
        const query = request.query as { project?: string };
        const { result: tags, error } = await withError(service.getReportsTags(query.project));

        if (error) {
          return reply.status(400).send({ error: error.message });
        }

        return tags;
      }
    );

    fastify.get(
      '/api/report/environments',
      {
        schema: {
          tags: ['Reports'],
          summary: 'List report environments',
          security: reportSecurity,
          querystring: {
            type: 'object',
            properties: { project: { type: 'string' } },
          },
          response: reportCatalogResponseSchema,
        },
      },
      async (request, reply) => {
        const query = request.query as { project?: string };
        const { result: environments, error } = await withError(
          service.getReportsEnvironments(query.project)
        );

        if (error) {
          return reply.status(400).send({ error: error.message });
        }

        return environments;
      }
    );

    fastify.post(
      '/api/report/generate',
      {
        preHandler: authorize(CAPABILITIES.contentReports),
        schema: {
          tags: ['Reports'],
          summary: 'Generate a report from uploaded results',
          security: reportSecurity,
          body: z.toJSONSchema(GenerateReportRequestSchema.omit({ storagePath: true }), {
            target: 'openapi-3.0',
            io: 'input',
          }),
          response: {
            200: reportUploadResponseSchema,
            400: reportErrorSchema,
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
            404: reportErrorSchema,
          },
        },
      },
      async (request, reply) => {
        try {
          const body = (request.body as { resultsIds?: unknown; [key: string]: unknown }) || {};

          if (!body.resultsIds || !Array.isArray(body.resultsIds)) {
            return reply.status(400).send({ error: 'resultsIds array is required' });
          }

          if (body.resultsIds.length === 0) {
            return reply.status(400).send({ error: 'At least one result ID must be provided' });
          }

          const validatedBody = validateSchema(GenerateReportRequestSchema, body);

          const metadata: Record<string, string> = {
            ...(validatedBody.project && { project: validatedBody.project }),
            ...(validatedBody.playwrightVersion && {
              playwrightVersion: validatedBody.playwrightVersion,
            }),
            ...(validatedBody.title && { title: validatedBody.title }),
            ...Object.fromEntries(
              Object.entries(validatedBody)
                .filter(
                  ([key]) =>
                    !['resultsIds', 'project', 'playwrightVersion', 'title'].includes(key) &&
                    typeof validatedBody[key as keyof typeof validatedBody] === 'string'
                )
                .map(([key, value]) => [key, String(value)])
            ),
          };

          const { result, error } = await withError(
            service.generateReport(validatedBody.resultsIds, metadata)
          );

          if (error) {
            console.error(`[routes] generate report error:`, error.message);

            if (
              error instanceof Error &&
              error.message.includes('ENOENT: no such file or directory')
            ) {
              return reply.status(404).send({
                error: `ResultID not found: ${error.message}`,
              });
            }

            return reply.status(400).send({ error: error.message });
          }

          console.log(`[routes] generate report success: ${result?.reportId}`);
          return result;
        } catch (error) {
          console.error('[routes] generate report validation error:', error);
          return reply.status(400).send({ error: 'Invalid request format' });
        }
      }
    );

    fastify.patch(
      '/api/report/edit',
      {
        preHandler: authorize(CAPABILITIES.contentReports),
        schema: {
          tags: ['Reports'],
          summary: 'Edit report metadata',
          security: reportSecurity,
          body: z.toJSONSchema(EditReportsRequestSchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
          response: {
            200: {
              type: 'object',
              required: ['message', 'reportsIds', 'updated'],
              properties: {
                message: { type: 'string' },
                reportsIds: { type: 'array', items: { type: 'string' } },
                updated: { type: 'integer' },
              },
            },
            400: reportErrorSchema,
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
            404: reportErrorSchema,
            500: reportErrorSchema,
          },
        },
      },
      async (request, reply) => {
        try {
          const validatedBody = validateSchema(EditReportsRequestSchema, request.body ?? {});

          const { result, error } = await withError(
            service.updateReports(validatedBody.reportsIds, {
              project: validatedBody.project,
              tags: validatedBody.tags,
              removeTags: validatedBody.removeTags,
            })
          );

          if (error) {
            console.error('[routes] edit reports error:', error);
            return reply.status(500).send({ error: error.message });
          }

          if (result && result.missing.length > 0) {
            return reply.status(404).send({
              error: `Reports not found: ${result.missing.join(', ')}`,
              missing: result.missing,
            });
          }

          return reply.status(200).send({
            message: 'Reports updated',
            reportsIds: validatedBody.reportsIds,
            updated: result?.updated ?? 0,
          });
        } catch (error) {
          if (error instanceof ValidationError) {
            return reply.status(400).send({ error: error.message, details: error.details });
          }
          console.error('[routes] edit reports validation error:', error);
          return reply.status(400).send({ error: 'Invalid request format' });
        }
      }
    );

    fastify.delete(
      '/api/report/delete',
      {
        preHandler: authorize(CAPABILITIES.contentReports),
        schema: {
          tags: ['Reports'],
          summary: 'Delete reports',
          security: reportSecurity,
          body: z.toJSONSchema(DeleteReportsRequestSchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
          response: {
            200: {
              type: 'object',
              required: ['message', 'reportsIds'],
              properties: {
                message: { type: 'string' },
                reportsIds: { type: 'array', items: { type: 'string' } },
              },
            },
            400: reportErrorSchema,
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
            404: reportErrorSchema,
          },
        },
      },
      async (request, reply) => {
        try {
          const body = (request.body as { reportsIds?: unknown }) || { reportsIds: [] };

          if (!body.reportsIds || !Array.isArray(body.reportsIds)) {
            return reply.status(400).send({ error: 'reportsIds array is required' });
          }

          if (body.reportsIds.length === 0) {
            return reply.status(400).send({ error: 'At least one report ID must be provided' });
          }

          const validatedBody = validateSchema(DeleteReportsRequestSchema, body);

          const { error } = await withError(service.deleteReports(validatedBody.reportsIds));

          if (error) {
            console.error(`[routes] delete reports error:`, error);
            return reply.status(404).send({ error: error.message });
          }

          return reply.status(200).send({
            message: 'Reports deleted',
            reportsIds: validatedBody.reportsIds,
          });
        } catch (error) {
          console.error('[routes] delete reports validation error:', error);
          return reply.status(400).send({ error: 'Invalid request format' });
        }
      }
    );

    // GET /api/report/:id/failure-summary - get stored failure summary for a report
    fastify.get(
      '/api/report/:id/failure-summary',
      {
        schema: {
          tags: ['Reports'],
          summary: 'Get stored failure analysis summary',
          security: reportSecurity,
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string' } },
          },
          response: {
            200: {
              type: 'object',
              required: ['success', 'data', 'hasFailures', 'pendingAnalysisCount'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                data: { ...failureSummaryRowSchema, nullable: true },
                hasFailures: { type: 'boolean' },
                pendingAnalysisCount: { type: 'integer' },
                pendingEtaFinishAt: { type: 'string', nullable: true },
              },
            },
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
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
      },
      async (request, reply) => {
        try {
          const { id } = request.params as { id: string };
          const summary = failureSummaryDb.getSummary(id);

          const hasFailures = testDb.reportHasFailures(id);

          const pendingAnalysisCount = llmTasksDb.getInflightCountForReport(id);

          return reply.send({
            success: true,
            data: summary ?? null,
            hasFailures,
            pendingAnalysisCount,
            pendingEtaFinishAt: getReportEtaFinishAt(id),
          });
        } catch (error) {
          fastify.log.error(error);
          return reply.status(500).send({
            success: false,
            error: 'Failed to fetch failure summary',
          });
        }
      }
    );

    fastify.get(
      '/api/report/:id/test/:testId/failure',
      {
        schema: {
          tags: ['Reports'],
          summary: 'Get failure details for a test in a report',
          security: reportSecurity,
          params: {
            type: 'object',
            required: ['id', 'testId'],
            properties: {
              id: { type: 'string' },
              testId: { type: 'string' },
            },
          },
          response: {
            200: {
              type: 'object',
              required: ['success', 'data'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                data: reportTestFailureResponseSchema,
              },
            },
            400: {
              type: 'object',
              required: ['success', 'error'],
              properties: {
                success: { type: 'boolean', enum: [false] },
                error: { type: 'string' },
              },
            },
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
            404: {
              type: 'object',
              required: ['success', 'error'],
              properties: {
                success: { type: 'boolean', enum: [false] },
                error: { type: 'string' },
              },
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
      },
      async (request, reply) => {
        try {
          const params = request.params as z.infer<typeof GetReportTestParamsSchema>;
          const run = testDb.getRunByReportAndTest(params.id, params.testId);
          if (!run) {
            return reply.status(404).send({ success: false, error: 'Test run not found' });
          }

          const parsed = parseFailureDetails(run.failureDetails);
          const artifactState = reportDb.getArtifactState(params.id);
          const artifactsAvailable = !artifactState?.artifactsMissingAt;
          const removedKinds = artifactState ? removedAttachmentKinds(artifactState) : [];
          const base = `${serveReportRoute}/${params.id}`;
          const attachments = artifactsAvailable
            ? (parsed?.attachments ?? [])
                .filter((attachment) => attachment?.path && attachment.contentType)
                .filter((attachment) => {
                  const kind = attachmentKindOf(attachment.path);
                  return !kind || !removedKinds.includes(kind);
                })
                .map((attachment) => ({
                  name: attachment.name,
                  contentType: attachment.contentType,
                  url: `${base}/${attachment.path}`,
                }))
            : [];

          const data: ReportTestFailure = {
            message: parsed?.message ?? null,
            stackTrace: parsed?.stackTrace ?? null,
            location: parsed?.location ?? null,
            artifactsAvailable,
            removedAttachmentKinds: removedKinds,
            attachments,
            traceViewerBase:
              artifactsAvailable && !removedKinds.includes('trace')
                ? `${base}/trace/index.html`
                : null,
            history: testQueriesDb.getLaneFailureHistory(
              params.testId,
              run.fileId,
              run.project,
              run.errorSignature ?? null,
              params.id,
              run.createdAt
            ),
            crossProject: testQueriesDb
              .getCrossProjectOccurrences(params.testId, run.project)
              .map((row) => ({
                project: row.project,
                isQuarantined: Boolean(row.quarantined),
                lastRunAt: row.lastRunAt ?? null,
                stats: {
                  total: row.totalRuns ?? 0,
                  expected: row.expected ?? 0,
                  unexpected: row.unexpected ?? 0,
                  flaky: row.flaky ?? 0,
                  skipped: row.skipped ?? 0,
                },
              }))
              .sort((a, b) => b.stats.total - a.stats.total || a.project.localeCompare(b.project)),
          };

          return reply.send({ success: true, data });
        } catch (error) {
          if (error instanceof ValidationError) {
            return reply.status(400).send({ success: false, error: error.message });
          }
          fastify.log.error(error);
          return reply.status(500).send({ success: false, error: 'Failed to fetch test failure' });
        }
      }
    );

    fastify.post(
      '/api/report/:id/analyze',
      {
        preHandler: authorize(CAPABILITIES.contentLlm),
        schema: {
          tags: ['Reports'],
          summary: 'Analyze report failures',
          security: reportSecurity,
          params: z.toJSONSchema(GetReportParamsSchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
          response: {
            200: {
              type: 'object',
              required: ['success', 'queued', 'skipped'],
              properties: {
                success: { type: 'boolean', enum: [true] },
                queued: { type: 'integer' },
                skipped: { type: 'integer' },
              },
            },
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
            500: reportErrorSchema,
          },
        },
      },
      async (request, reply) => {
        try {
          const { id } = (request as { params: { id: string } }).params;
          const testRuns = testDb.getTestRunsByReport(id);

          const failedRuns = testRuns.filter(
            (run) =>
              run.failureDetails ||
              run.outcome === 'unexpected' ||
              run.outcome === 'failed' ||
              run.outcome === 'flaky'
          );

          const seen = new Set<string>();
          let queued = 0;
          let skipped = 0;
          let project: string | undefined;

          const findReuseSource = (
            testId: string,
            fileId: string,
            proj: string,
            errorSignature: string | undefined,
            currentReportId: string
          ) => {
            if (!errorSignature) return null;
            return testAnalysisDb.findReuseSource(
              testId,
              fileId,
              proj,
              errorSignature,
              currentReportId
            );
          };

          for (const run of failedRuns) {
            const key = `${run.testId}:${run.fileId}`;
            if (seen.has(key)) continue;
            seen.add(key);

            project ??= run.project;

            const existing = testAnalysisDb.getByTestAndReport(run.testId, id);
            if (existing?.analysis && existing.analysis.trim() !== '') {
              skipped++;
              continue;
            }

            const reuseSource = findReuseSource(
              run.testId,
              run.fileId,
              run.project,
              run.errorSignature,
              id
            );

            if (reuseSource) {
              skipped++;
              testAnalysisDb.upsert(
                run.testId,
                run.fileId,
                run.project,
                id,
                reuseSource.analysis,
                reuseSource.category ?? undefined,
                reuseSource.model ?? undefined,
                1,
                reuseSource.id
              );
              if (run.runId && reuseSource.category) {
                testDb.updateFailureCategory(run.runId, reuseSource.category);
              }
              continue;
            }

            llmTasksDb.createTask('test_analysis', {
              reportId: id,
              testId: run.testId,
              fileId: run.fileId,
              project: run.project,
            });
            queued++;
          }

          if (queued > 0 || skipped > 0) {
            llmTasksDb.createTask('report_summary', {
              reportId: id,
              project,
              priority: -1,
            });
          }

          return reply.send({ success: true, queued, skipped });
        } catch (error) {
          fastify.log.error(error);
          return reply.status(500).send({
            success: false,
            error: 'Failed to trigger report analysis',
          });
        }
      }
    );
  });

  await fastify.register(async (fastify) => {
    fastify.addHook('preHandler', authorize(CAPABILITIES.contentReports));

    fastify.post(
      '/api/report/upload',
      {
        validatorCompiler: skipStreamedBodyValidation,
        schema: {
          tags: ['Reports'],
          summary: 'Upload a Playwright report archive',
          security: reportSecurity,
          consumes: ['multipart/form-data'],
          body: {
            type: 'object',
            required: ['file'],
            properties: {
              file: { type: 'string', format: 'binary' },
              metadata: {
                type: 'string',
                description: 'Optional JSON-encoded report metadata',
              },
            },
          },
          response: {
            200: reportUploadResponseSchema,
            400: reportErrorSchema,
            401: reportAuthErrorSchema,
            403: reportAuthErrorSchema,
            500: reportErrorSchema,
          },
        },
      },
      async (request, reply) => {
        let metadata: Record<string, unknown> = {};
        let fileFound = false;
        let tempZipPath: string | null = null;
        const parts = request.parts();
        const reportId = randomUUID();

        try {
          for await (const part of parts) {
            if (part.type === 'field' && part.fieldname === 'metadata') {
              try {
                metadata = JSON.parse(part.value as string);
              } catch {
                // fall through with empty metadata
              }
            } else if (part.type === 'file' && !fileFound) {
              fileFound = true;
              const validatedMetadata = validateSchema(
                UploadReportRequestSchema,
                metadata
              ) as Record<string, string | number | undefined>;

              tempZipPath = path.join(os.tmpdir(), `report-upload-${reportId}.zip`);
              await pipeline(part.file, createWriteStream(tempZipPath));

              const { error: uploadError, result: uploaded } = await withError(
                storage.uploadReportFromZipFile(reportId, tempZipPath, validatedMetadata)
              );

              if (uploadError) {
                throw uploadError;
              }

              if (!uploaded?.report) {
                throw new Error('Failed to read uploaded report');
              }

              const report = uploaded.report;
              reportDb.onCreated(report);
              await processReportOrRollback(report);

              const reportUrl = `${serveReportRoute}/${reportId}/index.html`;
              return { reportId, reportUrl, metadata: validatedMetadata };
            }
          }

          if (!fileFound) {
            return reply.status(400).send({ error: 'No file uploaded' });
          }
        } catch (error) {
          console.error('[routes] upload report error:', error);
          const message = error instanceof Error ? error.message : 'Upload failed';
          return reply.status(500).send({ error: message });
        } finally {
          if (tempZipPath) {
            await fs.unlink(tempZipPath).catch(() => {
              // ignore: temp file may already be gone if write failed
            });
          }
        }
      }
    );
  });
}
