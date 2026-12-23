import assert from 'node:assert/strict';
import { test } from 'node:test';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import Fastify from 'fastify';
import { SESSION_COOKIE } from './lib/auth/resolve.js';
import { documentApiRoute } from './lib/openapi.js';
import { registerAllApiRoutes } from './routes/index.js';
import { formatTestsQueryValidationError, registerTestsRoutes } from './routes/tests.js';
import { APP_VERSION } from './version.js';

type OpenApiOperation = {
  tags?: string[];
  summary?: string;
  responses?: Record<string, { content?: Record<string, unknown> }>;
  requestBody?: { content: Record<string, unknown> };
  parameters?: Array<{ name: string }>;
  security?: unknown;
};

async function registerOpenApiPlugins(fastify: ReturnType<typeof Fastify>) {
  await fastify.register(fastifySwagger, {
    openapi: {
      info: { title: 'Playwright Reports Server API', version: APP_VERSION },
      components: {
        securitySchemes: {
          sessionCookie: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE },
          bearerAuth: { type: 'http', scheme: 'bearer' },
        },
      },
    },
    transform: documentApiRoute,
    hideUntagged: true,
  });
  await fastify.register(fastifySwaggerUi, { routePrefix: '/documentation' });
}

test('OpenAPI serves the tagged tests endpoint with query and auth metadata', async () => {
  const fastify = Fastify({ logger: false });

  try {
    await registerOpenApiPlugins(fastify);
    await registerTestsRoutes(fastify);

    const response = await fastify.inject('/documentation/json');
    assert.equal(response.statusCode, 200);

    const spec = response.json();
    const operation = spec.paths['/api/tests'].get;
    assert.deepEqual(
      operation.parameters.map((parameter: { name: string }) => parameter.name).sort(),
      [
        'failureCategory',
        'from',
        'limit',
        'offset',
        'project',
        'regressedOnly',
        'regressedSince',
        'resolvedSince',
        'search',
        'slim',
        'sort',
        'status',
        'tiers',
        'to',
      ]
    );
    assert.deepEqual(operation.security, [{ sessionCookie: [] }, { bearerAuth: [] }]);
    assert.deepEqual(Object.keys(operation.responses).sort(), ['200', '400', '401', '403', '500']);

    const successSchema = operation.responses['200'].content['application/json'].schema;
    assert.deepEqual(Object.keys(successSchema.properties).sort(), [
      'data',
      'reportRefs',
      'success',
      'total',
    ]);
    assert.deepEqual(successSchema.required, ['success', 'data', 'total', 'reportRefs']);
    assert.deepEqual(Object.keys(successSchema.properties.data.items.properties).sort(), [
      'annotations',
      'createdAt',
      'emaDuration',
      'fileId',
      'filePath',
      'flakinessResetAt',
      'flakinessScore',
      'history',
      'historyPassRate',
      'isQuarantined',
      'lastRunAt',
      'project',
      'quarantineReason',
      'quarantinedAt',
      'regression',
      'regressionHighlights',
      'tags',
      'testId',
      'title',
      'totalRuns',
    ]);
    assert.equal(spec.paths['/api/auth/signin'], undefined);
  } finally {
    await fastify.close();
  }
});

test('OpenAPI documents every registered API method and path', async () => {
  const fastify = Fastify({ logger: false });
  const registeredOperations: string[] = [];

  fastify.addHook('onRoute', (route) => {
    if (!route.url.startsWith('/api/')) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      const path = route.url.replace(/:([^/]+)/g, '{$1}').replace(/\*/g, '{path}');
      registeredOperations.push(`${method.toLowerCase()} ${path}`);
    }
  });

  try {
    await registerOpenApiPlugins(fastify);
    await registerAllApiRoutes(fastify);

    const response = await fastify.inject('/documentation/json');
    assert.equal(response.statusCode, 200);

    const paths = response.json().paths as Record<string, Record<string, OpenApiOperation>>;
    const documentedOperations = Object.entries(paths).flatMap(([path, pathItem]) =>
      Object.keys(pathItem).map((method) => `${method} ${path}`)
    );
    assert.deepEqual(documentedOperations.sort(), registeredOperations.sort());
    for (const [path, pathItem] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(pathItem)) {
        assert.ok(operation.tags?.length, `${method.toUpperCase()} ${path} has a tag`);
        assert.ok(operation.summary, `${method.toUpperCase()} ${path} has a summary`);
        assert.ok(
          Object.keys(operation.responses ?? {}).length,
          `${method.toUpperCase()} ${path} documents a response`
        );
      }
    }
    assert.deepEqual(Object.keys(paths['/api/report/upload'].post.requestBody?.content ?? {}), [
      'multipart/form-data',
    ]);
    assert.deepEqual(Object.keys(paths['/api/result/upload'].put.requestBody?.content ?? {}), [
      'multipart/form-data',
    ]);
    assert.deepEqual(
      Object.keys(paths['/api/report/{id}/export.pdf'].get.responses?.['200']?.content ?? {}),
      ['application/pdf']
    );
    assert.equal(paths['/api/users/{id}'].patch.parameters?.[0]?.name, 'id');
    assert.equal(paths['/api/auth/signin'].post.security, undefined);
    assert.equal(paths['/api/config'].get.security, undefined);
    assert.deepEqual(paths['/api/config'].patch.security, [
      { sessionCookie: [] },
      { bearerAuth: [] },
    ]);
    assert.equal(paths['/api/serve/{path}'].get.parameters?.[0]?.name, 'path');
    assert.deepEqual(paths['/api/keys'].get.security, [{ sessionCookie: [] }, { bearerAuth: [] }]);
  } finally {
    await fastify.close();
  }
});

test('Fastify query validation errors keep the tests API error response shape', () => {
  const validationError = Object.assign(new Error('querystring validation failed'), {
    validation: [
      { instancePath: '/limit', message: 'must be integer' },
      { instancePath: '/status', message: 'must be equal to one of the allowed values' },
    ],
    validationContext: 'querystring',
  });

  assert.deepEqual(formatTestsQueryValidationError(validationError), {
    success: false,
    error: 'Invalid query parameters',
    issues: [
      { field: 'limit', message: 'must be integer' },
      { field: 'status', message: 'must be equal to one of the allowed values' },
    ],
  });
});
