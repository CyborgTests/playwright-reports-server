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

function pathParameters(url: string) {
  const names = [...url.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
  if (names.length === 0) return undefined;
  return {
    type: 'object',
    required: names,
    properties: Object.fromEntries(names.map((name) => [name, { type: 'string' }])),
  };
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
  const pathParams = pathParameters(documentedUrl);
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
    ...(pathParams && schema.params === undefined ? { params: pathParams } : {}),
    ...(!isPublicRoute && !schema.security ? { security: API_SECURITY } : {}),
  };

  if (schema.response === undefined) {
    documentedSchema.response = {
      200: { description: 'Successful response; the response body is endpoint-specific.' },
      default: { description: 'Error response.' },
    };
  }

  return { schema: documentedSchema, url: documentedUrl };
}
