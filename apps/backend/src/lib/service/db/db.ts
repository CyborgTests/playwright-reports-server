import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

const initiatedDb = Symbol.for('playwright.reports.db');
const instance = globalThis as typeof globalThis & {
  [initiatedDb]?: Database.Database;
};

/** Absolute path of the metadata.db file (same resolution as createDatabase). */
export function getDatabasePath(): string {
  const dbDir = process.env.DATA_FOLDER ?? path.join(process.cwd(), 'data');
  return path.join(dbDir, 'metadata.db');
}

export function createDatabase(): Database.Database {
  if (instance[initiatedDb]) {
    return instance[initiatedDb];
  }

  const dbDir = path.dirname(getDatabasePath());

  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const dbPath = getDatabasePath();

  console.log(`[db] creating database at ${dbPath}`);

  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, {
      // Set verbose to console.log to trace every SQL statement.
      verbose: undefined,
    });

    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('cache_size = -8000');
    db.pragma('mmap_size = 33554432');
    db.pragma('temp_store = MEMORY');
    db.pragma('foreign_keys = ON');
    db.pragma('auto_vacuum = INCREMENTAL');
  } catch (error) {
    // A volume that ran out of space fails right at the WAL pragma. Don't leak the
    // half-open connection: recovery frees space and opens a fresh one.
    try {
      db?.close();
    } catch {
      // the connection is already unusable
    }
    throw error;
  }

  instance[initiatedDb] = db;

  return db;
}

export function getDatabase(): Database.Database {
  if (!instance[initiatedDb]) {
    return createDatabase();
  }

  return instance[initiatedDb];
}

export function closeDatabase(): void {
  if (instance[initiatedDb]) {
    console.log('[db] closing database connection');
    const db = getDatabase();

    db.close();
    instance[initiatedDb] = undefined;
  }
}

export function getDatabaseStats(): {
  results: number;
  reports: number;
  sizeOnDisk: string;
  estimatedRAM: string;
} {
  const db = getDatabase();

  const resultsCount = db.prepare('SELECT COUNT(*) as count FROM results').get() as {
    count: number;
  };
  const reportsCount = db.prepare('SELECT COUNT(*) as count FROM reports').get() as {
    count: number;
  };

  const stats = {
    pageCount: db.pragma('page_count', { simple: true }) as number,
    pageSize: db.pragma('page_size', { simple: true }) as number,
    cacheSize: db.pragma('cache_size', { simple: true }) as number,
  };

  const dbSizeBytes = stats.pageCount * stats.pageSize;
  const cacheSizeBytes = Math.abs(stats.cacheSize) * (stats.cacheSize < 0 ? 1024 : stats.pageSize);

  return {
    results: resultsCount.count,
    reports: reportsCount.count,
    sizeOnDisk: `${(dbSizeBytes / 1024 / 1024).toFixed(2)} MB`,
    estimatedRAM: `~${(cacheSizeBytes / 1024 / 1024).toFixed(2)} MB`,
  };
}

export function optimizeDB(): void {
  const db = getDatabase();

  db.exec('ANALYZE;');
  db.exec('PRAGMA incremental_vacuum;');
}
