const { test, expect } = require('@playwright/test');

test.describe('Frontend smoke', () => {
  test('landing page loads with brand hero', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('body')).toBeVisible();
    await expect(page.locator('h1')).toContainText(
      'Build AI coding workflows you can trust and verify.',
    );
    await expect(page.getByRole('link', { name: /Read the docs/i })).toBeVisible();
    await expect(page.getByRole('link', { name: /Star HAR on GitHub/ })).toHaveAttribute(
      'href',
      'https://github.com/os-factory/har',
    );
    await expect(page.getByRole('link', { name: /What's new in HAR 2\.0/i })).toHaveAttribute(
      'href',
      '/blog/har-2-0-0/',
    );
    await expect(page.getByRole('button', { name: 'Copy command' })).toHaveAttribute(
      'data-copy',
      'npm install -g @osfactory/har@latest',
    );
    await expect(page.locator('.site-foot')).toContainText('Maintained by Kerno');
    await expect(page.locator('meta[name="description"]')).toHaveAttribute(
      'content',
      /verification harness/i,
    );
    await expect(page.locator('meta[property="og:title"]')).toHaveAttribute(
      'content',
      /verification harness/i,
    );
  });

  test('plugin pages are off the site and redirect to the plugin docs', async ({ request }) => {
    for (const path of ['/plugins/', '/plugins/semgrep/']) {
      const response = await request.get(path, { maxRedirects: 0 });
      expect(response.status()).toBe(301);
      expect(response.headers().location).toBe('/docs/guides/plugins/');
    }
  });

  test('docs introduction is reachable', async ({ page }) => {
    await page.goto('/docs/getting-started/introduction/');
    await expect(page.locator('body')).toBeVisible();
    await expect(page.locator('h1').first()).toBeVisible();
  });
});
