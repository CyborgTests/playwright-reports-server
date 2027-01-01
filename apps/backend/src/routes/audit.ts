import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pageResponse, parsePageQuery } from '../lib/pagination.js';
import { authAuditDb, usersDb } from '../lib/service/db/index.js';
import { authorize } from './auth.js';

const auditQuerySchema = z.looseObject({
  page: z.string().optional(),
  limit: z.string().optional(),
  action: z.string().optional(),
  actor: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});
const auditRequestErrorResponse = {
  type: 'object',
  required: ['statusCode', 'error', 'message'],
  properties: {
    statusCode: { type: 'integer', const: 400 },
    error: { type: 'string' },
    message: { type: 'string' },
  },
} as const;

export async function registerAuditRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/audit',
    {
      preHandler: authorize(CAPABILITIES.manageUsers),
      schema: {
        querystring: z.toJSONSchema(auditQuerySchema, { target: 'openapi-3.0', io: 'input' }),
        response: {
          200: {
            type: 'object',
            required: ['data', 'pagination'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id', 'ts', 'action', 'actor', 'target', 'detail'],
                  properties: {
                    id: { type: 'string' },
                    ts: { type: 'string' },
                    action: { type: 'string' },
                    actor: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                    target: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                    detail: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  },
                },
              },
              pagination: {
                type: 'object',
                required: ['page', 'limit', 'total', 'totalPages', 'hasMore'],
                properties: {
                  page: { type: 'integer' },
                  limit: { type: 'integer' },
                  total: { type: 'integer' },
                  totalPages: { type: 'integer' },
                  hasMore: { type: 'boolean' },
                },
              },
            },
          },
          400: auditRequestErrorResponse,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { page, limit, offset } = parsePageQuery(request.query);
      const { action, actor, from, to } = request.query as {
        action?: string;
        actor?: string;
        from?: string;
        to?: string;
      };

      const { rows, total } = authAuditDb.list({ action, actor, from, to, limit, offset });

      const labels = new Map<string, string>();
      for (const row of rows) {
        for (const value of [row.actor, row.target]) {
          if (value && !labels.has(value)) {
            labels.set(value, usersDb.getUserById(value)?.username ?? value);
          }
        }
      }

      const data = rows.map((row) => ({
        id: row.id,
        ts: row.ts,
        action: row.action,
        actor: row.actor ? (labels.get(row.actor) ?? row.actor) : null,
        target: row.target ? (labels.get(row.target) ?? row.target) : null,
        detail: row.detail,
      }));

      return reply.send(pageResponse(data, total, page, limit));
    }
  );
}
