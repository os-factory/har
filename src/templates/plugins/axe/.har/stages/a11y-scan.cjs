// axe-core scan for the a11y stage (a11y.sh starts it with the settings in its env).
// Loads each page in Playwright's browser, runs axe-core on it with
// @axe-core/playwright the way @axe-core/cli does (tags win over rules, then
// disabled rules, include and exclude selectors), writes axe's JSON per page and
// prints the stage result. With ERROR set it only prints that error as the result.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const env = process.env;
const IMPACTS = ['minor', 'moderate', 'serious', 'critical'];
const dir = env.ARTIFACT_DIR;
const modules = env.AXE_MODULES;
const LOG = dir ? path.join(dir, 'a11y.log') : '';
// @axe-core/cli splits its lists on commas and semicolons.
const list = (s) => (s || '').split(/[,;]/).map((x) => x.trim()).filter(Boolean);
const log = (m) => process.stderr.write(`==> [a11y agent-${env.AGENT_ID}] ${m}\n`);
const appendLog = (m) => { try { fs.appendFileSync(LOG, m.endsWith('\n') ? m : m + '\n'); } catch {} };
const firstLine = (e) => String((e && e.message) || e).split('\n').find((l) => l.trim()) || String(e);
const isLocal = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(u);
const threshold = env.IMPACT || 'minor';

const settings = {
  urls: (env.URLS || (env.SITEMAP ? '' : '/')).split(/[\s,]+/).filter(Boolean),
  sitemap: env.SITEMAP || undefined,
  sitemap_exclude: env.SITEMAP_EXCLUDE || undefined,
  tags: list(env.TAGS),
  rules: list(env.RULES),
  disable: list(env.DISABLE),
  include: list(env.INCLUDE),
  exclude: list(env.EXCLUDE),
  impact: threshold,
  load_delay_ms: Number(env.LOAD_DELAY) || 0,
  timeout_s: Number(env.TIMEOUT) || 90,
  browser: env.BROWSER || 'chromium',
  needs_review: env.NEEDS_REVIEW === '1',
  report_only: env.REPORT_ONLY === '1',
  modules: env.MODULES_SETTING || undefined,
};
const versions = { axe_core: env.AXE_VERSION };

function finish({ error, pages = [] }) {
  const notes = [];
  const byImpact = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  const byRule = {};
  const failing = [];
  let nodes = 0;
  const fails = (impact) => IMPACTS.indexOf(impact || 'minor') >= IMPACTS.indexOf(threshold);
  for (const p of pages) {
    for (const v of p.violations) {
      byImpact[v.impact || 'minor'] = (byImpact[v.impact || 'minor'] || 0) + 1;
      nodes += v.nodes.length;
      const r = byRule[v.id] || (byRule[v.id] = { impact: v.impact, help: v.help, pages: 0, nodes: 0, fails: fails(v.impact), needs_review: v.needs_review });
      r.pages += 1;
      r.nodes += v.nodes.length;
      if (fails(v.impact)) {
        failing.push({ page: p.url, rule: v.id, impact: v.impact, needs_review: v.needs_review, nodes: v.nodes.length, help: v.help,
          target: v.nodes[0] && v.nodes[0].target ? [].concat(...v.nodes[0].target).join(' ') : undefined });
      }
    }
    if (p.http_status >= 400) notes.push(`${p.url} answered HTTP ${p.http_status}, so axe scanned that error page. Check HARNESS_AXE_URLS`);
  }
  let status = 'pass';
  let outcome = 'passed';
  if (error) { status = 'fail'; outcome = 'error'; }
  else if (failing.length) {
    outcome = 'failed';
    status = 'fail';
    if (settings.report_only) {
      status = 'pass';
      notes.push(`axe found ${failing.length} violation(s) at or above ${threshold} impact, not failing the stage (HARNESS_AXE_REPORT_ONLY=1)`);
    }
  }
  const total = Object.values(byImpact).reduce((a, b) => a + b, 0);
  const out = {
    status,
    outcome,
    stageId: 'a11y',
    kind: 'test',
    agent_id: Number(env.AGENT_ID),
    total_ms: env.START_MS ? Date.now() - Number(env.START_MS) : 0,
    target: env.TARGET || undefined,
    versions,
    settings,
    pages_scanned: pages.length,
    pages: pages.map((p) => ({ url: p.url, http_status: p.http_status, violations: p.violations.length,
      failing: p.violations.filter((v) => fails(v.impact)).length, file: p.file })),
    violations: total,
    failing_count: failing.length,
    nodes,
    by_impact: byImpact,
    by_rule: byRule,
    failing: failing.slice(0, 50),
    note: notes.length ? notes.join('; ') : undefined,
    error,
    artifacts: [
      { path: '.har/artifacts/a11y', kind: 'directory' },
      { path: '.har/artifacts/a11y/a11y.log', kind: 'log' },
    ],
  };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exit(status === 'pass' ? 0 : 1);
}

