import { Open } from 'unzipper';
import { stripAnsi } from '../ansi.js';
import { reportObjectKey } from '../storage/constants.js';
import { storage } from '../storage/index.js';
import { decodeReportZip } from './report-zip.js';

type ReportZip = Awaited<ReturnType<typeof Open.buffer>>;
type ReportZipEntry = ReportZip['files'][number];

/** A payload is dropped this long after its last use. */
const PAYLOAD_CACHE_TTL_MS = 60_000;
const PAYLOAD_CACHE_MAX_ENTRIES = 16;
/** Ceiling for the archives held in the cache, together. */
const PAYLOAD_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/**
 * Detail files kept parsed per report. They hold every step, error and code frame
 * of a test and outweigh the summary many times over, so they are parsed one at a time.
 */
const PARSED_FILES_PER_REPORT = 4;

export interface ReportJsonMetadata {
  gitCommit?: {
    hash?: string;
    shortHash?: string;
    branch?: string;
    subject?: string;
    body?: string;
    author?: { name?: string; email?: string };
    committer?: { name?: string; email?: string };
    time?: number;
  };
  gitDiff?: string;
  ci?: {
    commitHref?: string;
    commitHash?: string;
    buildHref?: string;
  };
  actualWorkers?: number;
  playwrightVersion?: string;
  [key: string]: unknown;
}

interface ReportJsonStats {
  expected?: number;
  unexpected?: number;
  flaky?: number;
  skipped?: number;
  duration?: number;
  startTime?: string | number;
}

interface ReportJsonFileRef {
  fileId: string;
  fileName?: string;
  tests?: Array<{ testId?: string }>;
  stats?: ReportJsonStats;
}

interface ReportJson {
  metadata?: ReportJsonMetadata;
  files?: ReportJsonFileRef[];
  projectNames?: string[];
  stats?: ReportJsonStats;
  startTime?: string | number;
  duration?: number;
}

export interface PerFileStep {
  title?: string;
  duration?: number;
  startTime?: string | number;
  location?: { file?: string; line?: number; column?: number };
  count?: number;
  skipped?: boolean;
  attachments?: Array<{ name?: string; path?: string; contentType?: string }>;
  steps?: PerFileStep[];
  /** Present on the step that errored. */
  error?: { message?: string };
  /** Short focused code frame at the failure point (~3 lines). */
  snippet?: string;
}

interface PerFileError {
  message?: string;
  stack?: string;
  /** ±100-line code frame around the failing line with `> NN |` marker and caret. ANSI-coloured in source. */
  codeframe?: string;
  location?: { file?: string; line?: number; column?: number };
}

interface PerFileResult {
  status?: string;
  duration?: number;
  retry?: number;
  startTime?: string | number;
  errors?: PerFileError[];
  steps?: PerFileStep[];
  attachments?: Array<{ name?: string; path?: string; contentType?: string }>;
  stdout?: Array<string | { text?: string }>;
  stderr?: Array<string | { text?: string }>;
}

interface PerFileTest {
  testId: string;
  title?: string;
  path?: string[];
  tags?: string[];
  annotations?: Array<{ type?: string; description?: string }>;
  location?: { file?: string; line?: number; column?: number };
  projectName?: string;
  results?: PerFileResult[];
}

interface PerFileJson {
  fileId: string;
  fileName?: string;
  tests?: PerFileTest[];
}

export interface ReportPayloadMetadata {
  gitCommit?: ReportJsonMetadata['gitCommit'];
  gitDiff?: string;
  ci?: ReportJsonMetadata['ci'];
}

/**
 * One report, read on demand. The archive stays compressed in a Buffer, outside the
 * JavaScript heap, and a detail file is inflated and parsed only when a test in it
 * is asked for. At most `PARSED_FILES_PER_REPORT` stay parsed.
 */
