import type { SiteWhiteLabelConfig } from '@playwright-reports/shared';
import {
  DEFAULT_CLEANUP_SCHEDULES,
  FLAKINESS_THRESHOLDS,
  STORAGE_GUARD_DEFAULT_MIN_FREE_PERCENT,
} from '@playwright-reports/shared';
import { defaultLinks } from '../config/site.js';

export const defaultCronConfig = {
  resultExpireDays: undefined as number | undefined,
  reportExpireDays: undefined as number | undefined,
  ...DEFAULT_CLEANUP_SCHEDULES,
};

export const defaultConfig: SiteWhiteLabelConfig = {
  title: '', // Empty since logo contains text
  headerLinks: defaultLinks,
  logoPath: '/logo.svg',
  logoInvertOnDark: true,
  faviconPath: '/favicon.ico',
  reporterPaths: [],
  allowOpenRegistration: false,
  defaultUserRole: 'readonly',
  cron: { ...defaultCronConfig },
  storageGuard: { enabled: false, minFreePercent: STORAGE_GUARD_DEFAULT_MIN_FREE_PERCENT },
  testManagement: {
    quarantineThresholdPercentage: FLAKINESS_THRESHOLDS.QUARANTINE_PERCENTAGE,
    warningThresholdPercentage: FLAKINESS_THRESHOLDS.WARNING_PERCENTAGE,
    autoQuarantineEnabled: false,
    flakinessMinRuns: 1,
    flakinessEvaluationWindowDays: 30,
  },
};

export const isConfigValid = (config: unknown): config is SiteWhiteLabelConfig => {
  return (
    !!config &&
    typeof config === 'object' &&
    'title' in config &&
    'headerLinks' in config &&
    'logoPath' in config &&
    'faviconPath' in config
  );
};

export const normalizeHeaderLinks = (raw: unknown): SiteWhiteLabelConfig['headerLinks'] => {
  if (Array.isArray(raw)) {
    return raw
      .filter(
        (
          entry
        ): entry is {
          id?: unknown;
          label?: unknown;
          url?: unknown;
          icon?: unknown;
          showLabel?: unknown;
        } => {
          return !!entry && typeof entry === 'object';
        }
      )
      .map((entry, index) => ({
        id: typeof entry.id === 'string' && entry.id ? entry.id : `link-${index}-${Date.now()}`,
        label: typeof entry.label === 'string' ? entry.label : '',
        url: typeof entry.url === 'string' ? entry.url : '',
        icon: typeof entry.icon === 'string' ? entry.icon : undefined,
        showLabel: entry.showLabel === true ? true : undefined,
      }));
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .filter(([, value]) => typeof value === 'string' && value)
      .map(([key, value], index) => ({
        id: `legacy-${key}-${index}`,
        label: key,
        url: value as string,
        icon: key,
      }));
  }
  return [];
};
