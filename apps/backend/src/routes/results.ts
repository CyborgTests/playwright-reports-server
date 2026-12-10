import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Result } from '@playwright-reports/shared';
import { CAPABILITIES, NON_REPORT_RESULT_FIELDS } from '@playwright-reports/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { parseOffsetQuery } from '../lib/pagination.js';
import { DeleteResultsRequestSchema, ListResultsQuerySchema } from '../lib/schemas/index.js';
import { reportResultsDb } from '../lib/service/db/index.js';
import { service } from '../lib/service/index.js';
import { InsufficientStorageError, storageGuard } from '../lib/service/storageGuard.js';
import { DEFAULT_STREAM_CHUNK_SIZE } from '../lib/storage/constants.js';
import { ValidationError, validateSchema } from '../lib/validation/index.js';
import { withError } from '../lib/withError.js';
import { authorize } from './auth.js';

export async function registerResultRoutes(fastify: FastifyInstance) {
  await fastify.register(async (fastify) => {
    fastify.addHook('preHandler', authorize(CAPABILITIES.view));

    fastify.get('/api/result/list', async (request, reply) => {
      try {
        const query = validateSchema(ListResultsQuerySchema, request.query);
        const pagination = parseOffsetQuery(query);
        const tags = query.tags ? query.tags.split(',').filter(Boolean) : [];
        const usage = query.usage && query.usage !== 'all' ? query.usage : undefined;

        const { result, error } = await withError(
          service.getResults({
            pagination,
            project: query.project,
            tags,
            environment: query.environment,
            search: query.search,
            from: query.from,
            to: query.to,
            usage,
          })
        );

        if (error) {
          return reply.status(400).send({ error: error.message });
        }

        if (result?.results?.length) {
          const ids = result.results.map((r) => r.resultID);
          const reportsByResult = reportResultsDb.getReportsForResultIds(ids);
          for (const row of result.results) {
            const linked = reportsByResult.get(row.resultID) ?? [];
            (row as Record<string, unknown>).linkedReports = linked.map((r) => ({
              reportID: r.reportID,
              displayNumber: r.displayNumber,
            }));
          }
        }

        return result;
      } catch (error) {
        if (error instanceof ValidationError) {
          return reply.status(400).send({ error: error.message, details: error.details });
        }
        console.error('[routes] list results error:', error);
        return reply.status(500).send({ error: 'Internal server error' });
      }
    });

    fastify.get('/api/result/projects', async (_request, reply) => {
      const { result: projects, error } = await withError(service.getResultsProjects());

      if (error) {
        return reply.status(400).send({ error: error.message });
      }

      return projects;
    });

    fastify.get('/api/result/tags', async (_request, reply) => {
      const { result: tags, error } = await withError(service.getResultsTags());

      if (error) {
        return reply.status(400).send({ error: error.message });
      }

      return tags;
    });

    fastify.get('/api/result/environments', async (request, reply) => {
      const query = request.query as { project?: string };
      const { result: environments, error } = await withError(
        service.getResultsEnvironments(query.project)
      );

      if (error) {
        return reply.status(400).send({ error: error.message });
      }

      return environments;
    });

    fastify.delete(
      '/api/result/delete',
      { preHandler: authorize(CAPABILITIES.contentResults) },
      async (request, reply) => {
        try {
          const body = (request.body as { resultsIds?: unknown }) || { resultsIds: [] };

          if (!body.resultsIds || !Array.isArray(body.resultsIds)) {
            return reply.status(400).send({ error: 'resultsIds array is required' });
          }

          if (body.resultsIds.length === 0) {
            return reply.status(400).send({ error: 'At least one result ID must be provided' });
          }

          const validatedBody = validateSchema(DeleteResultsRequestSchema, body);

          const { error } = await withError(service.deleteResults(validatedBody.resultsIds));

          if (error) {
            console.error(`[routes] delete results error:`, error);
            return reply.status(404).send({ error: error.message });
          }

          return reply.status(200).send({
            message: 'Results files deleted',
            resultsIds: validatedBody.resultsIds,
          });
        } catch (error) {
          console.error('[routes] delete results validation error:', error);
          return reply.status(400).send({ error: 'Invalid request format' });
        }
      }
    );
  });

  await fastify.register(async (fastify) => {
    fastify.addHook('preHandler', authorize(CAPABILITIES.contentResults));

    fastify.put('/api/result/upload', async (request, reply) => {
      const resultID = randomUUID();
      const fileName = `${resultID}.zip`;

      const rollback = async (cause: string) => {
        const { error: rollbackError } = await withError(service.deleteResults([resultID]));
        if (rollbackError) {
          fastify.log.error(
            { resultID, cause, rollbackError: rollbackError.message },
            '[upload] rollback after failure left orphan data'
          );
        }
      };

      const query = request.query as Record<string, string>;
      const contentLength = query.fileContentLength || '';

      const incomingBytes = Number.parseInt(
        contentLength || String(request.headers['content-length'] || ''),
        10
      );
      const capacity = await storageGuard.ensureCapacity(
        Number.isFinite(incomingBytes) ? incomingBytes : 0
      );
      if (!capacity.ok) {
        return reply.status(507).send({ error: capacity.error });
      }

      // When fileContentLength is provided we can hand back a presigned URL for direct upload.
      const presignedUrl = contentLength ? await service.getPresignedUrl(fileName) : '';

      const filePassThrough = new PassThrough({
        highWaterMark: DEFAULT_STREAM_CHUNK_SIZE,
      });

      const { result, error: uploadError } = await withError(
        processMultipartAndUpload(request, fileName, filePassThrough, {
          presignedUrl,
          contentLength,
        })
      );

      if (uploadError) {
        await rollback(`upload failed: ${uploadError.message}`);
        return reply.status(400).send({
          error: uploadError.message,
        });
      }

      if (!result) {
        await rollback('upload returned no result data');
        return reply.status(400).send({ error: 'upload result failed: No result data' });
      }

      // The blob is on disk; make sure the rows below can be written.
      await storageGuard.enforceReserve('post-write');

      const { result: uploadResult, error: uploadResultDetailsError } = await withError(
        service.saveResultDetails(resultID, result.details, result.fileSize)
      );

      if (uploadResultDetailsError) {
        await rollback(`saveResultDetails failed: ${uploadResultDetailsError.message}`);
        return reply.status(400).send({
          error: `upload result details failed: ${uploadResultDetailsError.message}`,
        });
      }

      const { result: generatedReport, error: reportError } = await withError(
        maybeGenerateReport(resultID, result.details)
      );

      if (reportError) {
        return reply.status(reportError instanceof InsufficientStorageError ? 507 : 400).send({
          error: `failed to generate report: ${reportError.message}`,
        });
      }

      if (generatedReport && typeof generatedReport === 'object' && 'reportId' in generatedReport) {
        console.log(
          `[upload] generated report ${(generatedReport as { reportId: string }).reportId}`
        );
      }

      return reply.status(200).send({
        message: 'Success',
        data: {
          ...uploadResult,
          generatedReport,
        },
      });
    });
  });
}

