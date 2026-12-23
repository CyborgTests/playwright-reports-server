import type { FastifyInstance } from 'fastify';

export async function registerSystemRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/ping',
    {
      schema: {
        querystring: { type: 'object', properties: {} },
        response: {
          200: {
            type: 'object',
            required: ['status', 'timestamp'],
            properties: {
              status: { type: 'string', const: 'ok' },
              timestamp: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
    },
    async () => ({
      status: 'ok',
      timestamp: new Date().toISOString(),
    })
  );

  fastify.get(
    '/api/health',
    {
      schema: {
        querystring: { type: 'object', properties: {} },
        response: {
          200: {
            type: 'object',
            required: ['status', 'timestamp'],
            properties: {
              status: { type: 'string', const: 'healthy' },
              timestamp: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
    },
    async () => ({
      status: 'healthy',
      timestamp: new Date().toISOString(),
    })
  );
}
