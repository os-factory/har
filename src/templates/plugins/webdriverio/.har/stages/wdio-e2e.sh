#!/usr/bin/env bash
# WebdriverIO browser tests for an agent slot: runs the repo's own WebdriverIO
# suite with its wdio config (`wdio run`), headless, against the slot's running
# app, and fails when a test or a hook fails. Each failure is reported with its
# suite, test and error, read from the reporter the stage adds next to the repo's
# own (wdio-har-reporter.mjs).
#
# Outputs JSON to stdout, progress to stderr.
#
# Usage: ./.har/stages/wdio-e2e.sh <agent-id>
# Settings (.har/harness.env): HARNESS_WDIO_CONFIG, HARNESS_WDIO_URL, HARNESS_WDIO_ARGS
# See: ./.har/stages/WEBDRIVERIO.md
set -euo pipefail

HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"
REPORTER="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/wdio-har-reporter.mjs"

AGENT_ID="${1:-${AGENT_ID:?Usage: wdio-e2e.sh <agent-id>}}"

log() { echo "==> [wdio-e2e agent-$AGENT_ID] $*" >&2; }

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

FE_PORT="${FE_PORT:-$(( ${HARNESS_FE_BASE_PORT:-3000} + AGENT_ID * 10 ))}"
API_PORT="${API_PORT:-$(( ${HARNESS_API_BASE_PORT:-8000} + AGENT_ID * 10 ))}"
answers() { curl -s -o /dev/null -m 3 "$1"; }
# The slot's app: the frontend port, or the API port when only that one answers
# (a single-process app runs on API_PORT).
if [ -z "${BASE_URL:-}" ]; then
  BASE_URL="http://localhost:${FE_PORT}"
  answers "$BASE_URL" || ! answers "http://localhost:${API_PORT}" || BASE_URL="http://localhost:${API_PORT}"
fi

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/wdio-e2e"
rm -rf "$ARTIFACT_DIR"
mkdir -p "$ARTIFACT_DIR/workers"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" ARTIFACT_DIR="$ARTIFACT_DIR" BASE_URL="$BASE_URL" \
API_URL="${API_URL:-http://localhost:${API_PORT}}" REPORTER="$REPORTER" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const env = process.env;
const log = (m) => process.stderr.write(`==> [wdio-e2e agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const art = env.ARTIFACT_DIR;
const REPORT = path.join(art, 'report.json');
const RUN_LOG = path.join(art, 'wdio.log');
const notes = [];
const scope = {};
const done = (o) => {
  fs.writeFileSync(REPORT, JSON.stringify({ ...scope, ...o }, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ stageId: 'wdio-e2e', kind: 'test', agent_id: Number(env.AGENT_ID), ...scope, ...o,
    failing: o.failing ? o.failing.slice(0, 50) : undefined,
    note: notes.length ? notes.join('; ') : undefined, total_ms: Date.now() - start,
    artifacts: [{ path: '.har/artifacts/wdio-e2e', kind: 'directory' }, { path: '.har/artifacts/wdio-e2e/report.json', kind: 'report' }] }, null, 2) + '\n');
  process.exit(o.status === 'pass' ? 0 : 1);
};
const fail = (error) => done({ status: 'error', error });
const rel = (f) => path.relative(env.WORK_DIR, f) || '.';
const isLocal = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(u);

// ── Settings ─────────────────────────────────────────────────────────────────
let extra = [];
if (env.HARNESS_WDIO_ARGS) {
  const r = spawnSync('bash', ['-c', 'eval "set -- $HARNESS_WDIO_ARGS" && printf "%s\\0" "$@"'], { env, encoding: 'utf8' });
  if (r.status !== 0) fail(`HARNESS_WDIO_ARGS does not parse as shell words (got '${env.HARNESS_WDIO_ARGS}')`);
  extra = r.stdout.split('\0').filter((a, i, all) => i < all.length - 1);
  const owned = extra.find((a) => /^(--baseUrl|--watch|--debug)(=|$)/.test(a));
  if (owned) fail(`HARNESS_WDIO_ARGS cannot set ${owned}: the stage sets the base URL (HARNESS_WDIO_URL), and watch and debug modes wait for a person`);
}

// The app under test: the slot's app, or a page of it. Never a shared environment.
const urlSetting = env.HARNESS_WDIO_URL || '';
let baseUrl = env.BASE_URL.replace(/\/+$/, '');
if (urlSetting.startsWith('/')) baseUrl += urlSetting.replace(/\/+$/, '');
else if (urlSetting) {
  if (!isLocal(urlSetting)) fail(`HARNESS_WDIO_URL ${urlSetting} is not on this machine. The stage only tests the slot's app: give a path such as /app, or http://localhost:<port>`);
  baseUrl = urlSetting.replace(/\/+$/, '');
}
scope.base_url = baseUrl;

// ── The suite: the repo's wdio config and its WebdriverIO ────────────────────
const CONFIG = /^wdio\.conf\.[cm]?[jt]s$/;
const SKIP = new Set(['node_modules', '.git', '.har', 'dist', 'build', 'coverage', 'vendor', '.next']);
let config = '';
if (env.HARNESS_WDIO_CONFIG) {
  config = path.resolve(env.WORK_DIR, env.HARNESS_WDIO_CONFIG);
  if (!fs.existsSync(config) || !fs.statSync(config).isFile()) fail(`HARNESS_WDIO_CONFIG ${env.HARNESS_WDIO_CONFIG} is not a file in the work dir`);
} else {
  // The shallowest wdio.conf.* wins: the repo root, then test/, e2e/ and the like.
  let level = [env.WORK_DIR];
  for (let depth = 0; depth < 4 && level.length && !config; depth++) {
    const hits = [];
    const next = [];
    for (const d of level) {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isFile() && CONFIG.test(e.name)) hits.push(path.join(d, e.name));
        else if (e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith('.')) next.push(path.join(d, e.name));
      }
    }
    hits.sort();
    if (hits.length) {
      config = hits[0];
      if (hits.length > 1) notes.push(`${hits.length} wdio configs found, ran ${rel(config)}: set HARNESS_WDIO_CONFIG to the one CI runs (${hits.map(rel).join(', ')})`);
    }
    level = next;
  }
  if (!config) fail('found no wdio.conf.ts or wdio.conf.js in the repo. Set HARNESS_WDIO_CONFIG to the config the repo\'s CI runs, see .har/stages/WEBDRIVERIO.md');
}
scope.config = rel(config);

