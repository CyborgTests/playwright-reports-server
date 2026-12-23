import { expect } from '@playwright/test';
import { test } from '../src/fixtures/base';

test('OpenAPI documentation page opens', async ({ page }) => {
  await page.goto('/documentation');

  await expect(page.getByRole('heading', { name: /Playwright Reports Server API/ })).toBeVisible();
  await expect(page.locator('#swagger-ui')).toBeVisible();
});
