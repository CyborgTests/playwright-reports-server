import type { FastifyInstance } from 'fastify';

export async function registerSystemRoutes(fastify: FastifyInstance) {
  fastify.get('/api/ping', async () => ({
    status: 'ok',
    timestamp: new Date().toISOString(),
  }));

  fastify.get('/api/health', async () => ({
    status: 'healthy',
    timestamp: new Date().toISOString(),
  }));
}
