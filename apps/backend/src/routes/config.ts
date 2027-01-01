import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  type AccessMatrixOverrides,
  CAPABILITIES,
  CLEANUP_DAYS_KEYS,
  CLEANUP_SCHEDULE_KEYS,
  EDITABLE_ROLES,
  LLM_PROVIDER_TYPES,
  ROLES,
  type Role,
} from '@playwright-reports/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { env } from '../config/env.js';
import { audit } from '../lib/auth/audit.js';
import {
  ALLOWED_CONFIG_FIELDS,
  applyConfigFormData,
  type ConfigFormData,
} from '../lib/config/applyConfigForm.js';
import { defaultConfig } from '../lib/config.js';
import { llmAnalysisQueue } from '../lib/llm/queue/index.js';
import { normalizeReporterPaths, validateReporterPaths } from '../lib/pw-reporters.js';
import { cronService } from '../lib/service/cron.js';
import { getDatabaseStats, llmModelsDb } from '../lib/service/db/index.js';
import { service } from '../lib/service/index.js';
import { testManagementService } from '../lib/service/test-management/index.js';
import { DATA_FOLDER } from '../lib/storage/constants.js';
import { storage } from '../lib/storage/index.js';
import { skipStreamedBodyValidation } from '../lib/validation/index.js';
import { withError } from '../lib/withError.js';
import { type AuthRequest, authorize, isAuthenticated } from './auth.js';

interface MultipartFile {
  fieldname: string;
  filename?: string;
  file: Readable & { truncated?: boolean };
}

const BRANDING_SUBDIR = 'branding';
const BRANDING_DIR = path.join(DATA_FOLDER, BRANDING_SUBDIR);
const BRANDING_FILE_SIZE_LIMIT = 10 * 1024 * 1024; // 10 MB
const BRANDING_ALLOWED_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.webp',
  '.ico',
]);

function isCustomBrandingPath(p: string | undefined): boolean {
  if (!p) return false;
  return p.startsWith(`/${BRANDING_SUBDIR}/`);
}

const SAFE_BRANDING_PATH = /^\/branding\/[A-Za-z0-9._-]+$/;
const configFormFieldValueSchema = z.string();

function isAllowedLogoPath(p: string): boolean {
  return p === defaultConfig.logoPath || SAFE_BRANDING_PATH.test(p);
}
function isAllowedFaviconPath(p: string): boolean {
  return p === defaultConfig.faviconPath || SAFE_BRANDING_PATH.test(p);
}

async function deleteCustomBrandingFile(brandingPath: string | undefined) {
  if (!isCustomBrandingPath(brandingPath)) return;
  const safeRelative = path.normalize(brandingPath as string).replace(/^[/\\]+/, '');
  const absolute = path.resolve(DATA_FOLDER, safeRelative);
  if (!absolute.startsWith(path.resolve(DATA_FOLDER) + path.sep)) return;
  await withError(unlink(absolute));
}

async function persistBrandingFile(
  kind: 'logo' | 'favicon' | 'linkIcon',
  uploaded: MultipartFile
): Promise<{ relativePath: string } | { error: string }> {
  const original = uploaded.filename ?? '';
  const ext = path.extname(original).toLowerCase();
  if (!BRANDING_ALLOWED_EXTENSIONS.has(ext)) {
    return { error: `Unsupported ${kind} file type: ${ext || '(none)'}` };
  }

  await mkdir(BRANDING_DIR, { recursive: true });

  const safeName = `${kind}-${randomUUID()}${ext}`;
  const absolute = path.join(BRANDING_DIR, safeName);

  const { error } = await withError(pipeline(uploaded.file, createWriteStream(absolute)));

  if (error) {
    await withError(unlink(absolute));
    const message = error instanceof Error ? error.message : 'write failed';
    return { error: `failed to save ${kind}: ${message}` };
  }

  if (uploaded.file.truncated) {
    await withError(unlink(absolute));
    return {
      error: `${kind} file exceeds ${BRANDING_FILE_SIZE_LIMIT / (1024 * 1024)} MB limit`,
    };
  }

  return { relativePath: `/${BRANDING_SUBDIR}/${safeName}` };
}

