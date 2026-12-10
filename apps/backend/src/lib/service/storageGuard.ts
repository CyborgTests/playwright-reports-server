import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  formatBytes,
  type RemovedTraces,
  resolveStorageGuard,
  STORAGE_TYPES,
  type StorageGuardConfig,
  type TraceCleanupResult,
  type TraceCleanupTrigger,
} from '@playwright-reports/shared';
import Database from 'better-sqlite3';
import { env } from '../../config/env.js';
import { type AttachmentDeleteResult, storage } from '../storage/index.js';
import { measureVolume, minFreeBytes, type VolumeSpace } from '../storage/volume.js';
import { withError } from '../withError.js';
import { invalidateAnalyticsCache } from './analytics.js';
import { getDatabasePath } from './db/db.js';
import { reportDb } from './db/index.js';
import {
  type CleanupCandidate,
  type CleanupCursor,
  cursorOf,
  selectTraceCleanupCandidates,
} from './db/reports.sqlite.js';
import { service } from './index.js';

const CANDIDATE_BATCH_SIZE = 50;
/** Room an accepted upload must leave for the database writes that follow it. */
const UPLOAD_HEADROOM_BYTES = 16 * 1024 * 1024;
const uploadHeadroom = (space: VolumeSpace): number =>
  Math.min(UPLOAD_HEADROOM_BYTES, Math.floor(space.totalBytes / 10));
/**
 * A failed database open is only blamed on a full volume when there is less free
 * space than this. SQLite needs 32 KB for its WAL index - anything above that
 * points at a different problem, which must keep its original error.
 */
const FULL_VOLUME_FREE_BYTES = 64 * 1024 * 1024;
/** Below this a volume can't carry uploads or database writes. */
const CRITICAL_FREE_BYTES = 1024 * 1024;

/** Where a cleanup reads candidates from and records what it removed. */
interface TraceSource {
  fetch: (limit: number, after: CleanupCursor | null) => CleanupCandidate[];
  mark: (rows: RemovedTraces[]) => void;
}

interface GuardState {
  guard: StorageGuardConfig;
  space: VolumeSpace;
}

export interface CapacityDecision {
  ok: boolean;
  /** Set when `ok` is false: why the write was refused. */
  error?: string;
}

export interface RecoveredTraces {
  result: TraceCleanupResult;
  /** Rows removed from a snapshot; the real database is only writable after it opens. */
  toMark: RemovedTraces[];
}

/** A write was refused because the data volume can't hold it. Answered with 507. */
export class InsufficientStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InsufficientStorageError';
  }
}

const shareOf = (bytes: number, space: VolumeSpace): string =>
  space.totalBytes > 0 ? `${((bytes / space.totalBytes) * 100).toFixed(1)}%` : formatBytes(bytes);

const emptyResult = (
  space: VolumeSpace,
  trigger: TraceCleanupTrigger,
  targetBytes: number
): TraceCleanupResult => ({
  trigger,
  freeBeforeBytes: space.freeBytes,
  freeAfterBytes: space.freeBytes,
  totalBytes: space.totalBytes,
  targetBytes,
  removed: [],
  freedBytes: 0,
  exhausted: false,
  failed: 0,
});

/**
 * Deletes a report's traces. `'missing'` when its files are gone (storage-reconcile
 * flags those rows), null when the traces can't be removed.
 */
async function removeTraces(
  candidate: CleanupCandidate
): Promise<AttachmentDeleteResult | 'missing' | null> {
  const { result: present } = await withError(
    storage.reportExists(candidate.reportID, candidate.storagePath)
  );
  if (!present) return 'missing';
  const { result: removal, error } = await withError(
    storage.deleteReportAttachments(candidate.reportID, candidate.storagePath, ['trace'])
  );
  if (error || !removal || removal.failed > 0) return null;
  return removal;
}

/** Records one cleaned report right away, so a run that dies midway leaves no deleted-but-unmarked traces behind. */
function mark(source: TraceSource, row: RemovedTraces): void {
  try {
    source.mark([row]);
  } catch (error) {
    console.error(
      `[storage-guard] could not record removed traces for ${row.reportID}: ${error instanceof Error ? error.message : error}`
    );
  }
}

