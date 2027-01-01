import { expect } from '@playwright/test';
import { test } from '../src/fixtures/base';

// A response that does not match its documented schema is answered with a 500.
test('endpoints built from report data match their response schemas', async ({
  request,
  generatedReport,
}) => {
  const { reportId } = generatedReport.body;
  const report = await (await request.get(`/api/report/${reportId}`)).json();
  const { testId, fileId } = report.files[0].tests[0];
  const query = `testId=${testId}&fileId=${fileId}&reportId=${reportId}`;

  for (const url of [
    '/api/analytics',
    '/api/analytics/run-health',
    '/api/tests',
    `/api/test/${testId}`,
    `/api/test/${testId}/detail`,
    `/api/llm/test-history?${query}`,
    `/api/llm/feedback/related?${query}`,
    `/api/llm/feedback?${query}`,
  ]) {
    const response = await request.get(url);
    expect(response.status(), `${url}: ${await response.text()}`).toBe(200);
  }

  const runHealth = await (await request.get('/api/analytics/run-health')).json();
  expect(Date.parse(runHealth.data.metrics[0].timestamp)).not.toBeNaN();
});

test('invalid requests are answered with 400 and a readable error', async ({ request }) => {
  const response = await request.get('/api/test/some-test/analysis');
  expect(response.status()).toBe(400);
  expect(await response.json()).toMatchObject({
    success: false,
    error: "querystring must have required property 'project'",
  });
});
