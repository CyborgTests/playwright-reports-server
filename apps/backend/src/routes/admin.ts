import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance } from 'fastify';
import { reportDb } from '../lib/service/db/index.js';
import { getLegacyImportStatus, startLegacyImport } from '../lib/service/legacyImport.js';
import { authorize } from './auth.js';

const adminErrorResponse = {
  type: 'object',
  required: ['success', 'error'],
  properties: { success: { type: 'boolean', const: false }, error: { type: 'string' } },
} as const;
const importCountResponse = {
  type: 'object',
  required: ['imported', 'skipped', 'total'],
  properties: {
    imported: { type: 'integer' },
    skipped: { type: 'integer' },
    total: { type: 'integer' },
  },
} as const;

export async function registerAdminRoutes(fastify: FastifyInstance) {
  // one-time, admin-only import of reports/results from the original file-based server.
  // Refuses to start unless the reports table is empty.
  fastify.post(
    '/api/admin/migrate-legacy',
    {
      preHandler: authorize(CAPABILITIES.configServer),
      schema: {
        response: {
          202: {
            type: 'object',
            required: ['success', 'started'],
            properties: {
              success: { type: 'boolean', const: true },
              started: { type: 'boolean', const: true },
            },
          },
          409: adminErrorResponse,
        },
      },
    },
    async (_request, reply) => {
      if (reportDb.getCount() > 0) {
        return reply.code(409).send({
          success: false,
          error: 'reports already exist; legacy migration only runs on an empty reports table',
        });
      }

      const { started, reason } = startLegacyImport();
      if (!started) {
        return reply.code(409).send({ success: false, error: reason ?? 'already running' });
      }
      return reply.code(202).send({ success: true, started: true });
    }
  );

  fastify.get(
    '/api/admin/migrate-legacy/status',
    {
      preHandler: authorize(CAPABILITIES.configServer),
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['success', 'status', 'reportsExist'],
            properties: {
              success: { type: 'boolean', const: true },
              status: {
                type: 'object',
                required: ['phase', 'summary', 'error', 'startedAt', 'finishedAt'],
                properties: {
                  phase: { type: 'string', enum: ['idle', 'running', 'done', 'failed'] },
                  summary: {
                    type: 'object',
                    required: ['reports', 'results', 'errors'],
                    properties: {
                      reports: importCountResponse,
                      results: importCountResponse,
                      errors: { type: 'array', items: { type: 'string' } },
                    },
                  },
                  error: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  startedAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  finishedAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                },
              },
              reportsExist: { type: 'boolean' },
            },
          },
        },
      },
    },
    async () => ({
      success: true,
      status: getLegacyImportStatus(),
      reportsExist: reportDb.getCount() > 0,
    })
  );
}
