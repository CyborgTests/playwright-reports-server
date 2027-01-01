import { randomUUID } from 'node:crypto';
import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../lib/auth/audit.js';
import { authorize } from '../lib/auth/resolve.js';
import { createInviteSchema } from '../lib/auth/schemas.js';
import { generateToken, hashToken } from '../lib/auth/tokens.js';
import { pageResponse, parsePageQuery } from '../lib/pagination.js';
import { type InviteRecord, invitesDb } from '../lib/service/db/index.js';

const invitesQuerySchema = z.looseObject({
  page: z.string().optional(),
  limit: z.string().optional(),
  includeInactive: z.string().optional(),
});
const inviteParamsSchema = z.object({ id: z.string().min(1) });
const inviteErrorResponse = {
  type: 'object',
  required: ['error'],
  properties: {
    error: { type: 'string' },
    statusCode: { type: 'integer', const: 400 },
    message: { type: 'string' },
  },
} as const;
const publicInviteResponse = {
  type: 'object',
  required: [
    'id',
    'role',
    'createdAt',
    'expiresAt',
    'maxUses',
    'useCount',
    'revokedAt',
    'createdUsernames',
  ],
  properties: {
    id: { type: 'string' },
    role: { type: 'string', enum: ['admin', 'member', 'readonly'] },
    createdAt: { type: 'string' },
    expiresAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    maxUses: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    useCount: { type: 'integer' },
    revokedAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    createdUsernames: { type: 'array', items: { type: 'string' } },
  },
} as const;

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

function toPublic(i: InviteRecord, createdUsernames: string[] = []) {
  return {
    id: i.id,
    role: i.role,
    createdAt: i.createdAt,
    expiresAt: i.expiresAt,
    maxUses: i.maxUses,
    useCount: i.useCount,
    revokedAt: i.revokedAt,
    createdUsernames,
  };
}

function actorId(request: FastifyRequest): string | null {
  return request.auth?.userId ?? null;
}

export async function registerInvitesRoutes(fastify: FastifyInstance) {
  await fastify.register(async (f) => {
    f.addHook('preHandler', authorize(CAPABILITIES.manageInvites));

    f.get(
      '/api/invites',
      {
        schema: {
          querystring: z.toJSONSchema(invitesQuerySchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['data', 'pagination'],
              properties: {
                data: { type: 'array', items: publicInviteResponse },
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
            400: inviteErrorResponse,
          },
        },
      },
      async (request) => {
        const { page, limit, offset } = parsePageQuery(request.query);
        const includeRevoked =
          (request.query as { includeInactive?: string }).includeInactive === 'true';
        const byInvite = invitesDb.usernamesByInvite();
        return pageResponse(
          invitesDb
            .listInvitesPaged(limit, offset, includeRevoked)
            .map((i) => toPublic(i, byInvite.get(i.id) ?? [])),
          invitesDb.countInvites(includeRevoked),
          page,
          limit
        );
      }
    );

    f.post(
      '/api/invites',
      {
        schema: {
          body: zodJsonSchema(createInviteSchema),
          response: {
            201: {
              type: 'object',
              required: ['code', 'invite'],
              properties: {
                code: { type: 'string' },
                invite: { anyOf: [publicInviteResponse, { type: 'null' }] },
              },
            },
            400: inviteErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const parsed = createInviteSchema.safeParse(request.body);
        if (!parsed.success) return reply.code(400).send({ error: 'Invalid payload' });
        const code = generateToken();
        const id = randomUUID();
        invitesDb.insertInvite({
          id,
          codeHash: hashToken(code),
          role: 'readonly', // new accounts start read-only; admins promote later
          createdBy: actorId(request),
          createdAt: new Date().toISOString(),
          expiresAt: parsed.data.expiresAt ?? null,
          maxUses: parsed.data.maxUses ?? null,
          useCount: 0,
          revokedAt: null,
        });
        audit('invite_create', { actor: actorId(request), target: id });
        const created = invitesDb.getInviteByHash(hashToken(code));
        // `code` is returned once for the admin to share; only its hash is stored.
        return reply.code(201).send({ code, invite: created ? toPublic(created) : null });
      }
    );

    f.delete(
      '/api/invites/:id',
      {
        schema: {
          params: z.toJSONSchema(inviteParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['success'],
              properties: { success: { type: 'boolean', const: true } },
            },
            400: inviteErrorResponse,
          },
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        invitesDb.revokeInvite(id, new Date().toISOString());
        audit('invite_revoke', { actor: actorId(request), target: id });
        return { success: true };
      }
    );
  });
}