const RESERVED_FIELD_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

async function processMultipartAndUpload(
  request: FastifyRequest,
  fileName: string,
  passThrough: PassThrough,
  opts: { presignedUrl?: string; contentLength?: string }
): Promise<{ details: Record<string, string>; fileSize: number }> {
  // null-prototype object so unknown keys can't reach Object.prototype.
  const details = Object.create(null) as Record<string, string>;
  const parts = request.parts();
  let fileFound = false;
  let fileSize = 0;

  const savePromise = service.saveResult(fileName, passThrough, {
    presignedUrl: opts.presignedUrl,
    contentLength: opts.contentLength,
    shouldStoreLocalCopy: true,
  });

  try {
    for await (const part of parts) {
      if (part.type === 'field') {
        if (RESERVED_FIELD_KEYS.has(part.fieldname)) continue;
        details[part.fieldname] = part.value as string;
        continue;
      }

      if (part.type === 'file' && !fileFound) {
        fileFound = true;

        const fileStream = part.file;
        fileStream.on('data', (chunk: Buffer) => {
          fileSize += chunk.length;
        });

        await pipeline(fileStream, passThrough);
      }
    }

    if (!fileFound) {
      if (!passThrough.destroyed) passThrough.destroy();
      throw new Error('upload result failed: No file received');
    }

    await savePromise;

    return { details, fileSize };
  } catch (err) {
    if (!passThrough.destroyed) passThrough.destroy();
    throw err;
  }
}

async function maybeGenerateReport(
  resultId: string,
  resultDetails: Record<string, string>
): Promise<unknown> {
  const enabledReportGeneration = resultDetails.triggerReportGeneration === 'true';
  const shouldGenerateForShardedRun =
    enabledReportGeneration && resultDetails.shardTotal && resultDetails.shardTotal !== '1';
  const shouldGenerateForSingleRun = enabledReportGeneration && !resultDetails.shardTotal;

  if (!shouldGenerateForShardedRun && !shouldGenerateForSingleRun) {
    console.log(`[upload] skipping report generation`);
    return null;
  }

  const resultQuery = shouldGenerateForSingleRun
    ? {
        search: resultId,
      }
    : { testRun: resultDetails.testRun, project: resultDetails.project };

  const { result: results, error: resultsError } = await withError(service.getResults(resultQuery));

  if (resultsError) {
    throw new Error(`failed to generate report: ${resultsError.message}`);
  }

  const testRunResults = results?.results;

  console.log(
    `[upload] found ${testRunResults?.length} results for test run ${resultDetails.testRun}`
  );

  const expected = shouldGenerateForSingleRun ? 1 : Number.parseInt(resultDetails.shardTotal, 10);
  if (testRunResults?.length !== expected) {
    return null;
  }

  const ids = testRunResults.map((result: Result) => result.resultID);

  console.log(`[upload] triggering report generation for ${resultDetails.testRun}`);

  const { result, error } = await withError(
    service.generateReport(ids, toReportMetadata(resultDetails))
  );

  if (error) {
    throw new Error(`failed to generate report: ${error.message}`);
  }

  return result;
}

/**
 * Carry the custom fields the client sent with the result (branch, tag,
 * username, whatever else) over to the report generated from it, so the report
 * is filterable by the same tags as the result it came from.
 *
 * For sharded runs the details come from the shard that completed the run; a
 * key missing on that shard is simply absent rather than an empty tag.
 */
function toReportMetadata(resultDetails: Record<string, string>): Record<string, string> {
  const metadata: Record<string, string> = {};

  for (const [key, value] of Object.entries(resultDetails)) {
    if (NON_REPORT_RESULT_FIELDS.has(key)) continue;
    if (typeof value !== 'string') continue;
    metadata[key] = value;
  }

  return metadata;
}
