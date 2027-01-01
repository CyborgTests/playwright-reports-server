import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type DataEntityKind, dataEvents } from '../lib/service/dataEvents.js';
import { openSseStream } from '../lib/sse.js';
import { authorize } from './auth.js';

const emptyRequestSchema = { type: 'object', additionalProperties: true } as const;
const changedEventSchema = z.object({ kinds: z.array(z.enum(['report', 'result'])) }).strict();
export async function registerEventsRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/events',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: {
          200: {
            description: 'Server-sent event stream of data changes.',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
              },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const stream = openSseStream(fastify, request, reply, 'events');

      let flush: NodeJS.Timeout | undefined;
      const pending = new Set<DataEntityKind>();

      const sendChanged = (kinds: DataEntityKind[]): boolean => {
        const parsed = changedEventSchema.safeParse({ kinds });
        if (!parsed.success) {
          fastify.log.error({ issues: parsed.error.issues }, 'Invalid data-change event payload');
          stream.close();
          return false;
        }
        return stream.event('changed', parsed.data);
      };
      const sendPending = () => {
        flush = undefined;
        if (stream.closed || pending.size === 0) return;
        const kinds = [...pending];
        pending.clear();
        sendChanged(kinds);
      };

      const onChange = (kind: DataEntityKind) => {
        if (stream.closed) return;
        pending.add(kind);
        if (!flush) flush = setTimeout(sendPending, 750);
      };

      stream.onClose(() => {
        if (flush) clearTimeout(flush);
        dataEvents.off('changed', onChange);
      });

      if (!sendChanged(['report', 'result'])) return;
      dataEvents.on('changed', onChange);
    }
  );
}