/**
 * Removes traces from the oldest reports upwards until `targetBytes` are free.
 * One report at a time, re-measuring after each deletion, so nothing more goes
 * than the target needs.
 */
export async function freeUpTraces(
  source: TraceSource,
  space: VolumeSpace,
  targetBytes: number,
  trigger: TraceCleanupTrigger
): Promise<TraceCleanupResult> {
  const result = emptyResult(space, trigger, targetBytes);
  let empty = 0;
  let marked = 0;
  let cursor: CleanupCursor | null = null;

  cleanup: for (;;) {
    const batch = source.fetch(CANDIDATE_BATCH_SIZE, cursor);
    if (batch.length === 0) {
      result.exhausted = true;
      break;
    }
    cursor = cursorOf(batch);

    for (const candidate of batch) {
      const measured = await measureVolume();
      if (measured) result.freeAfterBytes = measured.freeBytes;
      // statfs can lag behind unlink, so stop on either the measurement or our own tally.
      if (
        (measured !== null && measured.freeBytes >= targetBytes) ||
        result.freeBeforeBytes + result.freedBytes >= targetBytes
      ) {
        break cleanup;
      }

      const removal = await removeTraces(candidate);
      if (removal === 'missing') continue;
      if (!removal) {
        result.failed += 1;
        continue;
      }
      const row = { reportID: candidate.reportID, freedBytes: removal.freed };
      if (removal.removed > 0) {
        result.removed.push(row);
        result.freedBytes += removal.freed;
      } else {
        empty += 1;
      }
      mark(source, row);
      marked += 1;
    }
    if (batch.length < CANDIDATE_BATCH_SIZE) {
      result.exhausted = true;
      break;
    }
  }

  const measured = await measureVolume();
  if (measured) result.freeAfterBytes = measured.freeBytes;
  // A short final batch may still have reached the target on its last report.
  const stillShort =
    result.freeAfterBytes < targetBytes && result.freeBeforeBytes + result.freedBytes < targetBytes;
  result.exhausted = result.exhausted && stillShort;

  const target = shareOf(targetBytes, space);
  if (result.removed.length > 0 || result.failed > 0) {
    console.log(
      `[storage-guard] ${trigger}: removed traces from ${result.removed.length} report(s), freed ${formatBytes(result.freedBytes)}` +
        (empty ? `, ${empty} had none` : '') +
        (result.failed ? `, ${result.failed} failed` : '') +
        `; free ${formatBytes(result.freeBeforeBytes)} -> ${formatBytes(result.freeAfterBytes)} of ${formatBytes(space.totalBytes)}` +
        (result.exhausted ? `, no traces left (target ${target})` : ` (target ${target})`)
    );
  } else {
    console.log(
      `[storage-guard] ${trigger}: ${result.exhausted ? 'no traces left to remove, ' : 'nothing to do, '}${shareOf(result.freeAfterBytes, space)} free (target ${target})`
    );
  }
  if (marked > 0) invalidateAnalyticsCache();

  return result;
}

export class StorageGuard {
  private queue: Promise<unknown> = Promise.resolve();

  /** Serializes runs: concurrent uploads wait their turn and re-measure instead of removing the same traces twice. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Null when the guard doesn't apply: object storage, or a volume that can't be measured. */
  private async state(): Promise<GuardState | null> {
    if (env.DATA_STORAGE !== STORAGE_TYPES.FILESYSTEM) return null;
    const space = await measureVolume();
    if (!space || space.totalBytes <= 0) return null;
    return { guard: resolveStorageGuard(await service.getConfig()), space };
  }

  private liveSource(exclude: string[]): TraceSource {
    return {
      fetch: (limit, after) => reportDb.getOldestTraceCandidates(limit, after, exclude),
      mark: (rows) => reportDb.markAttachmentDeleted('trace', rows),
    };
  }