export class ReportPayload {
  /** Size of the compressed archive this payload keeps in memory. */
  readonly archiveBytes: number;
  private readonly parsedFiles = new Map<string, PerFileJson>();
  private readonly parsing = new Map<string, Promise<PerFileJson | undefined>>();
  /** Detail files not looked at yet; only reports whose summary does not locate their tests need it. */
  private unexamined: string[] = [];
  /** True once the file of every test in the report is known. */
  private located: boolean;
  private scanning: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly detailFiles: Map<string, ReportZipEntry>,
    private readonly fileOfTest: Map<string, string>,
    readonly metadata: ReportPayloadMetadata,
    archiveBytes: number
  ) {
    this.archiveBytes = archiveBytes;
    this.located = fileOfTest.size > 0 || detailFiles.size === 0;
    if (!this.located) this.unexamined = [...detailFiles.keys()];
  }

  /** The detail file holding `testId`, or undefined when the report does not have the test. */
  async fileOf(testId: string): Promise<PerFileJson | undefined> {
    const file = this.fileOfTest.get(testId);
    if (file !== undefined) return this.parseFile(file);
    if (this.located) return undefined;
    return this.scanFor(testId);
  }

  /** Reads the detail files in order until `testId` shows up, remembering where every test read along the way lives. */
  private scanFor(testId: string): Promise<PerFileJson | undefined> {
    const scan = this.scanning.then(async () => {
      const file = this.fileOfTest.get(testId);
      if (file !== undefined) return this.parseFile(file);
      while (this.unexamined.length > 0) {
        const next = this.unexamined[0];
        const parsed = await this.parseFile(next);
        this.unexamined.shift();
        if (parsed?.tests?.some((test) => test.testId === testId)) return parsed;
      }
      this.located = true;
      return undefined;
    });
    // One scan at a time, whatever the callers that follow it are looking for.
    this.scanning = scan.catch(() => undefined);
    return scan;
  }

  private parseFile(key: string): Promise<PerFileJson | undefined> {
    const cached = this.parsedFiles.get(key);
    if (cached) {
      // Re-inserted, so the first entry is always the one used longest ago.
      this.parsedFiles.delete(key);
      this.parsedFiles.set(key, cached);
      return Promise.resolve(cached);
    }
    const pending = this.parsing.get(key);
    if (pending) return pending;
    const entry = this.detailFiles.get(key);
    if (!entry) return Promise.resolve(undefined);

    const parsing = entry
      .buffer()
      .then((buffer): PerFileJson | undefined => {
        try {
          const parsed = JSON.parse(buffer.toString('utf-8')) as PerFileJson;
          return parsed && typeof parsed.fileId === 'string' ? parsed : undefined;
        } catch {
          // an unparseable detail file leaves its tests to the trace fallback
          return undefined;
        }
      })
      .then((parsed) => {
        if (!parsed) return undefined;
        this.parsedFiles.set(key, parsed);
        while (this.parsedFiles.size > PARSED_FILES_PER_REPORT) {
          const oldest = this.parsedFiles.keys().next().value;
          if (oldest === undefined) break;
          this.parsedFiles.delete(oldest);
        }
        for (const test of parsed.tests ?? []) {
          if (test.testId) this.fileOfTest.set(test.testId, key);
        }
        return parsed;
      })
      .catch(() => undefined)
      .finally(() => {
        this.parsing.delete(key);
      });
    this.parsing.set(key, parsing);
    return parsing;
  }
}

