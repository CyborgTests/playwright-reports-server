import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';

// The database path is derived from process.cwd() when the database is opened.
const originalCwd = process.cwd();
const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'results-db-test-')));
process.chdir(tmpRoot);

const { closeDatabase } = await import('./db.js');
const { getKysely } = await import('./kysely.js');
const { migrateToLatest } = await import('./migrations/index.js');

const RUNS = 300;
const SHARDS = 2;

// Each worker opens its own connection, like a separate server process. The
// barrier makes the shards of every run land at the same moment.
const WORKER = `
const { workerData, parentPort } = require('node:worker_threads');
const { tsxUrl, moduleUrl, barrier, shard, shards, runs } = workerData;
import(tsxUrl).then(({ tsImport }) => tsImport(moduleUrl, moduleUrl)).then(({ resultDb }) => {
  const arrived = new Int32Array(barrier);
  const completed = [];
  for (let run = 0; run < runs; run++) {
    Atomics.add(arrived, run, 1);
    while (Atomics.load(arrived, run) < shards) {}
    const testRun = 'run-' + run;
    const seen = resultDb.onShardCreated(
      { resultID: testRun + '-' + shard, project: 'P', testRun, createdAt: new Date().toISOString() },
      { testRun, project: 'P' }
    );
    if (seen.length === shards) completed.push(testRun);
  }
  parentPort.postMessage(completed);
});
`;

function uploadShards(shard: number, barrier: SharedArrayBuffer): Promise<string[]> {
  const moduleUrl = new URL('./results.sqlite.ts', import.meta.url).href;
  const tsxUrl = import.meta.resolve('tsx/esm/api');
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER, {
      eval: true,
      workerData: { tsxUrl, moduleUrl, barrier, shard, shards: SHARDS, runs: RUNS },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
  });
}

before(async () => {
  await migrateToLatest(getKysely());
});

after(async () => {
  closeDatabase();
  process.chdir(originalCwd);
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('onShardCreated', () => {
  it('reports a run as complete to exactly one of its simultaneous uploads', async () => {
    const barrier = new SharedArrayBuffer(RUNS * Int32Array.BYTES_PER_ELEMENT);
    const completed = await Promise.all(
      Array.from({ length: SHARDS }, (_, shard) => uploadShards(shard, barrier))
    );

    const expected = Array.from({ length: RUNS }, (_, run) => `run-${run}`);
    assert.deepEqual(completed.flat().sort(), expected.sort());
  });
});