const withTimeout = (promise, seconds, what) => {
  let timer;
  const t = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${seconds}s (HARNESS_AXE_TIMEOUT)`)), seconds * 1000); });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
};

async function pageUrls() {
  const urls = [];
  for (const u of settings.urls) {
    let url;
    try { url = new URL(u, env.TARGET).href; } catch { throw new Error(`HARNESS_AXE_URLS entry ${u} is not a path or URL`); }
    if (!isLocal(url)) throw new Error(`HARNESS_AXE_URLS entry ${u} is not on this machine. The a11y stage only scans the slot's app (http://localhost:<port>)`);
    urls.push(url);
  }
  if (settings.sitemap) {
    let exclude;
    if (settings.sitemap_exclude) {
      try { exclude = new RegExp(settings.sitemap_exclude); } catch (e) { throw new Error(`HARNESS_AXE_SITEMAP_EXCLUDE is not a valid regular expression: ${firstLine(e)}`); }
    }
    const sitemapUrl = new URL(settings.sitemap, env.TARGET).href;
    if (!isLocal(sitemapUrl)) throw new Error(`HARNESS_AXE_SITEMAP ${settings.sitemap} is not on this machine. Point it at the slot's app, for example /sitemap.xml`);
    let text;
    try {
      const res = await fetch(sitemapUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      text = await res.text();
    } catch (e) {
      throw new Error(`Could not read the sitemap ${sitemapUrl}: ${firstLine(e)}`);
    }
    // Like pa11y-ci's --sitemap-find/--sitemap-replace: each <loc> is moved onto the slot's app.
    const origin = new URL(env.TARGET).origin;
    for (const m of text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
      let loc;
      try { loc = new URL(m[1].replace(/&amp;/g, '&')); } catch { continue; }
      const url = origin + loc.pathname + loc.search;
      if (!exclude || !exclude.test(url)) urls.push(url);
    }
  }
  return [...new Set(urls)];
}

async function launch(chromium) {
  const opts = { headless: true };
  if (settings.browser === 'chrome') opts.channel = 'chrome';
  try {
    return await chromium.launch(opts);
  } catch (e) {
    const msg = String(e && e.message);
    if (settings.browser === 'chrome' && /distribution 'chrome' is not found|Chromium distribution/.test(msg)) {
      throw new Error(`Google Chrome is not installed, and HARNESS_AXE_BROWSER=chrome runs it. Install Chrome, or set HARNESS_AXE_BROWSER=chromium to use Playwright's Chromium (${firstLine(e)})`);
    }
    if (settings.browser !== 'chromium' || !/Executable doesn't exist/.test(msg)) {
      throw new Error(`The browser did not start: ${firstLine(e)}. See .har/artifacts/a11y/a11y.log`);
    }
    appendLog(msg);
  }
  // Playwright's Chromium for this playwright-core release is missing: download it once.
  log(`Downloading Playwright's Chromium headless shell for playwright-core ${versions.playwright} into ${env.PLAYWRIGHT_BROWSERS_PATH || "Playwright's cache"}`);
  const fd = fs.openSync(LOG, 'a');
  const r = spawnSync(process.execPath, [path.join(modules, 'playwright-core', 'cli.js'), 'install', 'chromium-headless-shell'],
    { stdio: ['ignore', fd, fd], env: process.env });
  fs.closeSync(fd);
  if (r.status !== 0) {
    throw new Error("Could not download Playwright's Chromium (playwright-core install chromium-headless-shell failed). Check the network, or set HARNESS_AXE_BROWSER=chrome to use the installed Google Chrome. See .har/artifacts/a11y/a11y.log");
  }
  try {
    return await chromium.launch(opts);
  } catch (e) {
    appendLog(String(e && e.message));
    throw new Error(`The browser did not start: ${firstLine(e)}. See .har/artifacts/a11y/a11y.log`);
  }
}

