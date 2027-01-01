import assert from 'node:assert/strict';
import { test } from 'node:test';
import fastifyResponseValidation from '@fastify/response-validation';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import addFormats from 'ajv-formats';
import Fastify from 'fastify';
import { SESSION_COOKIE } from './lib/auth/resolve.js';
import { documentApiRoute, openApiComponents } from './lib/openapi.js';
import { perFileStepSchema } from './routes/cli.js';
import { registerAllApiRoutes } from './routes/index.js';
import { qualityNodeSnapshotSchema } from './routes/quality.js';
import { formatTestsQueryValidationError, registerTestsRoutes } from './routes/tests.js';
import { APP_VERSION } from './version.js';

type OpenApiOperation = {
  tags?: string[];
  summary?: string;
  responses?: Record<string, { content?: Record<string, { schema?: unknown }> }>;
  requestBody?: { content: Record<string, unknown> };
  parameters?: Array<{ in?: string; name: string }>;
  security?: unknown;
};

type RegisteredApiRoute = {
  method: string;
  url: string;
  route: {
    schema?: {
      body?: unknown;
      headers?: unknown;
      params?: unknown;
      querystring?: unknown;
      response?: unknown;
    };
  };
};

async function registerOpenApiPlugins(fastify: ReturnType<typeof Fastify>) {
  await fastify.register(fastifyResponseValidation, {
    ajv: {
      plugins: [addFormats],
      removeAdditional: false,
      strict: false,
      useDefaults: false,
    },
  });
  await fastify.register(fastifySwagger, {
    openapi: {
      info: { title: 'Playwright Reports Server API', version: APP_VERSION },
      components: {
        schemas: openApiComponents({
          PerFileStep: perFileStepSchema,
          QualityNodeSnapshot: qualityNodeSnapshotSchema,
        }),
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
  const registeredRoutes: RegisteredApiRoute[] = [];

  fastify.addHook('onRoute', (route) => {
    if (!route.url.startsWith('/api/')) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      registeredRoutes.push({ method, url: route.url, route });
    }
  });

  try {
    await registerOpenApiPlugins(fastify);
    await registerAllApiRoutes(fastify);

    const response = await fastify.inject('/documentation/json');
    assert.equal(response.statusCode, 200);

    const paths = response.json().paths as Record<string, Record<string, OpenApiOperation>>;
    const registeredOperations = registeredRoutes.map(({ method, url }) => {
      const path = url.replace(/:([^/]+)/g, '{$1}').replace(/\*/g, '{path}');
      return `${method.toLowerCase()} ${path}`;
    });
    const documentedOperations = Object.entries(paths).flatMap(([path, pathItem]) =>
      Object.keys(pathItem).map((method) => `${method} ${path}`)
    );
    assert.deepEqual(documentedOperations.sort(), registeredOperations.sort());
    for (const route of registeredRoutes) {
      const operation = `${route.method} ${route.url}`;
      const path = route.url.replace(/:([^/]+)/g, '{$1}').replace(/\*/g, '{path}');
      const documentedRoute = paths[path]?.[route.method.toLowerCase()];
      const schema = route.route.schema;
      assert.ok(schema, `${operation} has a Fastify schema`);
      assert.ok(schema.response, `${operation} has a response schema`);
      assert.ok(
        schema.body || schema.headers || schema.params || schema.querystring,
        `${operation} has a request schema`
      );
      const pathParameters = [...route.url.matchAll(/:([^/]+)/g)].map((match) => match[1]);
      if (pathParameters.length > 0) {
        const params = schema.params as
          | { properties?: Record<string, unknown>; required?: string[] }
          | undefined;
        for (const name of pathParameters) {
          assert.ok(params?.properties?.[name], `${operation} validates path parameter ${name}`);
          assert.ok(
            params?.required?.includes(name),
            `${operation} requires path parameter ${name}`
          );
          assert.ok(
            documentedRoute?.parameters?.some(
              (parameter) => parameter.in === 'path' && parameter.name === name
            ),
            `${operation} documents path parameter ${name}`
          );
        }
      }
      if (route.url.includes('*')) {
        const params = schema.params as
          | { properties?: Record<string, unknown>; required?: string[] }
          | undefined;
        assert.ok(params?.properties?.['*'], `${operation} validates its wildcard path`);
        assert.ok(params?.required?.includes('*'), `${operation} requires its wildcard path`);
        assert.ok(
          documentedRoute?.parameters?.some(
            (parameter) => parameter.name === 'path' && parameter.in === 'path'
          ),
          `${operation} documents its wildcard as a path parameter`
        );
      }
      const query = schema.querystring as { properties?: Record<string, unknown> } | undefined;
      for (const name of Object.keys(query?.properties ?? {})) {
        assert.ok(
          documentedRoute?.parameters?.some(
            (parameter) => parameter.in === 'query' && parameter.name === name
          ),
          `${operation} documents query parameter ${name}`
        );
      }
      if (schema.body) {
        assert.ok(
          Object.values(documentedRoute?.requestBody?.content ?? {}).some(
            (mediaType) =>
              typeof mediaType === 'object' && mediaType !== null && 'schema' in mediaType
          ),
          `${operation} documents its request body schema`
        );
      }
    }
    const pingResponse = await fastify.inject('/api/ping');
    assert.equal(pingResponse.statusCode, 200);
    assert.deepEqual(Object.keys(pingResponse.json()).sort(), ['status', 'timestamp']);
    const invalidReportResponse = await fastify.inject({
      method: 'POST',
      url: '/api/report/generate',
      payload: {},
    });
    assert.equal(invalidReportResponse.statusCode, 400);
    const missingStaticResponse = await fastify.inject(
      '/api/static/__openapi-schema-test-missing__.png'
    );
    assert.equal(missingStaticResponse.statusCode, 404);
    for (const [path, pathItem] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(pathItem)) {
        assert.ok(operation.tags?.length, `${method.toUpperCase()} ${path} has a tag`);
        assert.ok(operation.summary, `${method.toUpperCase()} ${path} has a summary`);
        assert.ok(
          Object.keys(operation.responses ?? {}).length,
          `${method.toUpperCase()} ${path} documents a response`
        );
        assert.ok(
          Object.values(operation.responses ?? {}).some((response) =>
            Object.values(response.content ?? {}).some(
              (mediaType) => mediaType.schema !== undefined
            )
          ),
          `${method.toUpperCase()} ${path} documents a response schema`
        );
        const successfulResponses = Object.entries(operation.responses ?? {}).filter(([status]) =>
          /^[23](?:\d\d|xx)$/.test(status)
        );
        assert.ok(
          successfulResponses.some(
            ([status, response]) =>
              ['204', '304'].includes(status) ||
              Object.values(response.content ?? {}).some(
                (mediaType) => mediaType.schema !== undefined
              )
          ),
          `${method.toUpperCase()} ${path} documents a successful response schema`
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
    assert.ok(
      paths['/api/users/{id}'].patch.parameters?.some(
        (parameter) => parameter.name === 'id' && parameter.in === 'path'
      )
    );
    assert.equal(paths['/api/auth/signin'].post.security, undefined);
    assert.equal(paths['/api/config'].get.security, undefined);
    assert.deepEqual(paths['/api/info'].get.security, [{ sessionCookie: [] }, { bearerAuth: [] }]);
    assert.deepEqual(paths['/api/config'].patch.security, [
      { sessionCookie: [] },
      { bearerAuth: [] },
    ]);
    assert.ok(
      paths['/api/serve/{path}'].get.parameters?.some(
        (parameter) => parameter.name === 'path' && parameter.in === 'path'
      )
    );
    assert.deepEqual(paths['/api/keys'].get.security, [{ sessionCookie: [] }, { bearerAuth: [] }]);
    assert.deepEqual(paths['/api/config/cleanup-estimates'].get.parameters ?? [], []);
    const { schemas } = response.json().components;
    for (const [, name] of response.body.matchAll(/"#\/components\/schemas\/([^"]+)"/g)) {
      assert.ok(schemas[name], `referenced schema ${name} is defined`);
    }
    // OpenAPI 3.0 only allows boolean exclusive bounds.
    assert.doesNotMatch(response.body, /"exclusiveM(?:in|ax)imum":-?\d/);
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

test('Fastify validates handler responses against the route response schema', async () => {
  const fastify = Fastify({ logger: false });

  try {
    await fastify.register(fastifyResponseValidation, {
      ajv: {
        plugins: [addFormats],
        removeAdditional: false,
        strict: false,
        useDefaults: false,
      },
    });
    fastify.get(
      '/response-validation',
      {
        schema: {
          response: {
            200: {
              type: 'object',
              required: ['value'],
              properties: { value: { type: 'string' } },
            },
          },
        },
      },
      async () => ({ value: 42 })
    );

    const response = await fastify.inject('/response-validation');
    assert.equal(response.statusCode, 500);
    assert.match(response.json().message, /response\/value/);
  } finally {
    await fastify.close();
  }
});
