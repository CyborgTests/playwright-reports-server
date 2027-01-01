import type { FastifySchema } from 'fastify';

const API_TAGS: Record<string, string> = {
  admin: 'Administration',
  analytics: 'Analytics',
  audit: 'Audit',
  auth: 'Authentication',
  cli: 'CLI',
  config: 'Configuration',
  events: 'Events',
  invites: 'Invites',
  keys: 'API Keys',
  llm: 'LLM',
  notifications: 'Notifications',
  quality: 'Quality',
  report: 'Reports',
  result: 'Results',
  serve: 'Report content',
  static: 'Static assets',
  test: 'Tests',
  'test-analysis': 'Tests',
  users: 'Users',
  info: 'Server',
  ping: 'Server',
  health: 'Server',
};

const PUBLIC_API_ROUTES = [
  /^\/api\/auth\/(?:signin|setup|register|change-password|reset|signout|session|providers)(?:\/|$)/,
  /^\/api\/auth\/oauth\/[^/]+\/(?:start|callback)$/,
  /^\/api\/info$/,
  /^\/api\/ping$/,
  /^\/api\/health$/,
  /^\/api\/static\//,
  /^\/api\/serve\//,
];

const API_SECURITY = [{ sessionCookie: [] }, { bearerAuth: [] }] as const;

function operationSummary(method: string, url: string): string {
  const action = url
    .replace(/^\/api\/?/, '')
    .split('/')
    .filter(Boolean)
    .map((segment) => segment.replace(/^:([^|]+)(?:\|.*)?$/, '$1').replace(/\*/g, 'file'))
    .map((segment) => segment.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()))
    .join(' ');
  const verb =
    {
      DELETE: 'Delete',
      GET: 'Get',
      PATCH: 'Update',
      POST: 'Submit',
      PUT: 'Update',
    }[method] ?? method;
  return `${verb} ${action}`.trim();
}

/**
 * Recursive schemas live in each route's `definitions`, which OpenAPI lacks: the
 * plugin points their refs at `components.schemas` but does not add them there.
 */
export function openApiComponents(definitions: Record<string, object>) {
  return JSON.parse(
    JSON.stringify(definitions).replaceAll('#/definitions/', '#/components/schemas/')
  );
}

/**
 * Routes declare exclusive bounds as numbers, which is what Ajv validates with.
 * OpenAPI 3.0 spells them as a boolean next to `minimum` / `maximum`.
 */
function toOpenApi30Bounds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toOpenApi30Bounds);
  if (!value || typeof value !== 'object') return value;
  const result = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, toOpenApi30Bounds(child)])
  );
  if (typeof result.exclusiveMinimum === 'number') {
    result.minimum = result.exclusiveMinimum;
    result.exclusiveMinimum = true;
  }
  if (typeof result.exclusiveMaximum === 'number') {
    result.maximum = result.exclusiveMaximum;
    result.exclusiveMaximum = true;
  }
  return result;
}

export function documentApiRoute({
  schema,
  url,
  route,
}: {
  schema?: FastifySchema;
  url: string;
  route?: { method?: string | string[]; url?: string };
}): { schema: FastifySchema; url: string } {
  if (!url.startsWith('/api/')) return { schema: schema ?? {}, url };

  const method = Array.isArray(route?.method) ? route.method[0] : (route?.method ?? 'GET');
  schema ??= {};
  const documentedUrl = url.replace(/:([^/]+)/g, '{$1}').replace(/\*/g, '{path}');
  const wildcardParams =
    url.includes('*') && schema.params && typeof schema.params === 'object'
      ? (schema.params as { properties?: Record<string, unknown>; required?: string[] })
      : undefined;
  const documentedParams = wildcardParams?.properties?.['*']
    ? {
        ...wildcardParams,
        required: wildcardParams.required?.map((name) => (name === '*' ? 'path' : name)),
        properties: Object.fromEntries(
          Object.entries(wildcardParams.properties).map(([name, value]) => [
            name === '*' ? 'path' : name,
            value,
          ])
        ),
      }
    : undefined;
  // Without `properties`, the plugin documents the schema's own keywords as parameters.
  const withProperties = (part: unknown) => ({ properties: {}, ...(part as object) });
  const isPublicRoute =
    (url === '/api/config' && method === 'GET') ||
    PUBLIC_API_ROUTES.some((pattern) => pattern.test(url));
  const documentedSchema: FastifySchema & {
    description?: string;
    operationId?: string;
    security?: readonly Record<string, readonly string[]>[];
    summary?: string;
    tags?: readonly string[];
  } = {
    ...schema,
    tags: schema.tags?.length ? schema.tags : [API_TAGS[url.split('/')[2]] ?? 'API'],
    summary: schema.summary ?? operationSummary(method, url),
    ...(schema.params ? { params: withProperties(documentedParams ?? schema.params) } : {}),
    ...(schema.querystring ? { querystring: withProperties(schema.querystring) } : {}),
    ...(!isPublicRoute && !schema.security ? { security: API_SECURITY } : {}),
  };

  return { schema: toOpenApi30Bounds(documentedSchema) as FastifySchema, url: documentedUrl };
}