function parseAccessMatrixField(
  raw: string
): { overrides: AccessMatrixOverrides } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'accessMatrix must be valid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'accessMatrix must be an object' };
  }
  const validCapabilities = new Set<string>(Object.values(CAPABILITIES));
  const editableRoles = new Set<string>(EDITABLE_ROLES);
  const overrides: Record<string, readonly Role[]> = {};
  for (const [capability, roles] of Object.entries(parsed as Record<string, unknown>)) {
    if (!validCapabilities.has(capability)) continue;
    if (!Array.isArray(roles)) return { error: `accessMatrix.${capability} must be an array` };
    overrides[capability] = roles.filter(
      (role): role is Role => typeof role === 'string' && editableRoles.has(role)
    );
  }
  return { overrides };
}

const configErrorResponse = {
  type: 'object',
  required: ['error'],
  properties: {
    error: { type: 'string' },
    success: { type: 'boolean', const: false },
    statusCode: { type: 'integer' },
    message: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['field', 'message', 'suggestedDays'],
        properties: {
          field: { type: 'string' },
          message: { type: 'string' },
          suggestedDays: { type: 'integer' },
        },
      },
    },
  },
} as const;
const publicConfigResponse = {
  type: 'object',
  required: ['title', 'logoPath', 'logoInvertOnDark', 'faviconPath', 'headerLinks', 'authRequired'],
  properties: {
    title: { type: 'string' },
    logoPath: { type: 'string' },
    logoInvertOnDark: { type: 'boolean' },
    faviconPath: { type: 'string' },
    headerLinks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'label', 'url'],
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          url: { type: 'string' },
          icon: { type: 'string' },
          showLabel: { type: 'boolean' },
        },
      },
    },
    authRequired: { type: 'boolean' },
    serverBaseUrl: { type: 'string' },
    reporterPaths: { type: 'array', items: { type: 'string' } },
    allowOpenRegistration: { type: 'boolean' },
    defaultUserRole: { type: 'string', enum: ['admin', 'member', 'readonly'] },
    accessMatrix: {
      type: 'object',
      additionalProperties: { type: 'array', items: { type: 'string' } },
    },
    cron: {
      type: 'object',
      properties: {
        ...Object.fromEntries(CLEANUP_DAYS_KEYS.map((key) => [key, { type: 'integer' }])),
        ...Object.fromEntries(CLEANUP_SCHEDULE_KEYS.map((key) => [key, { type: 'string' }])),
        cleanupConfirmations: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            required: ['confirmedAt', 'confirmedDays'],
            properties: {
              confirmedAt: { type: 'string' },
              confirmedDays: { type: 'integer' },
            },
          },
        },
      },
      additionalProperties: true,
    },
    testManagement: {
      type: 'object',
      properties: {
        quarantineThresholdPercentage: { type: 'number' },
        warningThresholdPercentage: { type: 'number' },
        autoQuarantineEnabled: { type: 'boolean' },
        flakinessMinRuns: { type: 'integer' },
        flakinessEvaluationWindowDays: { type: 'integer' },
      },
    },
    llm: {
      type: 'object',
      required: [
        'enabled',
        'configured',
        'useFallbackChain',
        'autoAnalyzeNewReports',
        'autoProjectSummaryOnReportComplete',
        'analyzeGreenWindows',
        'routing',
      ],
      properties: {
        enabled: { type: 'boolean' },
        configured: { type: 'boolean' },
        primaryModel: {
          anyOf: [
            {
              type: 'object',
              required: ['id', 'label', 'provider', 'model'],
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                provider: { type: 'string', enum: [...LLM_PROVIDER_TYPES] },
                model: { type: 'string' },
              },
            },
            { type: 'null' },
          ],
        },
        useFallbackChain: { type: 'boolean' },
        routing: { type: 'object', additionalProperties: true },
        autoAnalyzeNewReports: { type: 'boolean' },
        autoProjectSummaryOnReportComplete: { type: 'boolean' },
        analyzeGreenWindows: { type: 'boolean' },
        generalContext: { type: 'string' },
        customSystemPrompt: { type: 'string' },
        customTestAnalysisSystemPrompt: { type: 'string' },
        customTestAnalysisInstructions: { type: 'string' },
        customReportSummaryPrompt: { type: 'string' },
        customProjectSummarySystemPrompt: { type: 'string' },
        customProjectSummaryInstructions: { type: 'string' },
        customSynthesizerPrompt: { type: 'string' },
        customJudgePrompt: { type: 'string' },
        customCritiquePrompt: { type: 'string' },
        customRevisePrompt: { type: 'string' },
        customScorerPrompt: { type: 'string' },
        screenshotModel: { type: 'object', additionalProperties: true },
        customScreenshotParsePrompt: { type: 'string' },
        screenshotSources: { type: 'array', items: { type: 'string' } },
        maxScreenshots: { type: 'integer' },
      },
    },
    database: {
      type: 'object',
      required: ['sizeOnDisk', 'estimatedRAM', 'reports', 'results'],
      properties: {
        sizeOnDisk: { type: 'string' },
        estimatedRAM: { type: 'string' },
        reports: { type: 'integer' },
        results: { type: 'integer' },
      },
    },
    dataStorage: { type: 'string' },
    s3Endpoint: { type: 'string' },
    s3Bucket: { type: 'string' },
    azureAccountName: { type: 'string' },
    azureContainer: { type: 'string' },
    llmUsageResetAt: { type: 'string' },
  },
  additionalProperties: true,
} as const;

