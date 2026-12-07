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
    await expect(page.getByRole('link', { name: /What's new in 2\.0/i })).toHaveAttribute(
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
      /agent harness/i,
    );
    await expect(page.locator('meta[property="og:title"]')).toHaveAttribute(
      'content',
      /agent harness/i,
    );
  });

  test('plugin marketplace lists every plugin with a working detail page', async ({ page }) => {
    await page.goto('/plugins/');
    await expect(page.locator('h1')).toContainText('Verification stages your agents must pass');
    for (const name of ['Playwright', 'RocketSim', 'Kerno', 'Gitleaks', 'Trivy', 'Semgrep']) {
      await expect(page.locator('.plugin-card h2', { hasText: name })).toBeVisible();
    }
    await expect(page.locator('a.plugin-card-custom')).toHaveAttribute(
      'href',
      '/docs/guides/plugins/#your-own-checks',
    );
    await expect(page.locator('.install-cmd')).toContainText('har env add-plugin');
    await page.locator('a.plugin-card', { hasText: 'Gitleaks' }).click();
    await expect(page).toHaveURL(/\/plugins\/gitleaks\/$/);
    await expect(page.locator('h1')).toContainText('Gitleaks');
    await expect(page.locator('.install-command')).toContainText('har env add-plugin gitleaks');
  });

  test('docs introduction is reachable', async ({ page }) => {
    await page.goto('/docs/getting-started/introduction/');
    await expect(page.locator('body')).toBeVisible();
    await expect(page.locator('h1').first()).toBeVisible();
  });
});
