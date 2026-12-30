// HAR's WebdriverIO reporter, added by the wdio-e2e stage next to the repo's own
// reporters. Each worker writes its tests and failed hooks to
// $HAR_WDIO_REPORT_DIR/<cid>.json, and one line per test to the run log.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// @wdio/reporter comes with the repo's WebdriverIO: resolve it from there. require()
// resolves its CommonJS build, whose exports carry the class as default.
const fromCwd = createRequire(path.join(process.cwd(), 'noop.js'));
let base;
try { base = fromCwd.resolve('@wdio/reporter'); } catch {
  base = createRequire(fromCwd.resolve('@wdio/runner')).resolve('@wdio/reporter');
}
const mod = await import(pathToFileURL(base).href);
const WDIOReporter = mod.default?.default ?? mod.default;

const err = (e) => (e ? { message: String(e.message || e).slice(0, 2000), type: e.name || e.type, stack: String(e.stack || '').slice(0, 4000) } : undefined);

export default class HarReporter extends WDIOReporter {
  constructor(options) {
    super({ stdout: true, ...options });
    this.tests = [];
    this.hooks = [];
    this.suites = [];
  }
  name(title) { return [...this.suites.filter(Boolean), title].join(' › '); }
  onSuiteStart(suite) { this.suites.push(suite.title); }
  onSuiteEnd() { this.suites.pop(); }
  onTestEnd(test) {
    this.tests.push({ name: this.name(test.title), state: test.state, duration_ms: test._duration, retries: test.retries, error: err(test.error) });
    const first = test.error ? String(test.error.message || '').split('\n')[0].slice(0, 200) : '';
    this.write(`[har] ${test.state === 'passed' ? 'pass' : test.state === 'failed' ? 'FAIL' : test.state}: ${this.name(test.title)}${first ? ` (${first})` : ''}\n`);
  }
  onHookEnd(hook) {
    if (hook.error) this.hooks.push({ name: this.name(hook.title), error: err(hook.error) });
  }
  onRunnerEnd(runner) {
    const dir = process.env.HAR_WDIO_REPORT_DIR;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${runner.cid}.json`), JSON.stringify({
      cid: runner.cid, specs: runner.specs, failures: runner.failures,
      browser: runner.capabilities?.browserName, browser_version: runner.capabilities?.browserVersion,
      tests: this.tests, hooks: this.hooks,
    }, null, 2));
  }
}
