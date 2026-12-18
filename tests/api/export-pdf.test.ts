import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import type { ExportPdfParams } from '../src/controllers/report.controller';
import { test } from '../src/fixtures/base';

const expectValidPdf = (body: Buffer) => {
  expect(body.length).toBeGreaterThan(0);
  expect(body.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  expect(body.subarray(-1024).toString('latin1')).toContain('%%EOF');
};

test('/api/report/:id/export.pdf returns a PDF with default params', async ({
  api,
  generatedReport,
}) => {
  const { reportId } = generatedReport.body;

  const { response, body } = await api.report.exportPdf(reportId);

  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('application/pdf');
  expect(response.headers()['content-disposition']).toMatch(
    /^attachment; filename="Smoke-[\w.-]+-\d{8}\.pdf"$/
  );
  expectValidPdf(body);
});

const queryVariants: { name: string; params: ExportPdfParams }[] = [
  { name: 'scope=failures', params: { scope: 'failures' } },
  { name: 'scope=all', params: { scope: 'all' } },
  { name: 'screenshots=0', params: { screenshots: '0' } },
  { name: 'analysis=0', params: { analysis: '0' } },
  { name: 'onePerPage=0', params: { onePerPage: '0' } },
  {
    name: 'all options off',
    params: { scope: 'failures', screenshots: '0', analysis: '0', onePerPage: '0' },
  },
];

for (const { name, params } of queryVariants) {
  test(`/api/report/:id/export.pdf returns a PDF with ${name}`, async ({
    api,
    generatedReport,
  }) => {
    const { response, body } = await api.report.exportPdf(generatedReport.body.reportId, params);

    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toContain('application/pdf');
    expectValidPdf(body);
  });
}

test('/api/report/:id/export.pdf compares with a baseline report by id', async ({
  api,
  uploadedResult,
  generatedReport,
}) => {
  const { body: newReport } = await api.report.generate({
    project: 'Smoke',
    resultsIds: [uploadedResult.body.data?.resultID],
    title: 'PDF compare target',
  });

  const { response, body } = await api.report.exportPdf(newReport.reportId, {
    compare: generatedReport.body.reportId,
  });

  expect(response.status()).toBe(200);
  expectValidPdf(body);
});

test('/api/report/:id/export.pdf compares with the previous report by keyword', async ({
  api,
  generatedReport,
}) => {
  const { response, body } = await api.report.exportPdf(generatedReport.body.reportId, {
    compare: 'previous',
  });

  expect(response.status()).toBe(200);
  expectValidPdf(body);
});

test('/api/report/:id/export.pdf returns 404 for a non-existent report', async ({ request }) => {
  const response = await request.get(`/api/report/${randomUUID()}/export.pdf`);

  expect(response.status()).toBe(404);
  expect(response.headers()['content-type']).toContain('application/json');
  expect((await response.json()).error).toMatch(/not found/i);
});

const invalidQueries: Record<string, string>[] = [
  { scope: 'everything' },
  { screenshots: 'yes' },
  { analysis: '2' },
  { onePerPage: 'true' },
  { compare: '' },
];

for (const query of invalidQueries) {
  test(`/api/report/:id/export.pdf returns 400 for invalid query ${JSON.stringify(query)}`, async ({
    request,
    generatedReport,
  }) => {
    const response = await request.get(
      `/api/report/${generatedReport.body.reportId}/export.pdf`,
      { params: query }
    );

    expect(response.status()).toBe(400);
    expect((await response.json()).error).toBeTruthy();
  });
}
