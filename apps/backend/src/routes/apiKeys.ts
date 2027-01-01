import {
  CAPABILITIES,
  KEY_CAPABILITIES,
  KEY_SCOPES,
  KEY_TYPES,
  type KeyScope,
} from '@playwright-reports/shared';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { can } from '../lib/auth/access.js';
import { mintApiKey, parseScopes } from '../lib/auth/apiKeys.js';
import { audit } from '../lib/auth/audit.js';
import { authorize } from '../lib/auth/resolve.js';
import { createKeySchema } from '../lib/auth/schemas.js';
import { pageResponse, parsePageQuery } from '../lib/pagination.js';
import { type ApiKeyRecord, apiKeysDb, usersDb } from '../lib/service/db/index.js';

const apiKeysQuerySchema = z.looseObject({
  page: z.string().optional(),
  limit: z.string().optional(),
  includeInactive: z.string().optional(),
});
const apiKeyParamsSchema = z.object({ id: z.string().min(1) });
const apiKeyErrorResponse = {
  type: 'object',
  required: ['error'],
  properties: {
    error: { type: 'string' },
    statusCode: { type: 'integer', const: 400 },
    message: { type: 'string' },
  },
} as const;
const publicApiKeyResponse = {
  type: 'object',
  required: [
    'id',
    'label',
    'type',
    'service',
    'ownerUserId',
    'ownerUsername',
    'createdAt',
    'expiresAt',
    'lastUsedAt',
    'revokedAt',
  ],
  properties: {
    id: { type: 'string' },
    label: { type: 'string' },
    type: { type: 'string' },
    service: { type: 'boolean' },
    ownerUserId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    ownerUsername: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    createdAt: { type: 'string' },
    expiresAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    lastUsedAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    revokedAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
} as const;

// The legacy seed key holds both scopes; it shows as `reporter + cli`.
function keyType(scopes: ReturnType<typeof parseScopes>): string {
  if (scopes.includes(KEY_SCOPES.share)) return KEY_TYPES.share;
  const hasUpload = scopes.includes(KEY_SCOPES.upload);
  const hasCli = scopes.includes(KEY_SCOPES.cli);
  if (hasUpload && hasCli) return `${KEY_TYPES.reporter} + ${KEY_TYPES.cli}`;
  return hasUpload ? KEY_TYPES.reporter : KEY_TYPES.cli;
}

function toPublic(k: ApiKeyRecord, ownerUsername: string | null = null) {
  const scopes = parseScopes(k.scopes);
  return {
    id: k.id,
    label: k.label,
    type: keyType(scopes),
    service: k.ownerUserId === null,
    ownerUserId: k.ownerUserId,
    ownerUsername,
    createdAt: k.createdAt,
    expiresAt: k.expiresAt,
    lastUsedAt: k.lastUsedAt,
    revokedAt: k.revokedAt,
  };
}

export async function registerApiKeysRoutes(fastify: FastifyInstance) {
  await fastify.register(async (f) => {
    f.addHook('preHandler', authorize(CAPABILITIES.apiKeysOwn));

    f.get(
      '/api/keys',
      {
        schema: {
          querystring: z.toJSONSchema(apiKeysQuerySchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['data', 'pagination'],
              properties: {
                data: { type: 'array', items: publicApiKeyResponse },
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
            400: apiKeyErrorResponse,
          },
        },
      },
      async (request: FastifyRequest) => {
        const { page, limit, offset } = parsePageQuery(request.query);
        const includeRevoked =
          (request.query as { includeInactive?: string }).includeInactive === 'true';
        if (can(request.auth?.role, CAPABILITIES.apiKeysService)) {
          const rows = apiKeysDb.listAllApiKeysPaged(limit, offset, includeRevoked);
          // Resolve owner names only for this page's keys (not the whole user table).
          const ownerIds = [
            ...new Set(rows.map((k) => k.ownerUserId).filter((id): id is string => id !== null)),
          ];
          const usernameById = new Map(
            ownerIds.map((id) => [id, usersDb.getUserById(id)?.username ?? null])
          );
          const data = rows.map((k) =>
            toPublic(k, k.ownerUserId ? (usernameById.get(k.ownerUserId) ?? null) : null)
          );
          return pageResponse(data, apiKeysDb.countApiKeys(includeRevoked), page, limit);
        }
        const ownerId = request.auth?.userId ?? null;
        if (!ownerId) return pageResponse([], 0, page, limit);
        const data = apiKeysDb
          .listApiKeysByOwnerPaged(ownerId, limit, offset, includeRevoked)
          .map((k) => toPublic(k));
        return pageResponse(
          data,
          apiKeysDb.countApiKeysByOwner(ownerId, includeRevoked),
          page,
          limit
        );
      }
    );

    f.post(
      '/api/keys',
      {
        schema: {
          body: z.toJSONSchema(createKeySchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            201: {
              type: 'object',
              required: ['key', 'apiKey'],
              properties: {
                key: { type: 'string' },
                apiKey: { anyOf: [publicApiKeyResponse, { type: 'null' }] },
              },
            },
            400: apiKeyErrorResponse,
            403: apiKeyErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const parsed = createKeySchema.safeParse(request.body);
        if (!parsed.success) return reply.code(400).send({ error: 'Invalid payload' });
        const { label, type, expiresAt, service } = parsed.data;
        if (service && !can(request.auth?.role, CAPABILITIES.apiKeysService)) {
          return reply.code(403).send({ error: 'Only admins can create service keys' });
        }
        const isShare = type === KEY_TYPES.share;
        if (isShare && !can(request.auth?.role, CAPABILITIES.apiKeysService)) {
          return reply.code(403).send({ error: 'Only admins can create share keys' });
        }
        const ownerUserId = service ? null : (request.auth?.userId ?? null);
        // Preset → stored scopes. Share is view-only; the others are full-content.
        const scopes: KeyScope[] = isShare
          ? [KEY_SCOPES.share]
          : type === KEY_TYPES.reporter
            ? [KEY_SCOPES.upload]
            : [KEY_SCOPES.cli];
        const minted = mintApiKey({
          label,
          scopes,
          capability: isShare ? KEY_CAPABILITIES.read : KEY_CAPABILITIES.content,
          ownerUserId,
          createdBy: request.auth?.userId ?? null,
          expiresAt: expiresAt ?? null,
        });
        audit('key_create', { actor: request.auth?.userId ?? null, target: minted.id });
        const created = apiKeysDb.getApiKeyById(minted.id);
        // `key` is the plaintext, returned exactly once.
        return reply
          .code(201)
          .send({ key: minted.key, apiKey: created ? toPublic(created) : null });
      }
    );

    f.delete(
      '/api/keys/:id',
      {
        schema: {
          params: z.toJSONSchema(apiKeyParamsSchema, { target: 'openapi-3.0', io: 'input' }),
          response: {
            200: {
              type: 'object',
              required: ['success'],
              properties: { success: { type: 'boolean', const: true } },
            },
            400: apiKeyErrorResponse,
            403: apiKeyErrorResponse,
            404: apiKeyErrorResponse,
          },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const key = apiKeysDb.getApiKeyById(id);
        if (!key) return reply.code(404).send({ error: 'Key not found' });
        const isAdmin = can(request.auth?.role, CAPABILITIES.apiKeysService);
        const isOwner = key.ownerUserId !== null && key.ownerUserId === request.auth?.userId;
        // Service keys (no owner) are admin-only; personal keys: owner or admin.
        if (!isAdmin && !isOwner) return reply.code(403).send({ error: 'Forbidden' });
        apiKeysDb.revokeApiKey(id, new Date().toISOString());
        audit('key_revoke', { actor: request.auth?.userId ?? null, target: id });
        return { success: true };
      }
    );
  });

  // Listing/using share tokens is gated by `content:share` (default admin+member),
  // independent of API-key management. Returns plaintext so the served-report "Share"
  // picker can build links; minting still happens via the admin-only POST above.
  fastify.get(
    '/api/keys/share',
    {
      preHandler: authorize(CAPABILITIES.shareReports),
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id', 'label', 'token', 'expiresAt', 'createdAt'],
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    token: { type: 'string' },
                    expiresAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                    createdAt: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    async () => {
      const now = Date.now();
      const data = apiKeysDb
        .listShareKeys()
        .filter((k) => !k.expiresAt || Date.parse(k.expiresAt) > now)
        .filter((k): k is typeof k & { shareToken: string } => !!k.shareToken)
        .map((k) => ({
          id: k.id,
          label: k.label,
          token: k.shareToken,
          expiresAt: k.expiresAt,
          createdAt: k.createdAt,
        }));
      return { data };
    }
  );
}