  /**
   * Runs before `incomingBytes` land on the volume. Makes room for them plus the
   * configured reserve, and refuses the write when it still wouldn't fit.
   */
  public ensureCapacity(incomingBytes: number): Promise<CapacityDecision> {
    return this.exclusive(async () => {
      const state = await this.state();
      // An unknown size or volume is left to the post-write check.
      if (!state || !state.guard.enabled || !(incomingBytes > 0)) return { ok: true };
      const { guard, space } = state;
      const wanted = incomingBytes + minFreeBytes(space, guard.minFreePercent);
      if (space.freeBytes >= wanted) return { ok: true };

      // Unmeasured reports may hold traces nobody has counted yet, so the sums
      // below are only trusted once everything is measured.
      const cleanable = reportDb.getTraceBytes();
      const measured = cleanable.unmeasured === 0;
      const reachable = space.freeBytes + cleanable.bytes;
      // Don't strip every old trace only to refuse the upload anyway.
      if (measured && reachable < incomingBytes + uploadHeadroom(space)) {
        return { ok: false, error: insufficientStorage(incomingBytes, space.freeBytes) };
      }
      await freeUpTraces(
        this.liveSource([]),
        space,
        measured ? Math.min(wanted, reachable) : wanted,
        'pre-upload'
      );

      const freeBytes = (await measureVolume())?.freeBytes ?? 0;
      return freeBytes >= incomingBytes + uploadHeadroom(space)
        ? { ok: true }
        : { ok: false, error: insufficientStorage(incomingBytes, freeBytes) };
    });
  }

  /**
   * Brings the volume back to the configured reserve. Runs after a write landed,
   * on schedule, and once at boot: a volume that filled up while the server was
   * down is caught there, not by whichever write fails first.
   */
  public enforceReserve(
    trigger: 'boot' | 'post-write' | 'schedule',
    exclude: string[] = []
  ): Promise<void> {
    return this.exclusive(async () => {
      const state = await this.state();
      if (!state) return;
      // The emergency switch gets an instance past a full volume when it can't
      // reach its settings; it does not turn the guard on for good.
      const armed =
        state.guard.enabled || (trigger === 'boot' && env.STORAGE_GUARD_EMERGENCY_CLEANUP);
      if (armed) {
        await this.cleanTo(
          state,
          minFreeBytes(state.space, state.guard.minFreePercent),
          trigger,
          exclude
        );
      }
      if (trigger === 'boot') {
        this.warnWhenFull(armed, (await measureVolume())?.freeBytes);
      }
    });
  }

  /** A volume with no room left: say so before the first failed write says it less clearly. */
  private warnWhenFull(guardEnabled: boolean, freeBytes: number | undefined): void {
    if (freeBytes === undefined || freeBytes >= CRITICAL_FREE_BYTES) return;
    console.error(
      `[storage-guard] the data volume is full: ${formatBytes(freeBytes)} free. Uploads and database writes will fail until space is freed - ` +
        (guardEnabled
          ? 'no traces are left to remove, delete old reports or enlarge the volume.'
          : 'enable the storage guard (Settings > Cleanup) to remove old traces automatically, or remove files from the volume.')
    );
  }

  /**
   * On demand, whether or not the guard is enabled: removes traces until
   * `minFreePercent` (or the saved threshold) of the volume is free.
   */
  public cleanupNow(minFreePercent?: number): Promise<TraceCleanupResult> {
    return this.exclusive(async () => {
      if (env.DATA_STORAGE !== STORAGE_TYPES.FILESYSTEM) {
        throw new Error('Traces can only be cleaned up on local disk storage.');
      }
      const space = await measureVolume();
      if (!space || space.totalBytes <= 0) {
        throw new Error('Could not measure the free space of the data volume.');
      }
      const percent =
        minFreePercent ?? resolveStorageGuard(await service.getConfig()).minFreePercent;
      return this.cleanTo(
        { guard: { enabled: true, minFreePercent: percent }, space },
        minFreeBytes(space, percent),
        'manual',
        []
      );
    });
  }

  private async cleanTo(
    state: GuardState,
    targetBytes: number,
    trigger: TraceCleanupTrigger,
    exclude: string[]
  ): Promise<TraceCleanupResult> {
    if (state.space.freeBytes >= targetBytes) {
      console.log(
        `[storage-guard] ${trigger}: nothing to do, ${shareOf(state.space.freeBytes, state.space)} free (target ${shareOf(targetBytes, state.space)})`
      );
      return emptyResult(state.space, trigger, targetBytes);
    }
    return freeUpTraces(this.liveSource(exclude), state.space, targetBytes, trigger);
  }
}

