import { CAPABILITIES } from '@playwright-reports/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { DashboardNameConflictError, qualityDashboardsDb } from '../lib/service/db/index.js';
import { qualityDashboardsService } from '../lib/service/qualityDashboards.js';
import { authorize } from './auth.js';

const GradeSchema = z.enum(['S', 'A', 'B', 'C', 'D', 'F']);
const FormulaSchema = z.enum(['strict', 'lenient']);
const GradeBandsSchema = z.object({
  S: z.number().min(0).max(100),
  A: z.number().min(0).max(100),
  B: z.number().min(0).max(100),
  C: z.number().min(0).max(100),
  D: z.number().min(0).max(100),
});

const DashboardCreateSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/, 'slug must be lowercase letters, numbers, or dashes')
    .optional(),
  isDefault: z.boolean().optional(),
  homeOrder: z.number().int().min(0).max(10000).optional(),
  stalenessDays: z.number().int().min(0).max(365).optional(),
  defaultGradeBands: GradeBandsSchema.optional(),
  defaultFormula: FormulaSchema.optional(),
  defaultMinOkGrade: GradeSchema.optional(),
});

const DashboardUpdateSchema = DashboardCreateSchema.partial();

const ReorderSchema = z.object({
  orderedIds: z.array(z.string()).min(1).max(100),
});

const NodeInputSchema = z.object({
  id: z.string().optional(),
  parentNodeId: z.string().nullable(),
  kind: z.enum(['group', 'project']),
  name: z.string().min(1).max(120),
  projectName: z.string().nullable().optional(),
  weight: z.number().min(0).max(1000),
  sortOrder: z.number().int(),
  gradeBands: GradeBandsSchema.nullable().optional(),
  formula: FormulaSchema.nullable().optional(),
  minOkGrade: GradeSchema.nullable().optional(),
});

const TreeReplaceSchema = z.object({
  nodes: z.array(NodeInputSchema),
});

