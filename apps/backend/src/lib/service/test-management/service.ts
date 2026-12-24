import type {
  SourceLocation,
  TestAnnotation,
  TestCrossProjectOccurrence,
  TestDetail,
  TestDetailStats,
  TestDurationStats,
  TestFailureGroup,
  TestManagementConfig,
  TestReportRef,
} from '@playwright-reports/shared';
import { FLAKINESS_THRESHOLDS, ReportTestOutcomeEnum } from '@playwright-reports/shared';
import { llmService } from '../../llm/index.js';
import { extractFailureEvidence } from '../../parser/failure-extraction.js';
import { releaseReportPayload } from '../../parser/report-payload.js';
import type { ReportHistory } from '../../storage/types.js';
import { withError } from '../../withError.js';
import {
  dailyTotalsDb,
  llmTasksDb,
  type RunDeltaInput,
  regressionsDb,
  reportDb,
  type Test,
  type TestDetailStatsAggregate,
  type TestRunRow,
  type TestWithQuarantineInfoRow,
  testAnalyticsDb,
  testDb,
  testQueriesDb,
  toRegressionContext,
} from '../db/index.js';
import {
  normalizeAnnotations,
  normalizeStringArray,
  normalizeTags,
} from '../db/tests/definition.js';
import { parseJsonColumn } from '../db/utils.js';
import { service } from '../index.js';
import { computeErrorSignature } from './error-signature.js';
import { classifyFailure } from './failure-classifier.js';
import { computeFlakinessFromOutcomes } from './flakiness.js';

function exponentialMovingAverageDuration(runs: TestRunRow[]): number {
  if (runs.length === 0) return 0;
  const alpha = 0.4;
  let average = runs.at(-1)?.duration ?? 0;
  for (let i = runs.length - 2; i >= 0; i--) {
    average = alpha * (runs[i]?.duration || 0) + (1 - alpha) * average;
  }
  return Number(average.toFixed(2));
}

/** Skipped runs are not a pass/fail outcome, so they leave the denominator. */
function historyPassRate(runs: TestRunRow[]): number {
  let executed = 0;
  let passed = 0;
  for (const run of runs) {
    if (run.outcome === ReportTestOutcomeEnum.Skipped) continue;
    executed++;
    if (run.outcome === ReportTestOutcomeEnum.Expected) passed++;
  }
  return executed === 0 ? 0 : Number(((passed / executed) * 100).toFixed(2));
}

function toTestDetailStats(row: TestDetailStatsAggregate): TestDetailStats {
  const totalRuns = row.totalRuns ?? 0;
  const passed = row.passed ?? 0;
  const flaky = row.flaky ?? 0;
  const skipped = row.skipped ?? 0;
  const failed = Math.max(0, totalRuns - passed - flaky - skipped);
  const executed = passed + failed + flaky;
  const passRate = executed > 0 ? Math.round(((passed + flaky) / executed) * 10000) / 100 : 0;

  let duration: TestDurationStats | undefined;
  if (row.durCount > 0 && row.mean != null) {
    const variance = Math.max(0, row.variance ?? 0);
    duration = {
      mean: Math.round(row.mean),
      median: Math.round(row.median ?? row.mean),
      p95: Math.round(row.p95 ?? row.maxD ?? 0),
      stdDev: Math.round(Math.sqrt(variance)),
      min: row.minD ?? 0,
      max: row.maxD ?? 0,
    };
  }

  return {
    totalRuns,
    passed,
    failed,
    flaky,
    skipped,
    passRate,
    firstRunAt: row.firstRunAt ?? undefined,
    lastRunAt: row.lastRunAt ?? undefined,
    duration,
  };
}