async function loadReportPayloadUncached(
  reportId: string,
  storagePath?: string | null
): Promise<ReportPayload | null> {
  // `storagePath` points legacy reports at their in-place `{project}/{id}` prefix; native
  // reports use the id directly. Reading via the storage adapter (not local fs) means this
  // also works for s3/azure reports whose local copy was cleaned up after generation.
  const html = await storage.readToString(reportObjectKey(reportId, storagePath, 'index.html'));
  if (!html) return null;

  const zipBuffer = decodeReportZip(html);
  if (!zipBuffer) return null;

  let directory: ReportZip;
  try {
    directory = await Open.buffer(zipBuffer);
  } catch {
    return null;
  }

  const reportFile = directory.files.find((f) => f.path === 'report.json');
  if (!reportFile) return null;

  let reportJson: ReportJson;
  try {
    reportJson = JSON.parse((await reportFile.buffer()).toString('utf-8')) as ReportJson;
  } catch {
    return null;
  }

  const detailFiles = new Map<string, ReportZipEntry>();
  for (const file of directory.files) {
    if (file.type !== 'File' || !/\.json$/.test(file.path) || file.path === 'report.json') continue;
    detailFiles.set(file.path.slice(0, -'.json'.length), file);
  }

  // The summary names the file every test belongs to and a detail file is stored under
  // that file id. Where that holds, a test's details are found without reading anything.
  const fileOfTest = new Map<string, string>();
  let located = true;
  for (const file of reportJson.files ?? []) {
    if (typeof file.fileId !== 'string' || !detailFiles.has(file.fileId)) {
      located = false;
      break;
    }
    for (const test of file.tests ?? []) {
      if (typeof test?.testId === 'string') fileOfTest.set(test.testId, file.fileId);
    }
  }
  if (!located) fileOfTest.clear();

  return new ReportPayload(
    detailFiles,
    fileOfTest,
    {
      gitCommit: reportJson.metadata?.gitCommit,
      gitDiff: reportJson.metadata?.gitDiff,
      ci: reportJson.metadata?.ci,
    },
    zipBuffer.length
  );
}

interface CacheEntry {
  promise: Promise<ReportPayload | null>;
  bytes: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

// Insertion order is use order: a hit re-inserts its entry, so the first key is the one used longest ago.
const cache = new Map<string, CacheEntry>();
let cachedBytes = 0;

function evict(reportId: string, entry?: CacheEntry): void {
  const current = cache.get(reportId);
  if (!current || (entry && current !== entry)) return;
  cache.delete(reportId);
  cachedBytes -= current.bytes;
  if (current.timer !== undefined) clearTimeout(current.timer);
}

function makeRoom(): void {
  while (cachedBytes > PAYLOAD_CACHE_MAX_BYTES && cache.size > 1) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    evict(oldest);
  }
}

/** Drops a report's payload once nothing needs it any more, typically after processing it. */
export function releaseReportPayload(reportId: string): void {
  evict(reportId);
}

/**
 * Returns `null` on any failure (missing index.html, malformed base64,
 * unparseable JSON) - callers fall back to DB rows / trace ZIPs.
 * The promise is cached so concurrent callers share a single parse. An entry is
 * dropped when it has gone unused for `PAYLOAD_CACHE_TTL_MS`, or sooner when the
 * cache runs out of room; a load that rejects or resolves to `null` is not kept.
 */
export function loadReportPayload(
  reportId: string,
  storagePath?: string | null
): Promise<ReportPayload | null> {
  const existing = cache.get(reportId);
  if (existing) {
    cache.delete(reportId);
    cache.set(reportId, existing);
    if (existing.timer !== undefined) clearTimeout(existing.timer);
    existing.timer = setTimeout(() => evict(reportId, existing), PAYLOAD_CACHE_TTL_MS);
    existing.timer.unref?.();
    return existing.promise;
  }

  const entry: CacheEntry = { promise: Promise.resolve(null), bytes: 0, timer: undefined };
  entry.promise = loadReportPayloadUncached(reportId, storagePath);
  entry.timer = setTimeout(() => evict(reportId, entry), PAYLOAD_CACHE_TTL_MS);
  entry.timer.unref?.();
  cache.set(reportId, entry);
  const oldest = cache.keys().next().value;
  if (cache.size > PAYLOAD_CACHE_MAX_ENTRIES && oldest !== undefined) evict(oldest);

  entry.promise.then(
    (payload) => {
      if (payload === null) {
        evict(reportId, entry);
        return;
      }
      entry.bytes = payload.archiveBytes;
      cachedBytes += entry.bytes;
      makeRoom();
    },
    () => evict(reportId, entry)
  );
  return entry.promise;
}

interface ReportTestSliceTest {
  title?: string;
  path?: string[];
  tags?: string[];
  annotations?: Array<{ type?: string; description?: string }>;
  location?: { file?: string; line?: number; column?: number };
  projectName?: string;
}

interface ReportTestSliceError {
  message?: string;
  stack?: string;
  codeframe?: string;
  location?: { file?: string; line?: number; column?: number };
}