const toInputJsonSchema = (schema: z.ZodType) =>
  normalizeOpenApiSchema(z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' })) as object;
function normalizeOpenApiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeOpenApiSchema);
  if (!value || typeof value !== 'object') return value;
  const output = Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      normalizeOpenApiSchema(child),
    ])
  ) as Record<string, unknown>;
  if (output.exclusiveMinimum === true) {
    output.exclusiveMinimum = typeof output.minimum === 'number' ? output.minimum : 0;
    delete output.minimum;
  }
  if (output.exclusiveMaximum === true) {
    output.exclusiveMaximum = typeof output.maximum === 'number' ? output.maximum : 0;
    delete output.maximum;
  }
  if (output.nullable === true) {
    delete output.nullable;
    return { anyOf: [output, { type: 'null' }] };
  }
  return output;
}
const emptyRequestSchema = { type: 'object', additionalProperties: true } as const;
const dashboardSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    slug: { type: 'string' },
    isDefault: { type: 'boolean' },
    homeOrder: { type: 'number' },
    stalenessDays: { type: 'number' },
    defaultGradeBands: {
      type: 'object',
      properties: {
        S: { type: 'number' },
        A: { type: 'number' },
        B: { type: 'number' },
        C: { type: 'number' },
        D: { type: 'number' },
      },
      required: ['S', 'A', 'B', 'C', 'D'],
      additionalProperties: false,
    },
    defaultFormula: { enum: ['strict', 'lenient'] },
    defaultMinOkGrade: { enum: ['S', 'A', 'B', 'C', 'D', 'F'] },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
  required: [
    'id',
    'name',
    'slug',
    'isDefault',
    'homeOrder',
    'stalenessDays',
    'defaultGradeBands',
    'defaultFormula',
    'defaultMinOkGrade',
    'createdAt',
    'updatedAt',
  ],
  additionalProperties: false,
} as const;
const dashboardSummarySchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    slug: { type: 'string' },
    isDefault: { type: 'boolean' },
    homeOrder: { type: 'number' },
  },
  required: ['id', 'name', 'slug', 'isDefault', 'homeOrder'],
  additionalProperties: false,
} as const;
const nodeSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    dashboardId: { type: 'string' },
    parentNodeId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    kind: { enum: ['group', 'project'] },
    name: { type: 'string' },
    projectName: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    weight: { type: 'number' },
    sortOrder: { type: 'number' },
    gradeBands: {
      anyOf: [
        {
          type: 'object',
          properties: {
            S: { type: 'number' },
            A: { type: 'number' },
            B: { type: 'number' },
            C: { type: 'number' },
            D: { type: 'number' },
          },
          required: ['S', 'A', 'B', 'C', 'D'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
    formula: { anyOf: [{ enum: ['strict', 'lenient'] }, { type: 'null' }] },
    minOkGrade: { anyOf: [{ enum: ['S', 'A', 'B', 'C', 'D', 'F'] }, { type: 'null' }] },
  },
  required: [
    'id',
    'dashboardId',
    'parentNodeId',
    'kind',
    'name',
    'projectName',
    'weight',
    'sortOrder',
    'gradeBands',
    'formula',
    'minOkGrade',
  ],
  additionalProperties: false,
} as const;
export const qualityNodeSnapshotSchema = {
  type: 'object',
  properties: {
    nodeId: { type: 'string' },
    kind: { enum: ['group', 'project'] },
    name: { type: 'string' },
    weight: { type: 'number' },
    passRate: { type: 'number' },
    grade: { enum: ['S', 'A', 'B', 'C', 'D', 'F'] },
    isOk: { type: 'boolean' },
    minOkGrade: { enum: ['S', 'A', 'B', 'C', 'D', 'F'] },
    formulaUsed: { enum: ['strict', 'lenient'] },
    bandsUsed: dashboardSchema.properties.defaultGradeBands,
    previousPassRate: { type: 'number' },
    trend: { enum: ['up', 'down', 'flat'] },
    empty: { type: 'boolean' },
    projectName: { type: 'string' },
    latestReportId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    latestReportAt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    stale: { type: 'boolean' },
    hasReports: { type: 'boolean' },
    stats: {
      type: 'object',
      properties: {
        passed: { type: 'number' },
        failed: { type: 'number' },
        flaky: { type: 'number' },
        skipped: { type: 'number' },
        total: { type: 'number' },
      },
      required: ['passed', 'failed', 'flaky', 'skipped', 'total'],
      additionalProperties: false,
    },
    children: {
      type: 'array',
      items: { $ref: '#/definitions/QualityNodeSnapshot' },
    },
  },
  required: [
    'nodeId',
    'kind',
    'name',
    'weight',
    'passRate',
    'grade',
    'isOk',
    'minOkGrade',
    'formulaUsed',
    'bandsUsed',
  ],
  additionalProperties: false,
} as const;
const snapshotResponse = {
  type: 'object',
  properties: {
    success: { const: true },
    data: {
      type: 'object',
      properties: {
        dashboard: dashboardSchema,
        root: { $ref: '#/definitions/QualityNodeSnapshot' },
        computedAt: { type: 'string' },
      },
      required: ['dashboard', 'root', 'computedAt'],
      additionalProperties: false,
    },
  },
  required: ['success', 'data'],
  additionalProperties: false,
  definitions: { QualityNodeSnapshot: qualityNodeSnapshotSchema },
} as const;
const homeSnapshotsResponse = {
  type: 'object',
  properties: {
    success: { const: true },
    data: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          dashboard: dashboardSchema,
          root: { $ref: '#/definitions/QualityNodeSnapshot' },
          computedAt: { type: 'string' },
        },
        required: ['dashboard', 'root', 'computedAt'],
        additionalProperties: false,
      },
    },
  },
  required: ['success', 'data'],
  additionalProperties: false,
  definitions: { QualityNodeSnapshot: qualityNodeSnapshotSchema },
} as const;
const successResponse = (data: object) => ({
  type: 'object',
  properties: { success: { const: true }, data },
  required: ['success', 'data'],
  additionalProperties: false,
});
const dashboardParamsSchema = toInputJsonSchema(z.object({ slug: z.string() }));
const idParamsSchema = toInputJsonSchema(z.object({ id: z.string() }));