async function main() {
  if (env.ERROR) return finish({ error: env.ERROR });
  const pkgVersion = (name) => JSON.parse(fs.readFileSync(path.join(modules, name, 'package.json'), 'utf8')).version;
  versions.axe_playwright = pkgVersion('@axe-core/playwright');
  versions.playwright = pkgVersion('playwright-core');
  const axeFile = ['axe.min.js', 'axe.js'].map((f) => path.join(modules, 'axe-core', f)).find((f) => fs.existsSync(f));
  if (!axeFile) return finish({ error: `No axe.min.js in ${path.join(modules, 'axe-core')}` });
  const axeSource = fs.readFileSync(axeFile, 'utf8');
  const { chromium } = require(path.join(modules, 'playwright-core'));
  const { AxeBuilder } = require(path.join(modules, '@axe-core/playwright'));

  let urls;
  try { urls = await pageUrls(); } catch (e) { return finish({ error: e.message }); }
  if (!urls.length) return finish({ error: 'No pages to scan: HARNESS_AXE_URLS is empty and the sitemap listed none' });

  let browser;
  try { browser = await launch(chromium); } catch (e) { return finish({ error: e.message }); }
  versions.browser = `${settings.browser} ${browser.version()}`;
  const pages = [];
  let error;
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });
    for (const [i, url] of urls.entries()) {
      let response;
      try {
        response = await page.goto(url, { timeout: settings.timeout_s * 1000 });
      } catch (e) {
        appendLog(String(e && e.message));
        error = `Could not load ${url}: ${firstLine(e)}`;
        break;
      }
      if (settings.load_delay_ms) await page.waitForTimeout(settings.load_delay_ms);
      const axe = new AxeBuilder({ page, axeSource });
      for (const s of settings.include) axe.include(s);
      for (const s of settings.exclude) axe.exclude(s);
      if (settings.tags.length) axe.withTags(settings.tags);
      else if (settings.rules.length) axe.withRules(settings.rules);
      if (settings.disable.length) axe.disableRules(settings.disable);
      let results;
      try {
        results = await withTimeout(axe.analyze(), settings.timeout_s, `axe on ${url}`);
      } catch (e) {
        appendLog(String(e && e.message));
        error = `axe could not analyze ${url}: ${firstLine(e)}`;
        break;
      }
      // pa11y's axe runner reports axe's needs-review (incomplete) results as issues too.
      const found = settings.needs_review
        ? results.violations.concat(results.incomplete.map((v) => ({ ...v, needs_review: true })))
        : results.violations;
      const slug = new URL(url).pathname.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'root';
      const file = `pages/${String(i + 1).padStart(2, '0')}-${slug}.json`;
      fs.writeFileSync(path.join(dir, file), JSON.stringify(results, null, 2));
      const status = response ? response.status() : 0;
      const counts = IMPACTS.slice().reverse().map((k) => [k, found.filter((v) => v.impact === k).length]).filter(([, n]) => n);
      log(`${url}: ${found.length} ${settings.needs_review ? 'violation(s) and needs-review result(s)' : 'violation(s)'}${counts.length ? ' (' + counts.map(([k, n]) => `${n} ${k}`).join(', ') + ')' : ''}`);
      appendLog(`${url} HTTP ${status}: ${found.map((v) => `${v.id} (${v.impact}${v.needs_review ? ', needs review' : ''}, ${v.nodes.length})`).join(', ') || 'no violations'}`);
      pages.push({ url, http_status: status, violations: found, file: `.har/artifacts/a11y/${file}` });
    }
  } finally {
    await browser.close().catch(() => {});
  }
  finish({ error, pages });
}

main().catch((e) => {
  appendLog(String((e && e.stack) || e));
  finish({ error: `The axe scan stopped: ${firstLine(e)}. See .har/artifacts/a11y/a11y.log` });
});