export interface ReportTestSlice {
  test: ReportTestSliceTest;
  result: PerFileResult;
  /** Picked error: the one carrying `codeframe`; otherwise the one with the longest message. */
  richestError?: ReportTestSliceError;
  steps?: PerFileStep[];
  stdoutText?: string;
  stderrText?: string;
  attachments?: Array<{ name?: string; path?: string; contentType?: string }>;
  metadata: ReportPayloadMetadata;
}

function joinStdio(entries: PerFileResult['stdout']): string | undefined {
  if (!entries || entries.length === 0) return undefined;
  const parts: string[] = [];
  for (const entry of entries) {
    if (typeof entry === 'string') {
      parts.push(entry);
    } else if (entry && typeof entry.text === 'string') {
      parts.push(entry.text);
    }
  }
  if (parts.length === 0) return undefined;
  const joined = parts.join('');
  const stripped = stripAnsi(joined).trim();
  return stripped.length > 0 ? stripped : undefined;
}

function pickResult(results: PerFileResult[] | undefined): PerFileResult | undefined {
  if (!results || results.length === 0) return undefined;
  // Prefer the first non-passing result (first failed attempt), to match
  // signature reuse across runs. Fall back to the last result when all passed.
  const firstFailed = results.find(
    (r) => r.status && r.status !== 'passed' && r.status !== 'skipped'
  );
  return firstFailed ?? results[results.length - 1];
}

function pickRichestError(errors: PerFileError[] | undefined): ReportTestSliceError | undefined {
  if (!errors || errors.length === 0) return undefined;
  // The richer of two errors on a timeout (the locator failure with the
  // codeframe vs the test-level "Test timeout of Ns exceeded") isn't always
  // errors[0]. Prefer any with a codeframe; otherwise the longest message.
  const withCodeframe = errors.find(
    (e) => typeof e.codeframe === 'string' && e.codeframe.length > 0
  );
  if (withCodeframe) {
    return {
      message: withCodeframe.message ? stripAnsi(withCodeframe.message) : undefined,
      stack: withCodeframe.stack ? stripAnsi(withCodeframe.stack) : undefined,
      codeframe: stripAnsi(withCodeframe.codeframe ?? ''),
      location: withCodeframe.location,
    };
  }
  const longest = [...errors].sort(
    (a, b) => (b.message?.length ?? 0) - (a.message?.length ?? 0)
  )[0];
  return {
    message: longest.message ? stripAnsi(longest.message) : undefined,
    stack: longest.stack ? stripAnsi(longest.stack) : undefined,
    codeframe: undefined,
    location: longest.location,
  };
}

function stripSnippetsInTree(steps: PerFileStep[] | undefined): PerFileStep[] | undefined {
  if (!steps || steps.length === 0) return undefined;
  return steps.map((s) => ({
    ...s,
    snippet: typeof s.snippet === 'string' ? stripAnsi(s.snippet) : undefined,
    error: s.error?.message ? { message: stripAnsi(s.error.message) } : s.error,
    steps: stripSnippetsInTree(s.steps),
  }));
}

/**
 * Reads the detail file of one test and returns the slice for it. The picked
 * `result` is the first failed attempt (or the last result when none failed).
 * Returns `null` when the testId is absent.
 */
export async function extractFromReportPayload(
  payload: ReportPayload,
  testId: string
): Promise<ReportTestSlice | null> {
  const perFile = await payload.fileOf(testId);
  if (!perFile?.tests) return null;
  const test = perFile.tests.find((t) => t.testId === testId);
  if (!test) return null;

  const result = pickResult(test.results);
  if (!result) return null;

  const richestError = pickRichestError(result.errors);
  const steps = stripSnippetsInTree(result.steps);
  const stdoutText = joinStdio(result.stdout);
  const stderrText = joinStdio(result.stderr);

  return {
    test: {
      title: test.title,
      path: test.path,
      tags: test.tags,
      annotations: test.annotations,
      location: test.location,
      projectName: test.projectName,
    },
    result,
    richestError,
    steps,
    stdoutText,
    stderrText,
    attachments: result.attachments,
    metadata: payload.metadata,
  };
}