function handleAuth(request: FastifyRequest, reply: FastifyReply) {
  return authorize(CAPABILITIES.view)(request, reply);
}

// Dashboard definitions are config - only admins may create/edit/delete/reorder.
function handleAdmin(request: FastifyRequest, reply: FastifyReply) {
  return authorize(CAPABILITIES.manageQualityDashboards)(request, reply);
}

export async function registerQualityRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/quality/dashboards',
    {
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: { 200: successResponse({ type: 'array', items: dashboardSummarySchema }) },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authResult = await handleAuth(request, reply);
      if (authResult) return;

      const dashboards = qualityDashboardsDb.listDashboards();
      return reply.send({ success: true, data: dashboards });
    }
  );

  fastify.get(
    '/api/quality/dashboards/:slug',
    {
      schema: {
        params: dashboardParamsSchema,
        querystring: emptyRequestSchema,
        response: {
          200: successResponse({
            type: 'object',
            properties: { dashboard: dashboardSchema, nodes: { type: 'array', items: nodeSchema } },
            required: ['dashboard', 'nodes'],
            additionalProperties: false,
          }),
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authResult = await handleAuth(request, reply);
      if (authResult) return;

      const { slug } = request.params as { slug: string };
      const config = qualityDashboardsService.getConfigBySlug(slug);
      if (!config) {
        return reply.status(404).send({ success: false, error: 'Dashboard not found' });
      }
      return reply.send({ success: true, data: config });
    }
  );

  fastify.get(
    '/api/quality/dashboards/:slug/snapshot',
    {
      schema: {
        params: dashboardParamsSchema,
        querystring: emptyRequestSchema,
        response: { 200: snapshotResponse },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authResult = await handleAuth(request, reply);
      if (authResult) return;

      const { slug } = request.params as { slug: string };
      const snapshot = qualityDashboardsService.getSnapshotBySlug(slug);
      if (!snapshot) {
        return reply.status(404).send({ success: false, error: 'Dashboard not found' });
      }
      return reply.send({ success: true, data: snapshot });
    }
  );

  fastify.post(
    '/api/quality/dashboards',
    {
      attachValidation: true,
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(DashboardCreateSchema),
        response: { 200: successResponse(dashboardSchema) },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authResult = await handleAdmin(request, reply);
      if (authResult) return;

      const parsed = DashboardCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ success: false, error: 'Invalid input', issues: parsed.error.issues });
      }

      try {
        const created = qualityDashboardsDb.createDashboard(parsed.data);
        return reply.send({ success: true, data: created });
      } catch (err) {
        if (err instanceof DashboardNameConflictError) {
          return reply.status(409).send({ success: false, error: err.message });
        }
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('UNIQUE') && message.includes('slug')) {
          return reply
            .status(409)
            .send({ success: false, error: 'A dashboard with that slug already exists' });
        }
        request.log.error({ err: message }, 'create dashboard failed');
        return reply.status(500).send({ success: false, error: 'Failed to create dashboard' });
      }
    }
  );

  fastify.patch(
    '/api/quality/dashboards/:id',
    {
      attachValidation: true,
      schema: {
        params: idParamsSchema,
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(DashboardUpdateSchema),
        response: { 200: successResponse(dashboardSchema) },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authResult = await handleAdmin(request, reply);
      if (authResult) return;

      const { id } = request.params as { id: string };
      const parsed = DashboardUpdateSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ success: false, error: 'Invalid input', issues: parsed.error.issues });
      }

      try {
        const updated = qualityDashboardsDb.updateDashboard(id, parsed.data);
        if (!updated) {
          return reply.status(404).send({ success: false, error: 'Dashboard not found' });
        }
        return reply.send({ success: true, data: updated });
      } catch (err) {
        if (err instanceof DashboardNameConflictError) {
          return reply.status(409).send({ success: false, error: err.message });
        }
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('UNIQUE') && message.includes('slug')) {
          return reply
            .status(409)
            .send({ success: false, error: 'A dashboard with that slug already exists' });
        }
        request.log.error({ err: message }, 'update dashboard failed');
        return reply.status(500).send({ success: false, error: 'Failed to update dashboard' });
      }
    }
  );

  fastify.delete(
    '/api/quality/dashboards/:id',
    {
      schema: {
        params: idParamsSchema,
        querystring: emptyRequestSchema,
        response: {
          200: {
            type: 'object',
            properties: { success: { const: true } },
            required: ['success'],
            additionalProperties: false,
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authResult = await handleAdmin(request, reply);
      if (authResult) return;

      const { id } = request.params as { id: string };
      const removed = qualityDashboardsDb.deleteDashboard(id);
      if (!removed) {
        return reply.status(404).send({ success: false, error: 'Dashboard not found' });
      }
      return reply.send({ success: true });
    }
  );

  fastify.put(
    '/api/quality/dashboards/:id/tree',
    {
      attachValidation: true,
      schema: {
        params: idParamsSchema,
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(TreeReplaceSchema),
        response: {
          200: successResponse({
            type: 'object',
            properties: { nodes: { type: 'array', items: nodeSchema } },
            required: ['nodes'],
            additionalProperties: false,
          }),
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authResult = await handleAdmin(request, reply);
      if (authResult) return;

      const { id } = request.params as { id: string };
      const parsed = TreeReplaceSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ success: false, error: 'Invalid input', issues: parsed.error.issues });
      }

      for (const node of parsed.data.nodes) {
        if (node.kind === 'project' && !node.projectName) {
          return reply.status(400).send({
            success: false,
            error: `Project node "${node.name}" missing projectName`,
          });
        }
      }

      try {
        const nodes = qualityDashboardsDb.replaceTree(id, parsed.data.nodes);
        return reply.send({ success: true, data: { nodes } });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('Cyclic') || message.includes('parentNodeId')) {
          return reply.status(400).send({ success: false, error: message });
        }
        if (message.includes('not found')) {
          return reply.status(404).send({ success: false, error: message });
        }
        request.log.error({ err: message }, 'replace tree failed');
        return reply.status(500).send({ success: false, error: 'Failed to save tree' });
      }
    }
  );

  fastify.get(
    '/api/quality/projects',
    {
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: { 200: successResponse({ type: 'array', items: { type: 'string' } }) },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authResult = await handleAuth(request, reply);
      if (authResult) return;

      const projects = qualityDashboardsDb.listAvailableProjects();
      return reply.send({ success: true, data: projects });
    }
  );

  fastify.get(
    '/api/quality/home',
    {
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        response: { 200: homeSnapshotsResponse },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authResult = await handleAuth(request, reply);
      if (authResult) return;

      const snapshots = qualityDashboardsService.getHomeSnapshots();
      return reply.send({ success: true, data: snapshots });
    }
  );

  fastify.put(
    '/api/quality/home/order',
    {
      attachValidation: true,
      schema: {
        params: emptyRequestSchema,
        querystring: emptyRequestSchema,
        body: toInputJsonSchema(ReorderSchema),
        response: { 200: successResponse({ type: 'array', items: dashboardSchema }) },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authResult = await handleAdmin(request, reply);
      if (authResult) return;

      const parsed = ReorderSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ success: false, error: 'Invalid input', issues: parsed.error.issues });
      }

      const pinned = qualityDashboardsDb.reorderPinned(parsed.data.orderedIds);
      return reply.send({ success: true, data: pinned });
    }
  );
}