export async function registerConfigRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/config',
    {
      schema: {
        response: {
          200: publicConfigResponse,
          400: configErrorResponse,
          500: configErrorResponse,
        },
      },
    },
    async (request, reply) => {
      const { result: config, error } = await withError(service.getConfig());

      if (error) {
        return reply.status(400).send({ error: error.message });
      }

      if (!config) {
        return reply.status(500).send({ error: 'failed to get config' });
      }

      const isAuthed = isAuthenticated(request as AuthRequest);

      reply.header(
        'Cache-Control',
        isAuthed ? 'private, no-store' : 'private, max-age=10, must-revalidate'
      );

      const publicConfig = {
        title: config.title,
        logoPath: config.logoPath,
        logoInvertOnDark: config.logoInvertOnDark !== false,
        faviconPath: config.faviconPath,
        headerLinks: config.headerLinks,
        authRequired: !!env.API_TOKEN,
      };

      if (!isAuthed) {
        return publicConfig;
      }

      const envInfo = {
        authRequired: !!env.API_TOKEN,
        database: getDatabaseStats(),
        dataStorage: env.DATA_STORAGE,
        s3Endpoint: env.S3_ENDPOINT,
        s3Bucket: env.S3_BUCKET,
        azureAccountName: env.AZURE_ACCOUNT_NAME,
        azureContainer: env.AZURE_CONTAINER,
      };

      const primaryModel = llmModelsDb.getPrimary();
      const featureEnabled = config.llm?.featureEnabled !== false;
      const llmInfo = {
        enabled: featureEnabled,
        configured: featureEnabled && !!primaryModel,
        primaryModel: primaryModel
          ? {
              id: primaryModel.id,
              label: primaryModel.label,
              provider: primaryModel.provider,
              model: primaryModel.model,
            }
          : null,
        useFallbackChain: !!config.llm?.useFallbackChain,
        routing: config.llm?.routing ?? {},
        autoAnalyzeNewReports: !!config.llm?.autoAnalyzeNewReports,
        autoProjectSummaryOnReportComplete: !!config.llm?.autoProjectSummaryOnReportComplete,
        analyzeGreenWindows: !!config.llm?.analyzeGreenWindows,
        generalContext: config.llm?.generalContext,
        customSystemPrompt: config.llm?.customSystemPrompt,
        customTestAnalysisSystemPrompt: config.llm?.customTestAnalysisSystemPrompt,
        customTestAnalysisInstructions: config.llm?.customTestAnalysisInstructions,
        customReportSummaryPrompt: config.llm?.customReportSummaryPrompt,
        customProjectSummarySystemPrompt: config.llm?.customProjectSummarySystemPrompt,
        customProjectSummaryInstructions: config.llm?.customProjectSummaryInstructions,
        customSynthesizerPrompt: config.llm?.customSynthesizerPrompt,
        customJudgePrompt: config.llm?.customJudgePrompt,
        customCritiquePrompt: config.llm?.customCritiquePrompt,
        customRevisePrompt: config.llm?.customRevisePrompt,
        customScorerPrompt: config.llm?.customScorerPrompt,
        screenshotModel: config.llm?.screenshotModel,
        customScreenshotParsePrompt: config.llm?.customScreenshotParsePrompt,
        screenshotSources: config.llm?.screenshotSources,
        maxScreenshots: config.llm?.maxScreenshots,
      };

      const { notifications: _notifications, oauth: _oauth, ...safeConfig } = config;
      return { ...safeConfig, ...envInfo, llm: llmInfo };
    }
  );

  fastify.patch(
    '/api/config',
    {
      preHandler: authorize(CAPABILITIES.configServer),
      validatorCompiler: skipStreamedBodyValidation,
      schema: {
        consumes: ['multipart/form-data'],
        body: {
          type: 'object',
          properties: {
            logo: { type: 'string', format: 'binary' },
            favicon: { type: 'string', format: 'binary' },
            title: { type: 'string' },
            serverBaseUrl: { type: 'string' },
            logoPath: { type: 'string' },
            logoInvertOnDark: { type: 'string' },
            allowOpenRegistration: { type: 'string' },
            defaultUserRole: { type: 'string' },
            accessMatrix: { type: 'string' },
            faviconPath: { type: 'string' },
            reporterPaths: { type: 'string' },
            headerLinks: { type: 'string' },
            resultExpireDays: { type: 'string' },
            resultExpireCronSchedule: { type: 'string' },
            reportExpireDays: { type: 'string' },
            reportExpireCronSchedule: { type: 'string' },
            reportFilesExpireDays: { type: 'string' },
            traceExpireDays: { type: 'string' },
            videoExpireDays: { type: 'string' },
            screenshotExpireDays: { type: 'string' },
            llmFeatureEnabled: { type: 'string' },
            llmUseFallbackChain: { type: 'string' },
            llmRouting: { type: 'string' },
            llmAutoAnalyzeNewReports: { type: 'string' },
            llmAutoProjectSummaryOnReportComplete: { type: 'string' },
            llmAnalyzeGreenWindows: { type: 'string' },
            llmGeneralContext: { type: 'string' },
            llmCustomSystemPrompt: { type: 'string' },
            llmCustomTestAnalysisSystemPrompt: { type: 'string' },
            llmCustomProjectSummarySystemPrompt: { type: 'string' },
            llmCustomTestAnalysisInstructions: { type: 'string' },
            llmCustomReportSummaryPrompt: { type: 'string' },
            llmCustomProjectSummaryInstructions: { type: 'string' },
            llmCustomSynthesizerPrompt: { type: 'string' },
            llmCustomJudgePrompt: { type: 'string' },
            llmCustomCritiquePrompt: { type: 'string' },
            llmCustomRevisePrompt: { type: 'string' },
            llmCustomScorerPrompt: { type: 'string' },
            llmScreenshotModel: { type: 'string' },
            llmCustomScreenshotParsePrompt: { type: 'string' },
            llmScreenshotSources: { type: 'string' },
            llmMaxScreenshots: { type: 'string' },
            testManagementQuarantineThresholdPercentage: { type: 'string' },
            testManagementWarningThresholdPercentage: { type: 'string' },
            testManagementAutoQuarantineEnabled: { type: 'string' },
            testManagementFlakinessMinRuns: { type: 'string' },
            testManagementFlakinessEvaluationWindowDays: { type: 'string' },
          },
          patternProperties: { '^linkIcon:.+$': { type: 'string', format: 'binary' } },
          additionalProperties: true,
        },
        response: {
          200: {
            type: 'object',
            required: ['message'],
            properties: { message: { type: 'string', const: 'config saved' } },
          },
          400: configErrorResponse,
          403: configErrorResponse,
          409: configErrorResponse,
          500: configErrorResponse,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        // Bumped from 2 to allow logo + favicon + one icon per header link.
        // 32 is plenty - anyone with that many header links has bigger problems.
        const parts = request.parts({
          limits: { files: 32, fileSize: BRANDING_FILE_SIZE_LIMIT },
        });

        const currentConfig = await service.getConfig();

        if (!currentConfig) {
          return reply.status(500).send({ error: 'failed to get config' });
        }

        const config = structuredClone(currentConfig);

        const previousLogoPath = config.logoPath;
        const previousFaviconPath = config.faviconPath;
        const previousLinkIcons = new Set(
          (config.headerLinks ?? [])
            .map((l) => l.icon)
            .filter((icon): icon is string => !!icon && isCustomBrandingPath(icon))
        );

        const formData: ConfigFormData = {};
        let hasParts = false;
        let logoFileSaved: string | null = null;
        let faviconFileSaved: string | null = null;
        const linkIconsSaved = new Map<string, string>();

        for await (const part of parts) {
          hasParts = true;
          if (part.type === 'file') {
            const fieldname = part.fieldname;
            const isLinkIcon = fieldname.startsWith('linkIcon:');
            if (fieldname !== 'logo' && fieldname !== 'favicon' && !isLinkIcon) {
              part.file.resume();
              continue;
            }
            const kind: 'logo' | 'favicon' | 'linkIcon' = isLinkIcon
              ? 'linkIcon'
              : (fieldname as 'logo' | 'favicon');
            const result = await persistBrandingFile(kind, part as unknown as MultipartFile);
            if ('error' in result) {
              return reply.status(400).send({ error: result.error });
            }
            if (kind === 'logo') logoFileSaved = result.relativePath;
            else if (kind === 'favicon') faviconFileSaved = result.relativePath;
            else {
              const linkId = fieldname.slice('linkIcon:'.length);
              linkIconsSaved.set(linkId, result.relativePath);
            }
          } else if (part.type === 'field') {
            const fieldName = part.fieldname as keyof ConfigFormData;
            if (!ALLOWED_CONFIG_FIELDS.has(fieldName)) continue;
            const parsedValue = configFormFieldValueSchema.safeParse(part.value);
            if (!parsedValue.success) {
              return reply.status(400).send({ error: `invalid value for ${fieldName}` });
            }
            formData[fieldName] = parsedValue.data;
          }
        }

        if (!hasParts) {
          return reply.status(400).send({ error: 'No data received' });
        }

        if (logoFileSaved) {
          config.logoPath = logoFileSaved;
        } else if (formData.logoPath !== undefined) {
          // Blank string resets to the built-in default so users can revert a
          // custom logo without re-uploading the original asset.
          const next = formData.logoPath.trim();
          if (next === '') {
            config.logoPath = defaultConfig.logoPath;
          } else if (!isAllowedLogoPath(next)) {
            return reply.status(400).send({ error: 'invalid logoPath' });
          } else {
            config.logoPath = next;
          }
        }

        if (formData.logoInvertOnDark !== undefined) {
          config.logoInvertOnDark = formData.logoInvertOnDark === 'true';
        }

        if (formData.allowOpenRegistration !== undefined) {
          config.allowOpenRegistration = formData.allowOpenRegistration === 'true';
        }

        if (formData.defaultUserRole !== undefined) {
          const r = formData.defaultUserRole;
          if (r === ROLES.admin || r === ROLES.member || r === ROLES.readonly) {
            if (config.defaultUserRole !== r) {
              audit('default_role_change', { actor: request.auth?.userId ?? null, detail: r });
            }
            config.defaultUserRole = r;
          }
        }

        if (formData.accessMatrix !== undefined) {
          if (request.auth?.role !== ROLES.admin) {
            return reply.status(403).send({ error: 'Only an admin can change the access matrix' });
          }
          const result = parseAccessMatrixField(formData.accessMatrix);
          if ('error' in result) {
            return reply.status(400).send({ error: result.error });
          }
          config.accessMatrix = result.overrides;
          audit('access_matrix_change', { actor: request.auth?.userId ?? null });
        }

        if (faviconFileSaved) {
          config.faviconPath = faviconFileSaved;
        } else if (formData.faviconPath !== undefined) {
          const next = formData.faviconPath.trim();
          if (next === '') {
            config.faviconPath = defaultConfig.faviconPath;
          } else if (!isAllowedFaviconPath(next)) {
            return reply.status(400).send({ error: 'invalid faviconPath' });
          } else {
            config.faviconPath = next;
          }
        }

        if (formData.title !== undefined) {
          config.title = formData.title.trim() === '' ? defaultConfig.title : formData.title;
        }

        if (formData.serverBaseUrl !== undefined) {
          const next = formData.serverBaseUrl.trim().replace(/\/+$/, '');
          if (next === '') {
            config.serverBaseUrl = '';
          } else if (!/^https?:\/\//i.test(next)) {
            return reply
              .status(400)
              .send({ error: 'serverBaseUrl must start with http:// or https://' });
          } else {
            config.serverBaseUrl = next;
          }
        }

        if (formData.reporterPaths !== undefined) {
          let raw: unknown;
          try {
            raw = JSON.parse(formData.reporterPaths);
          } catch {
            raw = [formData.reporterPaths];
          }
          const cleaned = normalizeReporterPaths(raw);
          const { missing } = validateReporterPaths(cleaned);
          if (missing.length > 0) {
            const details = missing
              .map(({ input, resolved }) => `"${input}" (looked at ${resolved})`)
              .join(', ');
            return reply.status(400).send({
              error: `reporter file not found: ${details}. Use an absolute path, or a path relative to the server's working directory.`,
            });
          }
          config.reporterPaths = cleaned;
        }

        if (formData.headerLinks !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(formData.headerLinks);
          } catch (error) {
            return reply.status(400).send({
              error: `failed to parse header links: ${error instanceof Error ? error.message : 'Invalid JSON'}`,
            });
          }
          if (!Array.isArray(parsed)) {
            return reply.status(400).send({ error: 'headerLinks must be an array' });
          }
          const sanitized: typeof config.headerLinks = [];
          for (const raw of parsed) {
            if (!raw || typeof raw !== 'object') {
              return reply.status(400).send({ error: 'header link entry must be an object' });
            }
            const entry = raw as {
              id?: unknown;
              label?: unknown;
              url?: unknown;
              icon?: unknown;
              showLabel?: unknown;
            };
            if (typeof entry.id !== 'string' || !entry.id) {
              return reply.status(400).send({ error: 'header link entry missing id' });
            }
            if (typeof entry.label !== 'string') {
              return reply.status(400).send({ error: 'header link entry missing label' });
            }
            if (typeof entry.url !== 'string') {
              return reply.status(400).send({ error: 'header link entry missing url' });
            }
            const iconRaw = typeof entry.icon === 'string' ? entry.icon : '';
            // If a file was uploaded for this link, prefer its saved path.
            const uploadedIcon = linkIconsSaved.get(entry.id);
            let icon: string | undefined;
            if (uploadedIcon) {
              icon = uploadedIcon;
            } else if (iconRaw?.startsWith('/branding/')) {
              if (!SAFE_BRANDING_PATH.test(iconRaw)) {
                return reply.status(400).send({ error: 'invalid header link icon path' });
              }
              icon = iconRaw;
            } else if (iconRaw) {
              icon = iconRaw;
            }
            sanitized.push({
              id: entry.id,
              label: entry.label,
              url: entry.url,
              icon,
              showLabel: entry.showLabel === true ? true : undefined,
            });
          }
          config.headerLinks = sanitized;
        } else if (linkIconsSaved.size > 0) {
          config.headerLinks = (config.headerLinks ?? []).map((link) => {
            const uploaded = linkIconsSaved.get(link.id);
            return uploaded ? { ...link, icon: uploaded } : link;
          });
        }

        const applyError = applyConfigFormData(config, formData);
        if (applyError) {
          return reply.status(applyError.status).send({
            success: false,
            error: applyError.error,
            issues: applyError.issues,
          });
        }

        const cronFields: ReadonlyArray<keyof ConfigFormData> = [
          ...CLEANUP_DAYS_KEYS,
          ...CLEANUP_SCHEDULE_KEYS,
        ];
        const cronConfigChanged = cronFields.some((field) => formData[field] !== undefined);

        if (logoFileSaved && isCustomBrandingPath(logoFileSaved)) {
          const { error } = await withError(storage.uploadBrandingAsset(logoFileSaved));
          if (error) {
            await withError(deleteCustomBrandingFile(logoFileSaved));
            return reply.status(500).send({
              error: `failed to upload logo: ${error.message}`,
            });
          }
        }
        if (faviconFileSaved && isCustomBrandingPath(faviconFileSaved)) {
          const { error } = await withError(storage.uploadBrandingAsset(faviconFileSaved));
          if (error) {
            await withError(deleteCustomBrandingFile(faviconFileSaved));
            return reply.status(500).send({
              error: `failed to upload favicon: ${error.message}`,
            });
          }
        }
        for (const iconPath of linkIconsSaved.values()) {
          if (!isCustomBrandingPath(iconPath)) continue;
          const { error } = await withError(storage.uploadBrandingAsset(iconPath));
          if (error) {
            await withError(deleteCustomBrandingFile(iconPath));
            return reply.status(500).send({
              error: `failed to upload link icon: ${error.message}`,
            });
          }
        }

        delete config.oauth;
        const { error: saveConfigError } = await withError(service.updateConfig(config));

        if (saveConfigError) {
          return reply.status(500).send({
            error: `failed to save config: ${saveConfigError.message}`,
          });
        }

        llmAnalysisQueue.notifyConfigChanged();

        if (config.logoPath !== previousLogoPath) {
          await withError(deleteCustomBrandingFile(previousLogoPath));
          if (isCustomBrandingPath(previousLogoPath)) {
            await withError(storage.deleteBrandingAsset(previousLogoPath as string));
          }
        }
        if (config.faviconPath !== previousFaviconPath) {
          await withError(deleteCustomBrandingFile(previousFaviconPath));
          if (isCustomBrandingPath(previousFaviconPath)) {
            await withError(storage.deleteBrandingAsset(previousFaviconPath as string));
          }
        }

        const currentLinkIcons = new Set(
          (config.headerLinks ?? [])
            .map((l) => l.icon)
            .filter((icon): icon is string => !!icon && isCustomBrandingPath(icon))
        );
        for (const orphan of previousLinkIcons) {
          if (currentLinkIcons.has(orphan)) continue;
          await withError(deleteCustomBrandingFile(orphan));
          await withError(storage.deleteBrandingAsset(orphan));
        }

        const testManagementConfigChanged = !!(
          formData.testManagementQuarantineThresholdPercentage ||
          formData.testManagementWarningThresholdPercentage ||
          formData.testManagementAutoQuarantineEnabled !== undefined ||
          formData.testManagementFlakinessMinRuns ||
          formData.testManagementFlakinessEvaluationWindowDays
        );

        if (testManagementConfigChanged) {
          await testManagementService.recalculateAllFlakinessScores();
        }

        if (cronConfigChanged) {
          await cronService.restart();
        }

        return reply.send({ message: 'config saved' });
      } catch (error) {
        fastify.log.error({ error }, 'Config update error');
        return reply.status(400).send({
          error: `config update failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        });
      }
    }
  );

  fastify.get(
    '/api/info',
    {
      preHandler: authorize(CAPABILITIES.view),
      schema: {
        response: {
          200: {
            type: 'object',
            required: [
              'version',
              'dataFolderSizeinMB',
              'numOfResults',
              'resultsFolderSizeinMB',
              'numOfReports',
              'reportsFolderSizeinMB',
              'availableSizeinMB',
            ],
            properties: {
              version: { type: 'string' },
              dataFolderSizeinMB: { type: 'string' },
              numOfResults: { type: 'integer' },
              resultsFolderSizeinMB: { type: 'string' },
              numOfReports: { type: 'integer' },
              reportsFolderSizeinMB: { type: 'string' },
              availableSizeinMB: { type: 'string' },
            },
          },
          400: configErrorResponse,
        },
      },
    },
    async (_request, reply) => {
      const { result: info, error } = await withError(service.getServerInfo());

      if (error) {
        return reply.status(400).send({ error: error.message });
      }

      return info;
    }
  );
}
