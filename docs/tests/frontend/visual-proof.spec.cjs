const { test, expect } = require('@playwright/test');
const { capturePageScreenshot } = require('../playwright/capture.cjs');

/**
 * Visual proof screenshots for session handoff.
 *
 * Launch runs this with PW_SCREENSHOT_PHASE=before.
 * Full verify / browser-e2e runs it with PW_SCREENSHOT_PHASE=after.
 *
 * When you change a page's UI, update assertions here (or add a feature-specific
 * spec under tests/frontend/) so the after screenshot reflects the completed work.
 */
test.describe('Visual proof screenshots', () => {
  test.beforeEach(async ({ page }) => {
    // Avoid third-party / media stalls during capture.
    await page.route(
      /(?:posthog|googletagmanager|google-analytics|youtube|youtu\.be|web3forms|doubleclick)/i,
      (route) => route.abort(),
    );
  });

  test('landing page full-page shot', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1')).toContainText(
      'Build AI coding workflows you can trust and verify.',
    );
    await expect(page.getByRole('link', { name: /v2\.0\.0 is here/i })).toBeVisible();
    await page.locator('.hero').waitFor({ state: 'visible' });
    // Let reveal animations settle so shots are stable.
    await page.waitForTimeout(800);
    const file = await capturePageScreenshot(page, testInfo, 'landing');
    expect(file).toBeTruthy();
  });

  test('docs introduction full-page shot', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.goto('/docs/getting-started/introduction/', {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('body')).toBeVisible();
    await page.waitForTimeout(500);
    const file = await capturePageScreenshot(page, testInfo, 'docs-introduction');
    expect(file).toBeTruthy();
  });

  test('plugin marketplace full-page shot', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.goto('/plugins/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1')).toContainText('Verification stages your agents must pass');
    await page.locator('.marketplace-grid').waitFor({ state: 'visible' });
    await page.waitForTimeout(800);
    const file = await capturePageScreenshot(page, testInfo, 'plugin-marketplace');
    expect(file).toBeTruthy();
  });

  test('plugin detail page full-page shot', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.goto('/plugins/semgrep/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1')).toContainText('Semgrep');
    await page.locator('.plugin-detail').waitFor({ state: 'visible' });
    await page.waitForTimeout(800);
    const file = await capturePageScreenshot(page, testInfo, 'plugin-detail-semgrep');
    expect(file).toBeTruthy();
  });

  test('blog index full-page shot', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.goto('/blog/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1')).toContainText('Notes from the line.');
    await page.locator('.blog-index-list').waitFor({ state: 'visible' });
    await page.waitForTimeout(800);
    const file = await capturePageScreenshot(page, testInfo, 'blog-index');
    expect(file).toBeTruthy();
  });

  test('2.0.0 announcement full-page shot', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.goto('/blog/har-2-0-0/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1')).toContainText('HAR 2.0.0');
    await page.locator('.blog-prose').waitFor({ state: 'visible' });
    await page.waitForTimeout(800);
    const file = await capturePageScreenshot(page, testInfo, 'blog-har-2-0-0');
    expect(file).toBeTruthy();
  });

  test('1.0.0 announcement full-page shot', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.goto('/blog/har-1-0-0/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1')).toContainText('HAR 1.0.0');
    await expect(page.getByRole('button', { name: /Copy v1\.0\.0 migration prompt/i })).toBeVisible();
    await page.locator('.blog-prose').waitFor({ state: 'visible' });
    await page.waitForTimeout(800);
    const file = await capturePageScreenshot(page, testInfo, 'blog-har-1-0-0');
    expect(file).toBeTruthy();
  });

  test('factory-line article full-page shot', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.goto('/blog/the-factory-line/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1')).toContainText('The factory line');
    await expect(page.getByRole('button', { name: /Copy v1\.0\.0 migration prompt/i })).toHaveCount(0);
    await page.locator('.blog-prose').waitFor({ state: 'visible' });
    await page.waitForTimeout(800);
    const file = await capturePageScreenshot(page, testInfo, 'blog-the-factory-line');
    expect(file).toBeTruthy();
  });

  test('saas-har benchmark article full-page shot', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/blog/every-pull-request-left-a-proof/', {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('h1')).toContainText('Every pull request left a proof');
    await expect(page.locator('.pr-flow')).toBeVisible();
    await expect(page.locator('.pr-flow .lane-har .box')).toHaveCount(35);
    await expect(page.locator('.pr-flow .lane-raw .box.is-resolved')).toHaveCount(17);
    await expect(page.locator('.pr-flow .lane-har .box.is-resolved')).toHaveCount(19);
    await expect(page.locator('.pr-flow .lane-raw .box.is-open')).toHaveCount(10);
    // Counters tick up with the animation and must settle on the paper's numbers.
    await expect(page.locator('.pr-flow .lane-har [data-count="pipeline"]')).toHaveText('35', { timeout: 10_000 });
    await expect(page.locator('.pr-flow .lane-raw [data-count="none"]')).toHaveText('10', { timeout: 10_000 });
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
      'content',
      /\/assets\/blog\/every-pull-request-left-a-proof\.png$/,
    );
    await page.locator('.blog-prose').waitFor({ state: 'visible' });
    await page.waitForTimeout(400);
    const file = await capturePageScreenshot(page, testInfo, 'blog-every-pull-request-left-a-proof');
    expect(file).toBeTruthy();
  });

  test('verify-skill article full-page shot', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.goto('/blog/a-skill-is-not-a-gate/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1')).toContainText('A skill is not a gate');
    await expect(page.getByRole('button', { name: /Copy v1\.0\.0 migration prompt/i })).toHaveCount(0);
    await page.locator('.blog-prose').waitFor({ state: 'visible' });
    await page.waitForTimeout(800);
    const file = await capturePageScreenshot(page, testInfo, 'blog-a-skill-is-not-a-gate');
    expect(file).toBeTruthy();
  });
});
