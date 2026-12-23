import { randomUUID } from 'node:crypto';
import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../lib/auth/audit.js';
import { assertNotLastAdmin, LastAdminError } from '../lib/auth/invariants.js';
import { authorize } from '../lib/auth/resolve.js';
import { updateUserSchema } from '../lib/auth/schemas.js';
import { generateToken, hashToken } from '../lib/auth/tokens.js';
import { pageResponse, parsePageQuery } from '../lib/pagination.js';
import {
  ROOT_USER_ID,
  resetTokensDb,
  sessionsDb,
  tx,
  type UserRecord,
  usersDb,
} from '../lib/service/db/index.js';

const RESET_TTL_MS = 24 * 60 * 60 * 1000;

const userParamsSchema = z.object({ id: z.string().min(1) });
const usersQuerySchema = z.looseObject({
  page: z.string().optional(),
  limit: z.string().optional(),
  includeInactive: z.string().optional(),
});
const userErrorResponse = {
  type: 'object',
  required: ['error'],
  properties: {
    error: { type: 'string' },
    statusCode: { type: 'integer', const: 400 },
    message: { type: 'string' },
  },
} as const;
const publicUserResponse = {
  type: 'object',
  required: ['id', 'username', 'role', 'disabled', 'createdAt', 'updatedAt'],
  properties: {
    id: { type: 'string' },
    username: { type: 'string' },
    role: { type: 'string', enum: ['admin', 'member', 'readonly'] },
    disabled: { type: 'boolean' },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
} as const;

function toPublic(u: UserRecord) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    disabled: !!u.disabled,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  };
}

function actorId(request: FastifyRequest): string | null {
  return request.auth?.userId ?? null;
}

export async function registerUsersRoutes(fastify: FastifyInstance) {
  await fastify.register(async (f) => {
    f.addHook('preHandler', authorize(CAPABILITIES.manageUsers));

    f.get(
      '/api/users',
      {
        schema: {
          querystring: z.toJSONSchema(usersQuerySchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['data', 'pagination'],
              properties: {
                data: { type: 'array', items: publicUserResponse },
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
            400: userErrorResponse,
          },
        },
      },
      async (request) => {
        const { page, limit, offset } = parsePageQuery(request.query);
        const includeDisabled =
          (request.query as { includeInactive?: string }).includeInactive === 'true';
        return pageResponse(
          usersDb.listUsersPaged(limit, offset, includeDisabled).map(toPublic),
          usersDb.countUsers(includeDisabled),
          page,
          limit
        );
      }
    );

    f.patch(
      '/api/users/:id',
      {
        schema: {
          params: z.toJSONSchema(userParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          body: z.toJSONSchema(updateUserSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['user'],
              properties: { user: { anyOf: [publicUserResponse, { type: 'null' }] } },
            },
            400: userErrorResponse,
            403: userErrorResponse,
            404: userErrorResponse,
            409: userErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        if (id === ROOT_USER_ID) {
          return reply.code(403).send({ error: 'The root account cannot be modified' });
        }
        const parsed = updateUserSchema.safeParse(request.body);
        if (!parsed.success) return reply.code(400).send({ error: 'Invalid payload' });
        const target = usersDb.getUserById(id);
        if (!target) return reply.code(404).send({ error: 'User not found' });

        const { role, disabled } = parsed.data;
        try {
          tx(() => {
            if (disabled === true) {
              assertNotLastAdmin(id);
              usersDb.setUserDisabled(id, true);
            } else if (disabled === false) {
              usersDb.setUserDisabled(id, false);
            }
            if (role && role !== target.role) {
              // Any demotion away from admin must respect the last-admin invariant.
              if (role !== 'admin') assertNotLastAdmin(id);
              usersDb.setUserRole(id, role);
            }
            // Any role change / disable logs the user off immediately so cached
            // session roles can't go stale.
            if (role !== undefined || disabled !== undefined) sessionsDb.deleteSessionsByUser(id);
          });
        } catch (e) {
          if (e instanceof LastAdminError) return reply.code(409).send({ error: e.message });
          throw e;
        }
        if (disabled !== undefined) {
          audit(disabled ? 'user_disable' : 'user_enable', { actor: actorId(request), target: id });
        }
        if (role) audit('user_role_change', { actor: actorId(request), target: id, detail: role });
        const updated = usersDb.getUserById(id);
        return { user: updated ? toPublic(updated) : null };
      }
    );

    f.delete(
      '/api/users/:id',
      {
        schema: {
          params: z.toJSONSchema(userParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['success'],
              properties: { success: { type: 'boolean', const: true } },
            },
            400: userErrorResponse,
            403: userErrorResponse,
            404: userErrorResponse,
            409: userErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        if (id === ROOT_USER_ID) {
          return reply.code(403).send({ error: 'The root account cannot be deleted' });
        }
        if (!usersDb.getUserById(id)) return reply.code(404).send({ error: 'User not found' });
        try {
          tx(() => {
            assertNotLastAdmin(id);
            usersDb.deleteUser(id); // cascades sessions + personal API keys
          });
        } catch (e) {
          if (e instanceof LastAdminError) return reply.code(409).send({ error: e.message });
          throw e;
        }
        audit('user_delete', { actor: actorId(request), target: id });
        return { success: true };
      }
    );

    // Issue a one-time reset link token (shown once; handed to the user out-of-band).
    f.post(
      '/api/users/:id/reset',
      {
        schema: {
          params: z.toJSONSchema(userParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['resetToken', 'expiresInHours'],
              properties: { resetToken: { type: 'string' }, expiresInHours: { type: 'number' } },
            },
            400: userErrorResponse,
            404: userErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        if (id === ROOT_USER_ID || !usersDb.getUserById(id)) {
          return reply.code(404).send({ error: 'User not found' });
        }
        const token = generateToken();
        const now = Date.now();
        resetTokensDb.insertResetToken({
          id: randomUUID(),
          tokenHash: hashToken(token),
          userId: id,
          createdBy: actorId(request),
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + RESET_TTL_MS).toISOString(),
          usedAt: null,
        });
        audit('password_reset_issue', { actor: actorId(request), target: id });
        return { resetToken: token, expiresInHours: RESET_TTL_MS / 3_600_000 };
      }
    );
  });
}
