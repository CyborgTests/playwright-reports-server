# Uploading reports

Every way to get Playwright results into the server. Pick the one that matches your situation.

| You're doing this | Use this |
|-------------------|----------|
| Running Playwright tests in CI or locally | [Reporter plugin](#1-reporter-plugin-the-default) |
| Running tests sharded across multiple machines | [Sharded runs (auto-merge)](#2-sharded-runs-auto-merge) |
| Pushing an already-built `playwright-report/` folder | [HTML upload via CLI](#3-html-upload-via-cli) |
| Combining blobs that are already on the server | [Manual report generation](#4-manual-report-generation) |
| Pulling reports from a GitHub Actions workflow | [GitHub Sync](#5-github-sync) |

---

## 1. Reporter plugin (the default)

What you'll see in CI: a `[ReporterPlaywrightReportsServer] 🎭 HTML Report is available at: ...` line at the end of the run, with a link to your report.

```bash
npm i -D @cyborgtests/reporter
```

```ts
// playwright.config.ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: [
    // blob reporter is required; the zip is what gets uploaded
    ['blob', { outputFile: 'test-results/blob.zip' }],
    [
      '@cyborgtests/reporter',
      {
        url: 'https://reports.example.com',
        token: process.env.PWRS_TOKEN,    // skip if the server runs without API_TOKEN
        reportPath: 'test-results/blob.zip',
        // any string-valued field becomes filterable metadata in the UI
        resultDetails: {
          branch: process.env.CI_COMMIT_BRANCH,
          appVersion: process.env.APP_VERSION,
          environment: 'qa',
        },
        triggerReportGeneration: true,    // optional, false by default
      },
    ],
  ],
});
```

With `triggerReportGeneration: true`, every `resultDetails` field is copied onto the generated report as well, so `?tags=branch:main` filters reports and results alike, and the fields show up on the report detail page. The only exceptions are `triggerReportGeneration` itself and the `shardCurrent` / `shardTotal` pair, which describe a single blob rather than the merged report.

`environment` is the conventional field for the deployment target (`qa`, `staging`, `prod`, …). Pass it in `resultDetails` (or as `--meta environment=qa` on a CLI upload) and the reports list shows it in a dedicated **Env** column; filter with `?environment=qa` on Reports, Results, Analytics, and Failure Clusters. Use `?environment=unknown` for runs uploaded without a normalized environment. Legacy tag filtering via `?tags=environment:qa` still works. Reports uploaded without it show **Unknown** in the Env column.

Bumping defaults when CI is slow or blobs are large: `requestTimeout` (60s) and `blobUploadTimeout` (10min). Setting `enabled: false` disables the reporter for local runs you don't want cluttering the dashboard.

Full reporter docs: [`packages/reporter/README.md`](https://github.com/CyborgTests/playwright-reports-server/blob/main/packages/reporter/README.md).

---

## 2. Sharded runs (auto-merge)

What you'll see: one merged report appears once all shards have uploaded. No post-step in your workflow.

In the reporter config on every shard:

```ts
resultDetails: {
  testRun: 'release-1.42-nightly',  // MUST be identical across shards
  project: 'web',
},
triggerReportGeneration: true,
```

The reporter fills in `shardCurrent` and `shardTotal` from Playwright's `--shard=N/M` flag.

**!NB**:
- **A missing shard means no report.** If a runner dies and shard 3 of 4 never arrives, the merge never happens. The orphan blobs sit there until [cleanup](./Cleanup) deletes them.
- **`testRun` must be unique per actual run.** Reuse it across CI runs and you get a report that looks correct but is silently merged from blobs you didn't intend. Use an identifier that changes on every attempt, including retries.

For non-sharded runs, leave `shardTotal` empty (or `1`). `triggerReportGeneration: true` generates the report from the single blob immediately.

### GitHub Actions reruns and browser matrices

[GitHub Actions](https://docs.github.com/en/actions/reference/workflows-and-actions/variables#default-environment-variables) preserves `GITHUB_RUN_ID` when you rerun a workflow and increments `GITHUB_RUN_ATTEMPT`. Include both so a blob left behind by an interrupted attempt cannot complete a report for a later attempt. If you want one report per browser runtime, include a stable value for that runtime. Set it to the same value on every shard in the group, such as `local-chrome` or `remote-chrome`, without the shard number. If the workflow runs separate sharded suites for the same runtime, include the suite name as well.

```ts
const browserRuntime = process.env.PWRS_BROWSER_RUNTIME; // workflow matrix value

const shardOptions = {
  resultDetails: {
    project: 'web',
    testRun: [
      process.env.GITHUB_REPOSITORY_ID,
      process.env.GITHUB_RUN_ID,
      process.env.GITHUB_RUN_ATTEMPT,
      browserRuntime,
    ].join('-'),
    browserRuntime,
  },
  triggerReportGeneration: true,
};
```

Spread `shardOptions` into your reporter options. For example, if both local Chrome and a [hosted Chrome desktop with a CDP endpoint](https://cloudbrowser.tv/virtual-browser#virtual-browser-automation) run two shards, each runtime produces its own two-shard report. Use the runtime label as report metadata and supply the CDP endpoint to Playwright separately as a CI secret.

To produce a fresh merged report after an interrupted attempt, rerun every shard in that group. Rerunning a single failed shard cannot fill in a blob for another shard from the earlier attempt.

---

## 3. HTML upload via CLI

What you have: a `playwright-report/` directory built from tests already or you actually have a step to merge blobs on CI.

```bash
npx --package=@cyborgtests/reporter playwright-reporter-cli upload ./playwright-report \
  --url https://reports.example.com \
  --token "$PWRS_TOKEN" \
  --project web \
  --title "Nightly Run 2026-05-29" \
  --tags ci,nightly \
  --meta branch=main \
  --meta environment=qa \
  --meta build=12345
```

The CLI zips the directory (it needs `index.html` at the root) and uploads. `--meta key=value` is repeatable; throw whatever you want at it.

---

## 4. Manual report generation

What you'll see: a brand-new merged report from blobs that are already on the server.

Open results page, select multiple blobs, click merge, specify the project and tags.
Useful when you've been uploading raw blobs without `triggerReportGeneration` and want to merge a specific subset by hand. Any extra string-valued fields in the body become metadata on the new report.

---

## 5. GitHub Sync

A scheduled fetcher that pulls Playwright report artifacts out of a GitHub Actions workflow and uploads them as native reports. Configured entirely from the UI (`/settings -> GitHub Sync`). See [the dedicated page](./GitHub-Sync) for the full setup, including artifact regex patterns and the templates that name your projects.

Use this when:

- Your workflow already produces a `playwright-report` artifact and you'd rather not edit the workflow file again.
- You want to backfill historical runs.
- Multiple repos produce reports and you don't want a separate setup for each.

---

## See also

- [LLM analysis](./LLM-Analysis): what auto-runs once a report uploads, assuming you bothered to configure a provider
- [Configuration](./Configuration): `API_TOKEN`, S3 chunk size
- [Cleanup](./Cleanup): configurable to remove obsolete artifacts
