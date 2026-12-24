import fs from 'node:fs/promises';
import path from 'node:path';
import { STORAGE_TYPES } from '@playwright-reports/shared';
import { env } from '../../config/env.js';
import { initAuthBootstrap } from '../auth/bootstrap.js';
import { githubSyncCron } from '../githubSync/cronManager.js';
import { cleanupOrphanedTempDirs } from '../githubSync/syncService.js';
import { applyPrimaryModel } from '../llm/registry.js';
import { TMP_FOLDER } from '../storage/constants.js';
import { initStorage, storage } from '../storage/index.js';
import { withError } from '../withError.js';
import { configCache } from './cache/config.js';
import { cronService } from './cron.js';
import { dailyTotalsDb } from './db/dailyTotals.sqlite.js';
import { githubSyncDb, llmTasksDb, reportDb, resultDb, siteConfigDb } from './db/index.js';
import { getKysely } from './db/kysely.js';
import { migrateToLatest } from './db/migrations/index.js';
import { litestreamService } from './litestream.js';
import { notificationScheduler } from './notifications/scheduler.js';
import { type RecoveredTraces, recoverFromFullDisk, storageGuard } from './storageGuard.js';

const createdLifecycle = Symbol.for('playwright.reports.lifecycle');
const instance = globalThis as typeof globalThis & {
  [createdLifecycle]?: Lifecycle;
};

export class Lifecycle {
  private initialized = false;
  private initPromise?: Promise<void>;

  public static getInstance(): Lifecycle {
    instance[createdLifecycle] ??= new Lifecycle();

    return instance[createdLifecycle];
  }

  public async initialize(): Promise<void> {
    if (this.initialized) return;

    this.initPromise ??= this._performInitialization();

    return this.initPromise;
  }

  private async _performInitialization(): Promise<void> {
    console.log('[lifecycle] Starting application initialization');

    try {
      // resolve the storage backend first - this lazily loads only the selected
      // SDK and must complete before any storage consumer runs.
      await initStorage();

      await litestreamService.preflight();
      await litestreamService.restoreIfNeeded();

      // Build/upgrade the schema and run seed migrations.
      // Must happen after any Litestream restore (which swaps the DB file) and before the first query.
      let recovered: RecoveredTraces | null = null;
      try {
        await migrateToLatest(getKysely());
      } catch (error) {
        // SQLite can't open its database on a full volume. Free space and retry,
        // or fail with the original error when space isn't what blocked it.
        recovered = await recoverFromFullDisk(error);
        await migrateToLatest(getKysely());
      }

      // Auth bootstrap: open-mode warning, break-glass root row, seed key. Must
      // run after migrations and before serving requests.
      await initAuthBootstrap();

      await Promise.all([configCache.init(), reportDb.init(), resultDb.init()]);

      if (recovered) {
        // Recovery worked on a snapshot; the real rows are only writable now.
        try {
          reportDb.markAttachmentDeleted('trace', recovered.toMark);
        } catch (error) {
          console.error(
            `[lifecycle] could not record the traces removed during recovery: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
      console.log('[lifecycle] Databases initialized successfully');

      // A volume that filled up while the server was down is handled here, not
      // by whichever write happens to fail first.
      const { error: guardError } = await withError(storageGuard.enforceReserve('boot'));
      if (guardError) {
        console.error(`[lifecycle] storage guard failed at startup: ${guardError.message}`);
      }

      // Fill the daily summary table (daily_test_totals) from historical test_runs
      try {
        dailyTotalsDb.ensureBackfilled();
      } catch (dailyTotalsError) {
        console.error(`[lifecycle] filling daily totals failed: ${String(dailyTotalsError)}`);
      }

      await applyPrimaryModel();

      if (env.DATA_STORAGE === STORAGE_TYPES.S3 || env.DATA_STORAGE === STORAGE_TYPES.AZURE) {
        const cachePath = path.join(TMP_FOLDER, 'results');
        const { error: mkdirError } = await withError(fs.mkdir(cachePath, { recursive: true }));
        if (mkdirError) {
          console.warn(`[lifecycle] failed to create result cache dir: ${mkdirError.message}`);
        }
      }

      siteConfigDb.ensureSeeded();
      const cfg = siteConfigDb.get();
      const brandingCandidates: string[] = [];
      if (cfg.logoPath) brandingCandidates.push(cfg.logoPath);
      if (cfg.faviconPath) brandingCandidates.push(cfg.faviconPath);
      for (const link of cfg.headerLinks ?? []) {
        if (link.icon) brandingCandidates.push(link.icon);
      }
      for (const candidate of brandingCandidates) {
        if (!candidate.startsWith('/branding/')) continue;
        const { error } = await withError(storage.ensureBrandingAsset(candidate));
        if (error) {
          console.warn(
            `[lifecycle] failed to ensure branding asset ${candidate}: ${error.message}`
          );
        }
      }

      // Reap orphaned LLM tasks: any row stuck in `processing` is from a worker
      // (queue or SSE) that died before completing. Fail them so the queue page
      // doesn't show ghost-running tasks
      const reaped = llmTasksDb.failStaleProcessing();
      if (reaped > 0) {
        console.log(`[lifecycle] Failed ${reaped} stale processing LLM task(s) from prior run`);
      }

      await litestreamService.start();

      if (!cronService.initialized) {
        await cronService.init();
        console.log('[lifecycle] Cron service initialized successfully');
      }

      const reapedSyncRuns = githubSyncDb.failStaleRunning('process restarted');
      if (reapedSyncRuns > 0) {
        console.log(`[lifecycle] Failed ${reapedSyncRuns} stale GitHub sync run(s) from prior run`);
      }

      await cleanupOrphanedTempDirs();

      githubSyncCron.init();
      console.log('[lifecycle] GitHub sync cron initialized');

      try {
        notificationScheduler.reload(configCache.config?.notifications);
      } catch (err) {
        console.warn(
          `[lifecycle] notification scheduler reload failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }

      this.initialized = true;
      console.log('[lifecycle] Application initialization complete');
    } catch (error) {
      console.error('[lifecycle] Initialization failed:', error);
      throw error;
    }
  }

  public isInitialized(): boolean {
    return this.initialized;
  }

  public async cleanup(): Promise<void> {
    if (!this.initialized) return;

    console.log('[lifecycle] Starting application cleanup');

    try {
      if (cronService.initialized) {
        await cronService.stop();
        console.log('[lifecycle] Cron service stopped');
      }

      githubSyncCron.stop();

      try {
        notificationScheduler.stopAll();
      } catch (err) {
        console.warn(
          `[lifecycle] notification scheduler stop failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }

      await litestreamService.stop();

      console.log('[lifecycle] Application cleanup complete');
    } catch (error) {
      console.error('[lifecycle] Cleanup failed:', error);
    }
  }
}

export const lifecycle = Lifecycle.getInstance();