// WebdriverIO runs from the repo's own install, next to the config or above it:
// its framework, services and reporters come from there.
let project = '';
for (let d = path.dirname(config); ; d = path.dirname(d)) {
  if (fs.existsSync(path.join(d, 'node_modules', '.bin', 'wdio'))) { project = d; break; }
  if (d === env.WORK_DIR || !d.startsWith(env.WORK_DIR + path.sep)) break;
}
if (!project) fail(`WebdriverIO is not installed: no node_modules/.bin/wdio next to ${rel(config)} or above it. Install the repo's dependencies (such as npm install), which brings @wdio/cli and the framework the config names`);
const wdio = path.join(project, 'node_modules', '.bin', 'wdio');
const v = spawnSync(wdio, ['--version'], { cwd: project, encoding: 'utf8', timeout: 60000 });
scope.wdio_version = ((/(\d+\.\d+\.\d+)/.exec(`${v.stdout || ''}`)) || [])[1];
if (!scope.wdio_version) fail(`${rel(wdio)} does not run (wdio --version failed): ${`${v.stderr || ''}`.trim().split('\n')[0].slice(0, 200)}. Reinstall the repo's dependencies`);
scope.project = rel(project);

// ── Run ──────────────────────────────────────────────────────────────────────
const workers = path.join(art, 'workers');
const args = ['run', config, '--headless', '--baseUrl', baseUrl, '--reporters', env.REPORTER, ...extra];
const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
scope.command = ['wdio', ...args.map((a) => (a === env.REPORTER ? '<wdio-har-reporter.mjs>' : a.startsWith(env.WORK_DIR + path.sep) ? rel(a) : a))].map(quote).join(' ');
log(`wdio run ${rel(config)} against ${baseUrl}, headless (log: .har/artifacts/wdio-e2e/wdio.log)`);
const fd = fs.openSync(RUN_LOG, 'w');
fs.writeSync(fd, `$ ${scope.command}\n`);
const r = spawnSync(wdio, args, { cwd: project, stdio: ['ignore', fd, fd], env: { ...env, BASE_URL: baseUrl, API_URL: env.API_URL, HAR_WDIO_REPORT_DIR: workers } });
fs.closeSync(fd);
const exit = r.status === null ? 1 : r.status;
const text = fs.readFileSync(RUN_LOG, 'utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
scope.exit_code = exit;

// ── Results, from each worker's report ───────────────────────────────────────
const tests = [];
const hooks = [];
const browsers = new Set();
const specs = new Set();
for (const f of fs.readdirSync(workers).filter((n) => n.endsWith('.json')).sort()) {
  let w;
  try { w = JSON.parse(fs.readFileSync(path.join(workers, f), 'utf8')); } catch { continue; }
  const spec = (w.specs || []).map((s) => rel(s.replace(/^file:\/\//, ''))).join(', ');
  (w.specs || []).forEach((s) => specs.add(s));
  if (w.browser) browsers.add(`${w.browser}${w.browser_version ? ` ${w.browser_version.split('.')[0]}` : ''}`);
  for (const t of w.tests || []) tests.push({ ...t, spec });
  for (const h of w.hooks || []) hooks.push({ ...h, spec });
}
// Node's assert ends its diff with a word diff ("actual expected"), unreadable on one line: cut it.
const msg = (e) => (e ? String(e.message || '').split(/\n\s*actual expected\s*\n/)[0].replace(/\s+/g, ' ').trim().slice(0, 300) : '');
const failing = tests.filter((t) => t.state === 'failed').map((t) => ({ name: t.name, spec: t.spec, error: msg(t.error) }));
const counts = { tests: tests.length, passed: tests.filter((t) => t.state === 'passed').length, failed: failing.length, skipped: tests.filter((t) => t.state === 'skipped' || t.state === 'pending').length, spec_files: specs.size };
Object.assign(scope, counts, { browsers: browsers.size ? [...browsers] : undefined });
const on = browsers.size ? ` on ${[...browsers].join(', ')}` : '';
const fmt = (t) => `${t.name}${t.error ? `: ${t.error.length > 200 ? `${t.error.slice(0, 200)}...` : t.error}` : ''}`;

// Failures that come from the machine or the app being down, not from the tests.
const appDown = /ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ECONNREFUSED[^\n]*(localhost|127\.0\.0\.1)|This site can.t be reached/i;
const baseAnswers = () => spawnSync('curl', ['-s', '-o', '/dev/null', '-m', '5', baseUrl]).status === 0;
const ENV = [
  [/SessionNotCreated|session not created|Failed to create session|cannot find (Chrome|Firefox) binary|Chrome failed to start|unable to (find|download|launch) (Chrome|browser|driver)|Could not find (Chrome|Chromium|Firefox)/i,
    'the browser could not start. Check the browser the config asks for is installed (WebdriverIO downloads its driver, which needs the network)'],
  [/Couldn't find plugin "([^"]+)" (\w+)/i, 'the config names a WebdriverIO plugin that is not installed. Install the repo\'s dependencies'],
  [/Failed to load configuration|Error loading config|Cannot find module|ERR_MODULE_NOT_FOUND|SyntaxError/i, 'the wdio config or a module it imports did not load'],
];
const envHint = (s) => (ENV.find(([re]) => re.test(s)) || [])[1];
const errorLines = () => text.split('\n').map((l) => l.replace(/^\[[^\]]*\]\s*/, '').trim())
  .filter((l) => /^(ERROR|Error|error)\b|\bERROR @wdio\/|Failed launching test session|Couldn't (find|initialize)/.test(l))
  .filter((l, i, all) => all.indexOf(l) === i).slice(0, 3).join(' | ').slice(0, 600);

if (failing.length) {
  // A refused connection, and the app still not answering after the run: the app is down, not broken.
  if (failing.some((t) => appDown.test(t.error)) && !baseAnswers()) {
    fail(`the slot's app does not answer at ${baseUrl}, so ${failing.length} test${failing.length === 1 ? '' : 's'} failed on the browser's error page. Start it with har env launch ${env.AGENT_ID}, or set HARNESS_WDIO_URL to where it serves, see .har/stages/WEBDRIVERIO.md`);
  }
  if (exit === 0) notes.push(`${failing.length} test${failing.length === 1 ? '' : 's'} failed but wdio exited 0: tell the person`);
  done({ status: exit === 0 ? 'pass' : 'fail', reason: `${failing.length} of ${counts.tests} WebdriverIO test${counts.tests === 1 ? '' : 's'} failed${on}: ${failing.slice(0, 3).map(fmt).join('; ')}${failing.length > 3 ? `; and ${failing.length - 3} more` : ''}`, failing, hooks: hooks.length ? hooks.map((h) => ({ name: h.name, spec: h.spec, error: msg(h.error) })) : undefined });
}
if (exit !== 0 && hooks.length) {
  done({ status: 'fail', reason: `a WebdriverIO hook failed${on}: ${hooks.slice(0, 3).map((h) => `${h.name}: ${msg(h.error)}`).join('; ')}`, hooks: hooks.map((h) => ({ name: h.name, spec: h.spec, error: msg(h.error) })) });
}
if (exit !== 0) {
  const why = errorLines();
  const hint = envHint(text);
  fail(`wdio failed (exit ${exit}) with no failing test${tests.length ? '' : ', and no test ran'}${hint ? `: ${hint}` : ''}. ${why || 'See the log'}. See .har/artifacts/wdio-e2e/wdio.log`);
}
if (!counts.tests) fail('no tests ran: the config\'s specs matched no file, or every spec was excluded. Check the config and HARNESS_WDIO_ARGS select the specs the repo\'s CI runs, see .har/artifacts/wdio-e2e/wdio.log');
if (counts.skipped === counts.tests) notes.push('every test was skipped: check the suite runs in this environment');
done({ status: 'pass', reason: `${counts.passed} WebdriverIO test${counts.passed === 1 ? '' : 's'} passed${counts.skipped ? `, ${counts.skipped} skipped` : ''}, in ${counts.spec_files} spec file${counts.spec_files === 1 ? '' : 's'}${on}` });
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "wdio-e2e failed, see $ARTIFACT_DIR/report.json and $ARTIFACT_DIR/wdio.log"
  exit 1
fi
log "Done"
exit 0