function buildFailureGroups(runs: TestRunRow[]): TestFailureGroup[] {
  const groups = new Map<
    string,
    {
      signature: string;
      category?: string;
      sampleMessage: string;
      runs: TestRunRow[];
    }
  >();
  for (const run of runs) {
    const sig = run.errorSignature;
    const isFailure =
      run.outcome !== ReportTestOutcomeEnum.Expected &&
      run.outcome !== ReportTestOutcomeEnum.Skipped &&
      run.outcome !== 'passed' &&
      run.outcome !== 'skipped';
    if (!sig || !isFailure) continue;

    let bucket = groups.get(sig);
    if (!bucket) {
      let sampleMessage = '';
      if (run.failureDetails) {
        try {
          sampleMessage = String(JSON.parse(run.failureDetails)?.message ?? '');
        } catch {
          sampleMessage = '';
        }
      }
      bucket = {
        signature: sig,
        category: run.failureCategory,
        sampleMessage,
        runs: [],
      };
      groups.set(sig, bucket);
    }
    bucket.runs.push(run);
  }

  return Array.from(groups.values())
    .map((g) => {
      const sortedAsc = [...g.runs].sort(
        (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      );
      const sortedDesc = [...sortedAsc].reverse();
      return {
        signature: g.signature,
        category: g.category,
        count: g.runs.length,
        sampleMessage: g.sampleMessage,
        firstSeen: sortedAsc[0].createdAt,
        lastSeen: sortedDesc[0].createdAt,
        recentReports: sortedDesc.slice(0, 5).map((r) => ({
          reportId: r.reportId,
          title: r.reportTitle,
          displayNumber: r.reportDisplayNumber,
        })),
      };
    })
    .sort((a, b) => b.count - a.count);
}

function buildCrossProjectOccurrences(
  testId: string,
  excludeProject: string
): TestCrossProjectOccurrence[] {
  return testQueriesDb
    .getCrossProjectOccurrences(testId, excludeProject)
    .map((r) => ({
      project: r.project,
      fileId: r.fileId,
      totalRuns: r.totalRuns ?? 0,
      flakinessScore: r.flakinessScore ?? undefined,
      isQuarantined: Boolean(r.quarantined),
      lastRunAt: r.lastRunAt ?? undefined,
    }))
    .sort((a, b) => (b.flakinessScore ?? 0) - (a.flakinessScore ?? 0));
}

export class TestManagementService {
  private config: TestManagementConfig | null = null;

  private async getConfig(): Promise<TestManagementConfig> {
    if (this.config) {
      return this.config;
    }

    const cfg = await service.getConfig();
    const testManagementCfg = cfg.testManagement || {};

    this.config = {
      quarantineThresholdPercentage:
        testManagementCfg.quarantineThresholdPercentage ??
        FLAKINESS_THRESHOLDS.QUARANTINE_PERCENTAGE,
      warningThresholdPercentage:
        testManagementCfg.warningThresholdPercentage ?? FLAKINESS_THRESHOLDS.WARNING_PERCENTAGE,
      autoQuarantineEnabled: testManagementCfg.autoQuarantineEnabled ?? false,
      flakinessMinRuns: testManagementCfg.flakinessMinRuns ?? FLAKINESS_THRESHOLDS.MIN_RUNS,
      flakinessEvaluationWindowDays: testManagementCfg.flakinessEvaluationWindowDays ?? 30,
    };

    return this.config;
  }

  private invalidateConfigCache(): void {
    this.config = null;
  }

  async processReport(report: ReportHistory): Promise<void> {
    try {
      await this.processReportTests(report);
    } finally {
      // Failure details are read through a cache; nothing needs this report's entry any more.
      releaseReportPayload(report.reportID);
    }
  }

  private async processReportTests(report: ReportHistory): Promise<void> {
    console.log(
      `[testManagement] Processing report ${report.reportID} for project ${report.project}`
    );
    if (!report.files) {
      throw new Error(
        `report ${report.reportID} has no files - report.json is missing or malformed`
      );
    }

    const config = await this.getConfig();

    type PreparedFailure = {
      details: string;
      message: string;
      signature: string;
      classification: {
        category: import('@playwright-reports/shared').FailureCategory;
        source: 'heuristic' | 'consensus';
      };
    };
    const preparedByKey = new Map<string, PreparedFailure>();

    type ReportTest = NonNullable<NonNullable<ReportHistory['files']>[number]['tests']>[number];
    type ExtractJob = { key: string; test: ReportTest; filePath: string };
    const jobs: ExtractJob[] = [];
    for (const file of report.files) {
      if (!file.tests) continue;
      for (const test of file.tests) {
        const isFailedTest =
          test.outcome === 'unexpected' || test.outcome === 'failed' || test.outcome === 'flaky';
        if (!isFailedTest) continue;
        const testId = test.testId ?? '';
        const fileId = file.fileId ?? '';
        const filePath = file.fileName ?? 'unknown';
        jobs.push({ key: `${testId}::${fileId}`, test: test as ExtractJob['test'], filePath });
      }
    }

    const CONCURRENCY = 8;
    for (let i = 0; i < jobs.length; i += CONCURRENCY) {
      const chunk = jobs.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        chunk.map((job) =>
          this.extractFailureDetails(job.test, job.filePath, 1, report.reportID, report.storagePath)
        )
      );
      for (let j = 0; j < chunk.length; j++) {
        const details = results[j];
        if (!details) continue;
        const job = chunk[j];
        let message = '';
        try {
          message = String(JSON.parse(details).message ?? '');
        } catch {
          /* ignore */
        }
        const signature = computeErrorSignature(message, job.filePath);
        const classification = classifyFailure(message, signature);
        preparedByKey.set(job.key, {
          details,
          message,
          signature,
          classification,
        });
      }
    }

    const reportMetadata = (report as { metadata?: { gitCommit?: { hash?: string } } }).metadata;
    const currentReportCommit: string | null = reportMetadata?.gitCommit?.hash ?? null;

    const files = report.files;
    const dailyTotals: RunDeltaInput[] = [];
    const transaction = () => {
      for (const file of files) {
        if (!file.tests) continue;

        for (const test of file.tests) {
          const testId = test.testId ?? '';
          const fileId = file.fileId ?? '';
          const filePath = file.fileName ?? 'unknown';
          const runCreatedAt =
            test.createdAt ??
            (report.startTime ? new Date(report.startTime).toISOString() : report.createdAt);

          testDb.createTest(
            {
              testId,
              fileId,
              filePath,
              project: report.project,
              title: test.title || 'Unknown Test',
              projectName: test.projectName ?? null,
              suitePath: normalizeStringArray(test.path),
              tags: normalizeTags(test.tags),
            },
            runCreatedAt
          );

          const state = testDb.getTestState(testId, fileId, report.project);
          const stayQuarantined = state
            ? state.quarantined === 1 && !state.quarantineFixedAt
            : false;

          const prepared = preparedByKey.get(`${testId}::${fileId}`);
          const failureDetails = prepared?.details ?? null;
          const errorSignature = prepared?.signature ?? null;
          const classification = prepared?.classification ?? null;

          const hasTrace =
            (test.attachments ?? []).some((a) => a?.name === 'trace') ||
            (test.results ?? []).some((r) =>
              (r.attachments ?? []).some((a) => a?.name === 'trace')
            );

          const testRun = {
            runId: undefined,
            testId,
            fileId,
            project: report.project,
            reportId: report.reportID,
            outcome: test.outcome || 'unknown',
            duration: test.duration,
            createdAt: runCreatedAt,
            failureDetails: failureDetails ?? undefined,
            failureCategory: classification?.category,
            failureCategorySource: classification?.source,
            errorSignature: errorSignature ?? undefined,
            hasTrace,
            annotations: normalizeAnnotations(test.annotations),
          };

          testDb.createTestRun(testRun);
          dailyTotals.push({
            project: report.project,
            outcome: testRun.outcome,
            duration: testRun.duration ?? null,
            createdAt: testRun.createdAt,
            testId,
            fileId,
          });
          const flakinessScore = this.computeFlakiness(
            testId,
            fileId,
            report.project,
            state?.flakinessResetAt,
            config
          );
          testDb.refreshTestStatCols(testId, fileId, report.project);
          testDb.setFlakinessScore(testId, fileId, report.project, flakinessScore);

          const quarantineThreshold =
            config.quarantineThresholdPercentage ?? FLAKINESS_THRESHOLDS.QUARANTINE_PERCENTAGE;
          if (
            config.autoQuarantineEnabled &&
            !stayQuarantined &&
            flakinessScore >= quarantineThreshold
          ) {
            console.log(
              `[testManagement] Auto-quarantining testId=${testId} due to flakinessScore=${flakinessScore.toFixed(1)}%`
            );
            testDb.setQuarantineState(
              testId,
              fileId,
              report.project,
              true,
              `Auto-quarantined due to ${flakinessScore.toFixed(1)}% flakiness over threshold ${quarantineThreshold}%`
            );
          }
        }
      }
      regressionsDb.detectForReport(report.reportID, currentReportCommit);
      dailyTotalsDb.applyReportRuns(report.reportID, report.project, dailyTotals);
    };

    try {
      testDb.runTransaction(transaction);
    } catch (error) {
      console.error('[testManagement] Error processing report:', error);
      throw new Error(
        `Failed to process report: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }

    const { error: llmError } = await withError(
      (async () => {
        if (!llmService.isConfigured()) return;
        const cfg = await service.getConfig();
        if (cfg.llm?.featureEnabled !== false && cfg.llm?.autoAnalyzeNewReports) {
          this.queueLlmAnalysis(report.reportID, report.project);
        }
      })()
    );
    if (llmError) {
      console.error(
        `[testManagement] failed to queue LLM analysis for ${report.reportID}: ${llmError.message}`
      );
    }
  }

  private queueLlmAnalysis(reportId: string, project: string): void {
    try {
      const allRuns = testDb.getTestRunsByReport(reportId);
      const failedRuns = allRuns.filter((run) => run.failureDetails);

      if (failedRuns.length === 0) {
        console.log(
          `[testManagement] No failed tests in report ${reportId}, skipping LLM analysis`
        );
        return;
      }

      for (const run of failedRuns) {
        llmTasksDb.createTask('test_analysis', {
          reportId,
          testId: run.testId,
          fileId: run.fileId,
          project,
          priority: 0,
        });
      }

      llmTasksDb.createTask('report_summary', {
        reportId,
        project,
        priority: -1,
      });

      console.log(
        `[testManagement] Queued ${failedRuns.length} LLM analysis tasks for report ${reportId}`
      );
    } catch (error) {
      console.error('[testManagement] Failed to queue LLM analysis:', error);
    }
  }

  private async extractFailureDetails(
    test: {
      testId?: string;
      title: string;
      outcome?: string;
      results?: Array<{
        status?: string;
        message?: string;
        duration?: number;
        attachments?: Array<{ name: string; contentType: string; path: string }>;
      }>;
      location?: SourceLocation;
      attachments?: Array<{ name: string; path: string; contentType: string }>;
    },
    filePath: string,
    attempt: number,
    reportId: string,
    storagePath?: string | null
  ): Promise<string | null> {
    const result = test.results?.[attempt - 1];
    if (!result || result.status === 'passed') return null;

    const evidence = await extractFailureEvidence(reportId, test, result, storagePath);

    const attempts = (test.results ?? []).map((r, idx) => {
      const summary =
        r.status === 'passed'
          ? undefined
          : (r.message ?? '').replace(/\s+/g, ' ').trim().substring(0, 300) || undefined;
      return {
        attempt: idx + 1,
        status: r.status || test.outcome || 'unknown',
        message: summary,
        durationMs: typeof r.duration === 'number' ? r.duration : undefined,
      };
    });

    const details = {
      message: evidence.errorMessage,
      stackTrace: evidence.stackTrace,
      testTitle: test.title,
      filePath,
      location: test.location,
      attachments: result.attachments || test.attachments,
      attempt,
      status: result.status || test.outcome || 'failed',
      attempts: attempts.length > 0 ? attempts : undefined,
      evidence,
    };

    return JSON.stringify(details);
  }

  private computeFlakiness(
    testId: string,
    fileId: string,
    project: string,
    flakinessResetAt: string | null | undefined,
    config: TestManagementConfig
  ): number {
    const windowDays = config.flakinessEvaluationWindowDays ?? 30;
    const minRuns = config.flakinessMinRuns ?? FLAKINESS_THRESHOLDS.MIN_RUNS;

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - windowDays);
    let effectiveCutoff = cutoffDate.toISOString();

    if (flakinessResetAt) {
      if (flakinessResetAt < effectiveCutoff) {
        testDb.setFlakinessResetAt(testId, fileId, project, null);
      } else if (flakinessResetAt > effectiveCutoff) {
        effectiveCutoff = flakinessResetAt;
      }
    }

    const windowed = testDb
      .getNonSkippedRunOutcomesSince(testId, fileId, project, effectiveCutoff)
      .reverse();

    return computeFlakinessFromOutcomes(windowed, minRuns);
  }

  async resetFlakiness(testId: string, fileId: string, project: string): Promise<void> {
    const test = testDb.getTest(testId, fileId, project);
    if (!test) {
      throw new Error('Test not found');
    }

    const config = await this.getConfig();
    const now = new Date().toISOString();

    testDb.runTransaction(() => {
      testDb.setFlakinessResetAt(testId, fileId, project, now);

      const latestRun = testDb.getLatestTestRun(testId, fileId, project);
      if (latestRun) {
        const newScore = this.computeFlakiness(testId, fileId, project, now, config);
        testDb.setFlakinessScore(testId, fileId, project, newScore);
      }
    });
  }

  async clearFlakinessReset(testId: string, fileId: string, project: string): Promise<void> {
    const test = testDb.getTest(testId, fileId, project);
    if (!test) {
      throw new Error('Test not found');
    }

    const config = await this.getConfig();

    testDb.runTransaction(() => {
      testDb.setFlakinessResetAt(testId, fileId, project, null);

      const latestRun = testDb.getLatestTestRun(testId, fileId, project);
      if (latestRun) {
        const newScore = this.computeFlakiness(testId, fileId, project, null, config);
        testDb.setFlakinessScore(testId, fileId, project, newScore);
      }
    });
  }

  async updateQuarantineStatus(
    testId: string,
    fileId: string,
    project: string,
    isQuarantined: boolean,
    reason?: string
  ): Promise<void> {
    const latestRun = testDb.getLatestTestRun(testId, fileId, project);

    if (!latestRun) {
      throw new Error('No test run found for the specified test');
    }

    const updated = testDb.setQuarantineState(
      testId,
      fileId,
      project,
      isQuarantined,
      isQuarantined ? reason : undefined
    );

    if (!updated) {
      throw new Error('Failed to update test quarantine status');
    }

    if (isQuarantined && regressionsDb.hasOpenForTest(testId, fileId, project)) {
      regressionsDb.closeOpenForTest({
        testId,
        fileId,
        project,
        recoveredAtReportId: latestRun.reportId,
        recoveredAtCreatedAt: latestRun.createdAt,
        recoveredAtCommit: null,
      });
    }
  }

  async getTests(
    project?: string,
    options?: {
      status?: 'all' | 'quarantined' | 'not-quarantined';
      tiers?: Array<'stable' | 'flaky' | 'critical'>;
      sort?: 'default' | 'slowest' | 'stale' | 'regression-age';
      failureCategory?: string;
      limit?: number;
      offset?: number;
      from?: string;
      to?: string;
      search?: string;
      regressedOnly?: boolean;
      regressedSince?: string;
      resolvedSince?: string;
      slim?: boolean;
    }
  ): Promise<{
    data: TestWithQuarantineInfoRow[];
    total: number;
    reportRefs: TestReportRef[];
  }> {
    let tierOpt:
      | {
          warningThreshold: number;
          quarantineThreshold: number;
          tiers: Array<'stable' | 'flaky' | 'critical'>;
        }
      | undefined;
    if (options?.tiers && options.tiers.length > 0) {
      const cfg = await this.getConfig();
      tierOpt = {
        warningThreshold: cfg.warningThresholdPercentage ?? FLAKINESS_THRESHOLDS.WARNING_PERCENTAGE,
        quarantineThreshold:
          cfg.quarantineThresholdPercentage ?? FLAKINESS_THRESHOLDS.QUARANTINE_PERCENTAGE,
        tiers: options.tiers,
      };
    }

    const { rows, total } = testQueriesDb.getDerivedPage(project, {
      status: options?.status,
      sort: options?.sort,
      tier: tierOpt,
      failureCategory: options?.failureCategory,
      limit: options?.limit,
      offset: options?.offset,
      from: options?.from,
      to: options?.to,
      search: options?.search,
      regressedOnly: options?.regressedOnly,
      regressedSince: options?.regressedSince,
      resolvedSince: options?.resolvedSince,
    });

    if (rows.length === 0) return { data: [], total, reportRefs: [] };

    const skipHistory = options?.slim === true;
    const runsByKey = skipHistory
      ? undefined
      : testQueriesDb.getRunsForLanes(
          rows.map((r) => ({ testId: r.testId, fileId: r.fileId, project: r.project })),
          options?.from || options?.to ? { from: options?.from, to: options?.to } : undefined
        );

    const reportRefs: TestReportRef[] = [];
    const refIndexByReportId = new Map<string, number>();
    if (runsByKey) {
      const createdAtByReportId = new Map<string, string>();
      for (const runs of runsByKey.values()) {
        for (const run of runs) {
          if (!createdAtByReportId.has(run.reportId)) {
            createdAtByReportId.set(run.reportId, run.createdAt);
          }
        }
      }
      const labels = reportDb.getLabelsByIds([...createdAtByReportId.keys()]);
      for (const [reportId, createdAt] of createdAtByReportId) {
        const label = labels.get(reportId);
        refIndexByReportId.set(reportId, reportRefs.length);
        reportRefs.push({
          reportId,
          createdAt,
          displayNumber: label?.displayNumber ?? undefined,
          title: label?.title ?? undefined,
        });
      }
    }

    const data: TestWithQuarantineInfoRow[] = rows.map((row) => {
      const key = `${row.testId}::${row.fileId}::${row.project}`;
      const isQuarantined = Boolean(row.quarantined);
      const runs = runsByKey?.get(key);
      return {
        testId: row.testId,
        fileId: row.fileId,
        filePath: row.filePath,
        project: row.project,
        title: row.title,
        createdAt: row.createdAt,
        totalRuns: row.totalRuns,
        lastRunAt: row.lastRunAt ?? undefined,
        flakinessScore: row.flakinessScore ?? undefined,
        flakinessResetAt: row.flakinessResetAt ?? undefined,
        tags: parseJsonColumn<string[] | undefined>(row.tags, undefined),
        annotations: parseJsonColumn<TestAnnotation[] | undefined>(
          row.latestAnnotations,
          undefined
        ),
        isQuarantined,
        quarantinedAt: isQuarantined && row.latestNonSkippedAt ? row.latestNonSkippedAt : undefined,
        quarantineReason: isQuarantined && row.quarantineReason ? row.quarantineReason : undefined,
        ...(runs
          ? {
              history: runs.map((run) => ({
                report: refIndexByReportId.get(run.reportId) ?? 0,
                outcome: run.outcome,
              })),
              historyPassRate: historyPassRate(runs),
              emaDuration: exponentialMovingAverageDuration(runs),
            }
          : {}),
      };
    });

    return { data, total, reportRefs };
  }

  async getTestsSummary(
    project?: string,
    warningThreshold: number = FLAKINESS_THRESHOLDS.WARNING_PERCENTAGE,
    opts?: { from?: string; to?: string }
  ): Promise<{ total: number; flakyCount: number }> {
    if (opts?.from || opts?.to) {
      const from = opts.from ?? '0001-01-01T00:00:00Z';
      const to = opts.to ?? new Date(Date.now() + 60_000).toISOString();
      return testAnalyticsDb.getFlakySummaryInWindow(project, from, to, warningThreshold);
    }

    const { total, flakyTests } = testQueriesDb.getTestsSummary(project, warningThreshold);
    const flakyTestIds = new Set<string>(flakyTests.map((t) => t.testId));
    return { total, flakyCount: flakyTestIds.size };
  }

  async getTest(
    testId: string,
    fileId: string,
    project: string
  ): Promise<(Test & { runs: TestRunRow[] }) | null> {
    const test = testDb.getTest(testId, fileId, project);
    if (!test) return null;

    const runs = testDb.getTestRuns(testId, fileId, project);

    return {
      ...test,
      runs,
    };
  }

  async getTestDetail(testId: string, fileId: string, project: string): Promise<TestDetail | null> {
    let resolvedProject = project;
    if (!project || project === 'all') {
      const canonical = testDb.findTestByIds(testId, fileId);
      if (!canonical) return null;
      resolvedProject = canonical.project;
    }

    const test = testQueriesDb.getTestWithDerivedData(testId, fileId, resolvedProject);
    if (!test) return null;

    const runs = testDb.getTestRuns(testId, fileId, resolvedProject);
    const stats = toTestDetailStats(
      testQueriesDb.getTestDetailStatsAggregate(testId, fileId, resolvedProject)
    );
    const failureGroups = buildFailureGroups(runs);
    const crossProject = buildCrossProjectOccurrences(testId, resolvedProject);
    const openRegression = regressionsDb.getOpenForTest(testId, fileId, resolvedProject);

    return {
      testId: test.testId,
      fileId: test.fileId,
      filePath: test.filePath,
      project: test.project,
      title: test.title,
      createdAt: test.createdAt,
      isQuarantined: !!test.isQuarantined,
      quarantineReason: test.quarantineReason,
      quarantinedAt: test.quarantinedAt,
      flakinessScore: test.flakinessScore,
      flakinessResetAt: test.flakinessResetAt,
      stats,
      runs,
      failureGroups,
      crossProject,
      regression: openRegression ? toRegressionContext(openRegression) : undefined,
    };
  }

  async getTestRunsPage(
    testId: string,
    project: string,
    opts: { before?: string; limit?: number }
  ): Promise<TestRunRow[] | null> {
    const lane = testDb.findByTestId(testId, project && project !== 'all' ? project : undefined);
    if (!lane) return null;
    return testQueriesDb.getTestRunPointsPage(lane.testId, lane.fileId, lane.project, opts);
  }

  async deleteTest(testId: string, fileId: string, project: string): Promise<void> {
    testDb.deleteTest(testId, fileId, project);
    testDb.deleteTestRuns(testId, fileId, project);
  }

  async recalculateAllFlakinessScores(): Promise<number> {
    this.invalidateConfigCache();
    const config = await this.getConfig();
    const tests = testDb.getAllTests();
    let updated = 0;

    const transaction = () => {
      for (const test of tests) {
        const state = testDb.getTestState(test.testId, test.fileId, test.project);
        if (!state) continue;

        const newScore = this.computeFlakiness(
          test.testId,
          test.fileId,
          test.project,
          state.flakinessResetAt,
          config
        );

        if (state.flakinessScore !== newScore) {
          testDb.setFlakinessScore(test.testId, test.fileId, test.project, newScore);
          updated++;
        }
      }
    };

    testDb.runTransaction(transaction);
    console.log(`[testManagement] Recalculated flakiness scores: ${updated} test(s) updated`);
    return updated;
  }
}

export const testManagementService = new TestManagementService();