export const storageGuard = new StorageGuard();

function insufficientStorage(incomingBytes: number, freeBytes: number): string {
  return `Insufficient storage: this upload needs ${formatBytes(incomingBytes)} but the data volume has only ${formatBytes(freeBytes)} free. Delete older reports or enlarge the volume.`;
}

async function openDatabaseSnapshot(): Promise<{
  db: Database.Database;
  dispose: () => Promise<void>;
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pwrs-db-snapshot-'));
  const dispose = async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    const source = getDatabasePath();
    // The WAL holds everything not checkpointed yet; the -shm is rebuilt from it, never copied.
    for (const file of [source, `${source}-wal`]) {
      await fs
        .copyFile(file, path.join(dir, path.basename(file)))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
    }
    const db = new Database(path.join(dir, path.basename(source)), {
      readonly: true,
      fileMustExist: true,
    });
    return { db, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

function readStoredConfig(db: Database.Database): { storageGuard?: StorageGuardConfig } {
  const row = db.prepare('SELECT config FROM site_config WHERE id = 1').get() as
    | { config: string }
    | undefined;
  if (!row) return {};
  try {
    return JSON.parse(row.config) ?? {};
  } catch {
    return {};
  }
}

/**
 * Gets an instance booting again after its data volume filled up. SQLite can't
 * open the database at all in that state, so the list of traces to remove is
 * read from a throwaway copy on scratch space.
 *
 * Rethrows `cause` untouched when the volume isn't what blocked the database.
 * Only acts when the storage guard is enabled, or forced through
 * `STORAGE_GUARD_EMERGENCY_CLEANUP`.
 */
export async function recoverFromFullDisk(cause: unknown): Promise<RecoveredTraces> {
  if (env.DATA_STORAGE !== STORAGE_TYPES.FILESYSTEM) throw cause;
  const space = await measureVolume();
  if (!space || space.freeBytes > FULL_VOLUME_FREE_BYTES) throw cause;

  const reason = cause instanceof Error ? cause.message : String(cause);
  const fail = (why: string): Error =>
    new Error(
      `The data volume is out of space and the database cannot be opened (${reason}). ${why}`
    );

  console.error(
    `[storage-guard] the data volume is full (${formatBytes(space.freeBytes)} free of ${formatBytes(space.totalBytes)}) - attempting recovery`
  );

  let snapshot: Awaited<ReturnType<typeof openDatabaseSnapshot>>;
  try {
    snapshot = await openDatabaseSnapshot();
  } catch (error) {
    throw fail(
      `No traces were removed: the database could not be read to find them (${error instanceof Error ? error.message : error}). Remove files from the data volume, or point TMPDIR at a writable folder on another disk, and restart.`
    );
  }

  try {
    const guard = resolveStorageGuard(readStoredConfig(snapshot.db));
    if (!guard.enabled && !env.STORAGE_GUARD_EMERGENCY_CLEANUP) {
      throw fail(
        'No traces were removed because the storage guard is disabled. Set STORAGE_GUARD_EMERGENCY_CLEANUP=true and restart to free space automatically, or remove files from the volume manually.'
      );
    }
    const toMark: RemovedTraces[] = [];
    const result = await freeUpTraces(
      {
        fetch: (limit, after) => selectTraceCleanupCandidates(snapshot.db, limit, after),
        mark: (rows) => {
          toMark.push(...rows);
        },
      },
      space,
      minFreeBytes(space, guard.minFreePercent),
      'boot'
    );
    const after = (await measureVolume())?.freeBytes ?? 0;
    if (after < CRITICAL_FREE_BYTES) {
      throw fail(
        `Removing traces freed only ${formatBytes(result.freedBytes)}. Remove files from the volume manually.`
      );
    }
    return { result, toMark };
  } finally {
    snapshot.db.close();
    await snapshot.dispose();
  }
}
