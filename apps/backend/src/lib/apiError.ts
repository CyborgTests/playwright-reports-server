import { STATUS_CODES } from 'node:http';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

/** Schema of the body `sendApiError` sends. */
export const apiErrorSchema = {
  type: 'object',
  properties: {
    success: { const: false },
    statusCode: { type: 'integer' },
    code: { type: 'string' },
    error: { type: 'string' },
    message: { type: 'string' },
  },
  required: ['success', 'error'],
} as const;

/**
 * Fastify's default error body has no `success` field, so on routes whose error
 * schema requires it a plain 400 failed to serialize and became a 500. This body
 * satisfies both the API's `{ success, error }` shape and Fastify's own.
 */
export function sendApiError(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  const statusCode = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
  if (statusCode >= 500) {
    request.log.error({ err: error }, error.message);
  } else {
    request.log.info({ err: error }, error.message);
  }

  return reply.code(statusCode).send({
    success: false,
    statusCode,
    code: error.code,
    // Clients display `error`, so name the invalid input rather than "Bad Request".
    error: error.validation ? error.message : (STATUS_CODES[statusCode] ?? 'Error'),
    message: error.message,
  });
}
