import type { ServerConfig } from '@playwright-reports/shared';
import {
  CLEANUP_KINDS,
  CLEANUP_RULES,
  CLEANUP_SCHEDULE_KEYS,
  STORAGE_GUARD_DEFAULT_MIN_FREE_PERCENT,
} from '@playwright-reports/shared';
import type { EditableSettingsSection } from './types';

export interface ServerSectionFiles {
  logoFile: File | null;
  faviconFile: File | null;
  pendingLinkIcons: Record<string, File>;
}

function serializeServer(
  fd: FormData,
  temp: ServerConfig,
  config: ServerConfig,
  files: ServerSectionFiles
): void {
  if ((temp.title ?? '') !== (config.title ?? '')) {
    fd.append('title', temp.title ?? '');
  }
  if ((temp.serverBaseUrl ?? '') !== (config.serverBaseUrl ?? '')) {
    fd.append('serverBaseUrl', temp.serverBaseUrl ?? '');
  }
  if (files.logoFile) {
    fd.append('logo', files.logoFile);
  } else if ((temp.logoPath ?? '') !== (config.logoPath ?? '')) {
    fd.append('logoPath', temp.logoPath ?? '');
  }
  if ((temp.logoInvertOnDark ?? true) !== (config.logoInvertOnDark ?? true)) {
    fd.append('logoInvertOnDark', (temp.logoInvertOnDark ?? true) ? 'true' : 'false');
  }
  if ((temp.allowOpenRegistration ?? false) !== (config.allowOpenRegistration ?? false)) {
    fd.append('allowOpenRegistration', (temp.allowOpenRegistration ?? false) ? 'true' : 'false');
  }
  if ((temp.defaultUserRole ?? 'readonly') !== (config.defaultUserRole ?? 'readonly')) {
    fd.append('defaultUserRole', temp.defaultUserRole ?? 'readonly');
  }
  if (files.faviconFile) {
    fd.append('favicon', files.faviconFile);
  } else if ((temp.faviconPath ?? '') !== (config.faviconPath ?? '')) {
    fd.append('faviconPath', temp.faviconPath ?? '');
  }

  const reporterPathsChanged =
    JSON.stringify(temp.reporterPaths ?? []) !== JSON.stringify(config.reporterPaths ?? []);
  if (reporterPathsChanged) {
    fd.append('reporterPaths', JSON.stringify(temp.reporterPaths ?? []));
  }

  const cleanHeaderLinks = (temp.headerLinks ?? []).map((link) => ({
    id: link.id,
    label: link.label ?? '',
    url: link.url ?? '',
    icon: link.icon,
    showLabel: link.showLabel === true ? true : undefined,
  }));
  const headerLinksChanged =
    JSON.stringify(cleanHeaderLinks) !== JSON.stringify(config.headerLinks ?? []) ||
    Object.keys(files.pendingLinkIcons).length > 0;
  if (headerLinksChanged) {
    fd.append('headerLinks', JSON.stringify(cleanHeaderLinks));
  }
  for (const [linkId, file] of Object.entries(files.pendingLinkIcons)) {
    fd.append(`linkIcon:${linkId}`, file);
  }
}

function serializeCron(fd: FormData, temp: ServerConfig): void {
  const cron = temp.cron ?? {};
  for (const kind of CLEANUP_KINDS) {
    const key = CLEANUP_RULES[kind].daysKey;
    fd.append(key, cron[key]?.toString() ?? '');
  }
  for (const key of CLEANUP_SCHEDULE_KEYS) {
    fd.append(key, cron[key] ?? '');
  }
  const guard = temp.storageGuard;
  fd.append('storageGuardEnabled', guard?.enabled === true ? 'true' : 'false');
  fd.append(
    'storageGuardMinFreePercent',
    String(guard?.minFreePercent ?? STORAGE_GUARD_DEFAULT_MIN_FREE_PERCENT)
  );
}

function serializeTestManagement(fd: FormData, temp: ServerConfig): void {
  const tm = temp.testManagement;
  if (!tm) return;
  if (tm.quarantineThresholdPercentage !== undefined) {
    fd.append(
      'testManagementQuarantineThresholdPercentage',
      tm.quarantineThresholdPercentage.toString()
    );
  }
  if (tm.warningThresholdPercentage !== undefined) {
    fd.append('testManagementWarningThresholdPercentage', tm.warningThresholdPercentage.toString());
  }
  if (tm.autoQuarantineEnabled !== undefined) {
    fd.append('testManagementAutoQuarantineEnabled', tm.autoQuarantineEnabled.toString());
  }
  if (tm.flakinessMinRuns !== undefined) {
    fd.append('testManagementFlakinessMinRuns', tm.flakinessMinRuns.toString());
  }
  if (tm.flakinessEvaluationWindowDays !== undefined) {
    fd.append(
      'testManagementFlakinessEvaluationWindowDays',
      tm.flakinessEvaluationWindowDays.toString()
    );
  }
}

function serializeAccess(fd: FormData, temp: ServerConfig, config: ServerConfig): void {
  if (JSON.stringify(temp.accessMatrix ?? {}) !== JSON.stringify(config.accessMatrix ?? {})) {
    fd.append('accessMatrix', JSON.stringify(temp.accessMatrix ?? {}));
  }
}

export function buildConfigFormData(
  section: Exclude<EditableSettingsSection, 'none'>,
  tempConfig: ServerConfig,
  config: ServerConfig,
  files: ServerSectionFiles
): FormData {
  const fd = new FormData();
  switch (section) {
    case 'server':
      serializeServer(fd, tempConfig, config, files);
      break;
    case 'cron':
      serializeCron(fd, tempConfig);
      break;
    case 'testManagement':
      serializeTestManagement(fd, tempConfig);
      break;
    case 'access':
      serializeAccess(fd, tempConfig, config);
      break;
  }
  return fd;
}
