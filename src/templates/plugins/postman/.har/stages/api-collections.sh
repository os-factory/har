#!/usr/bin/env bash
# Postman collections for an agent slot: runs the repo's Postman collections with
# Newman, Postman's open-source collection runner, against the slot's running API.
# Each request's test scripts decide the verdict: a failed assertion or a request
# that errors fails the stage, named with the request, the test and the error.
#
# Outputs JSON to stdout, progress to stderr.
#
# Usage: ./.har/stages/api-collections.sh <agent-id>
# Settings (.har/harness.env): HARNESS_POSTMAN_COLLECTION, HARNESS_POSTMAN_ENVIRONMENT,
#   HARNESS_POSTMAN_URL, HARNESS_POSTMAN_URL_VAR, HARNESS_POSTMAN_NEWMAN_VERSION,
#   HARNESS_POSTMAN_ARGS
# See: ./.har/stages/POSTMAN.md
set -euo pipefail

HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: api-collections.sh <agent-id>}}"
PINNED_VERSION="6.2.3"

log() { echo "==> [api-collections agent-$AGENT_ID] $*" >&2; }

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

FE_PORT="${FE_PORT:-$(( ${HARNESS_FE_BASE_PORT:-3000} + AGENT_ID * 10 ))}"
API_PORT="${API_PORT:-$(( ${HARNESS_API_BASE_PORT:-8000} + AGENT_ID * 10 ))}"
answers() { curl -s -o /dev/null -m 3 "$1"; }
# The slot's API: the API port, or the frontend port when only that one answers
# (an app that serves its API and pages from one process on FE_PORT).
if [ -z "${BASE_URL:-}" ]; then
  BASE_URL="http://localhost:${API_PORT}"
  answers "$BASE_URL" || ! answers "http://localhost:${FE_PORT}" || BASE_URL="http://localhost:${FE_PORT}"
fi

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/api-collections"
rm -rf "$ARTIFACT_DIR"
mkdir -p "$ARTIFACT_DIR/runs"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" ARTIFACT_DIR="$ARTIFACT_DIR" BASE_URL="$BASE_URL" \
PINNED_VERSION="$PINNED_VERSION" CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/har/newman" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const env = process.env;
const log = (m) => process.stderr.write(`==> [api-collections agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const art = env.ARTIFACT_DIR;
const REPORT = path.join(art, 'report.json');
const RUN_LOG = path.join(art, 'newman.log');
const notes = [];
const scope = {};
const done = (o) => {
  fs.writeFileSync(REPORT, JSON.stringify({ ...scope, ...o }, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ stageId: 'api-collections', kind: 'test', agent_id: Number(env.AGENT_ID), ...scope, ...o,
    note: notes.length ? notes.join('; ') : undefined, total_ms: Date.now() - start,
    artifacts: [{ path: '.har/artifacts/api-collections', kind: 'directory' }, { path: '.har/artifacts/api-collections/report.json', kind: 'report' }] }, null, 2) + '\n');
  process.exit(o.status === 'pass' ? 0 : 1);
};
const fail = (error) => done({ status: 'error', error });
const isUrl = (s) => /^https?:\/\//.test(s);
const isLocal = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(u);
const rel = (f) => (isUrl(f) ? f : path.relative(env.WORK_DIR, f));

// ── Settings ─────────────────────────────────────────────────────────────────
let extra = [];
if (env.HARNESS_POSTMAN_ARGS) {
  const r = spawnSync('bash', ['-c', 'eval "set -- $HARNESS_POSTMAN_ARGS" && printf "%s\\0" "$@"'], { env, encoding: 'utf8' });
  if (r.status !== 0) fail(`HARNESS_POSTMAN_ARGS does not parse as shell words (got '${env.HARNESS_POSTMAN_ARGS}')`);
  extra = r.stdout.split('\0').filter((a, i, all) => i < all.length - 1);
  const owned = extra.find((a) => /^(-r|-x|-e|--reporters|--reporter-[a-z-]+|--suppress-exit-code|--silent|--color|--disable-unicode|--environment)(=|$)/.test(a));
  if (owned) fail(`HARNESS_POSTMAN_ARGS cannot set ${owned}: the stage sets it (the environment file is HARNESS_POSTMAN_ENVIRONMENT)`);
}

// The API under test: the slot's API, or a path on it. Never a shared environment.
const urlSetting = env.HARNESS_POSTMAN_URL || '';
let apiUrl = env.BASE_URL.replace(/\/+$/, '');
if (urlSetting.startsWith('/')) apiUrl += urlSetting.replace(/\/+$/, '');
else if (urlSetting) {
  if (!isLocal(urlSetting)) fail(`HARNESS_POSTMAN_URL ${urlSetting} is not on this machine. The stage only tests the slot's API: give a path such as /api, or http://localhost:<port>`);
  apiUrl = urlSetting.replace(/\/+$/, '');
}
const urlVar = env.HARNESS_POSTMAN_URL_VAR || '';
if (urlVar && !/^[\w.-]+$/.test(urlVar)) fail(`HARNESS_POSTMAN_URL_VAR takes a Postman variable name such as baseUrl (got '${urlVar}')`);
scope.url = apiUrl;

// ── Collections and environment ──────────────────────────────────────────────
// Postman files are found by what they hold, since exported names vary
// (Shop.postman_collection.json, tests/e2e/collection.json).
const SKIP = new Set(['node_modules', '.git', '.har', 'dist', 'build', 'target', 'vendor', 'coverage', '.next', '.venv', 'venv']);
const found = { collection: [], environment: [] };
const walk = (dir, depth) => {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < 6 && !SKIP.has(e.name)) walk(p, depth + 1); continue; }
    if (!e.isFile() || !e.name.endsWith('.json') || fs.statSync(p).size > 20 * 1024 * 1024) continue;
    const head = fs.readFileSync(p, 'utf8');
    if (/"schema"\s*:\s*"https?:\/\/schema\.(getpostman|postman)\.com\/json\/collection\//.test(head)) found.collection.push(p);
    else if (/"_postman_variable_scope"\s*:\s*"environment"/.test(head)) found.environment.push(p);
  }
};
walk(env.WORK_DIR, 0);
found.collection.sort();
found.environment.sort();

const resolveFile = (setting, value) => {
  if (isUrl(value)) return value;
  const p = path.resolve(env.WORK_DIR, value);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) fail(`${setting} ${value} is not a file in the work dir`);
  return p;
};
let collections;
if (env.HARNESS_POSTMAN_COLLECTION) {
  collections = env.HARNESS_POSTMAN_COLLECTION.split(',').map((s) => s.trim()).filter(Boolean).map((c) => resolveFile('HARNESS_POSTMAN_COLLECTION', c));
} else {
  collections = found.collection;
  if (!collections.length) fail('no Postman collection found in the repo (a JSON file with the Postman collection schema). Export the collection into the repo, or set HARNESS_POSTMAN_COLLECTION to its path or URL, see .har/stages/POSTMAN.md');
}
let environment = '';
if (env.HARNESS_POSTMAN_ENVIRONMENT) environment = resolveFile('HARNESS_POSTMAN_ENVIRONMENT', env.HARNESS_POSTMAN_ENVIRONMENT);
else if (found.environment.length === 1) environment = found.environment[0];
else if (found.environment.length > 1) notes.push(`${found.environment.length} Postman environments found, so none is used: set HARNESS_POSTMAN_ENVIRONMENT to the one CI uses (${found.environment.map(rel).join(', ')})`);
Object.assign(scope, { collections: collections.map(rel), environment: environment ? rel(environment) : undefined });

// ── Point the collection at the slot ─────────────────────────────────────────
// HARNESS_POSTMAN_URL_VAR names the variable. Otherwise every variable holding a
// localhost URL (the API CI starts) moves to the slot's host and port, keeping its
// path, and failing that, baseUrl when the collection uses it and nothing defines it.
const readJson = (f) => { try { return isUrl(f) ? null : JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const vars = {};
const addVars = (list) => { for (const v of list || []) if (v && v.key && v.disabled !== true && v.enabled !== false && typeof v.value === 'string') vars[v.key] = v.value; };
const docs = collections.map(readJson);
for (const d of docs) addVars(d && d.variable);
if (environment) addVars((readJson(environment) || {}).values);
const overrides = {};
if (urlVar) overrides[urlVar] = apiUrl;
else {
  for (const [k, v] of Object.entries(vars)) {
    const m = /^(https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?)(\/.*)?$/.exec(v.trim());
    if (m) overrides[k] = new URL(apiUrl).origin + (m[2] || '').replace(/\/+$/, '');
  }
  if (!Object.keys(overrides).length && !('baseUrl' in vars) && docs.some((d) => d && JSON.stringify(d).includes('{{baseUrl}}'))) overrides.baseUrl = apiUrl;
}
scope.variables = Object.keys(overrides).length ? overrides : undefined;
if (!Object.keys(overrides).length) notes.push(`no variable points at the slot's API, so the collection runs with its own URLs. Set HARNESS_POSTMAN_URL_VAR to the variable that holds the API's base URL`);

// ── Newman ───────────────────────────────────────────────────────────────────
// The repo's own install (the version its CI runs), else the version package.json
// pins, HARNESS_POSTMAN_NEWMAN_VERSION or the stage's pinned one, installed once
// into the user cache with npm. The repo's node_modules is never touched.
const versionOf = (bin) => {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 30000 });
  return ((/(\d+\.\d+\.\d+)/.exec(`${r.stdout || ''}`)) || [])[1];
};
const firstLocal = collections.find((c) => !isUrl(c));
const folders = [];
for (let d = firstLocal ? path.dirname(firstLocal) : env.WORK_DIR; ; d = path.dirname(d)) {
  folders.push(d);
  if (d === env.WORK_DIR || !d.startsWith(env.WORK_DIR + path.sep)) break;
}
if (folders[folders.length - 1] !== env.WORK_DIR) folders.push(env.WORK_DIR);
const pinOf = (d) => {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
    return ((/^[\^~]?(\d+\.\d+\.\d+)$/.exec((p.devDependencies || {}).newman || (p.dependencies || {}).newman || '')) || [])[1] || '';
  } catch { return ''; }
};
const local = folders.map((d) => path.join(d, 'node_modules', '.bin', 'newman')).find((b) => fs.existsSync(b));
const pinFolder = folders.find(pinOf);
const pinned = pinFolder ? pinOf(pinFolder) : '';
let newman = '';
if (!env.HARNESS_POSTMAN_NEWMAN_VERSION && local && versionOf(local)) {
  newman = local;
  scope.newman_from = path.relative(env.WORK_DIR, path.dirname(path.dirname(local))) || 'node_modules';
} else {
  const version = (env.HARNESS_POSTMAN_NEWMAN_VERSION || pinned || env.PINNED_VERSION).replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`HARNESS_POSTMAN_NEWMAN_VERSION must be a Newman release such as ${env.PINNED_VERSION} (got '${env.HARNESS_POSTMAN_NEWMAN_VERSION}')`);
  scope.newman_from = env.HARNESS_POSTMAN_NEWMAN_VERSION ? 'HARNESS_POSTMAN_NEWMAN_VERSION' : pinned ? path.relative(env.WORK_DIR, path.join(pinFolder, 'package.json')) : 'default';
  const dir = path.join(env.CACHE_ROOT, version);
  newman = path.join(dir, 'node_modules', '.bin', 'newman');
  if (!fs.existsSync(newman)) {
    log(`Installing newman@${version} (about 60 MB) into ${dir}`);
    fs.mkdirSync(env.CACHE_ROOT, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(env.CACHE_ROOT, '.install.'));
    const r = spawnSync('npm', ['install', '--prefix', tmp, '--no-save', '--no-package-lock', '--no-audit', '--no-fund', '--ignore-scripts', `newman@${version}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    fs.writeFileSync(path.join(art, 'install.log'), `$ npm install newman@${version}\n${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}\n`);
    if (r.status !== 0 || !fs.existsSync(path.join(tmp, 'node_modules', '.bin', 'newman'))) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(r.error?.code === 'ENOENT' || r.status === 127
        ? `npm not found. The stage installs newman@${version} with npm: install Node.js and npm, or add newman to the repo's devDependencies and install it`
        : `could not install newman@${version} with npm. Check the network, the npm registry and the version, see .har/artifacts/api-collections/install.log`);
    }
    if (fs.existsSync(dir)) fs.rmSync(tmp, { recursive: true, force: true }); else fs.renameSync(tmp, dir);
  }
}
scope.newman_version = versionOf(newman);
if (!scope.newman_version) fail(`${newman} does not run (newman --version failed). Delete it and re-run`);

// ── Run ──────────────────────────────────────────────────────────────────────
if (spawnSync('curl', ['-s', '-o', '/dev/null', '-m', '5', apiUrl]).status !== 0) fail(`the slot's API does not answer at ${apiUrl}. Start it with har env launch ${env.AGENT_ID}, or set HARNESS_POSTMAN_URL to where it listens, see .har/stages/POSTMAN.md`);

const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
// No request may hang the stage: 60 seconds each unless the repo's flags say otherwise.
const timeout = extra.some((a) => /^--timeout-request(=|$)/.test(a)) ? [] : ['--timeout-request', '60000'];
const fd = fs.openSync(RUN_LOG, 'w');
const runs = [];
collections.forEach((c, i) => {
  const out = path.join(art, 'runs', `${i + 1}.json`);
  const args = ['run', c, ...(environment ? ['-e', environment] : []),
    ...Object.entries(overrides).flatMap(([k, v]) => ['--env-var', `${k}=${v}`]),
    '-r', 'cli,json', '--reporter-json-export', out, '--color', 'off', '--disable-unicode', ...timeout, ...extra];
  const command = ['newman', ...args.map((a) => (a.startsWith(env.WORK_DIR + path.sep) ? rel(a) : a))].map(quote).join(' ');
  log(`running ${rel(c)} against ${apiUrl} (log: .har/artifacts/api-collections/newman.log)`);
  fs.writeSync(fd, `$ ${command}\n`);
  const r = spawnSync(newman, args, { cwd: env.WORK_DIR, stdio: ['ignore', fd, fd] });
  fs.writeSync(fd, '\n');
  runs.push({ collection: rel(c), command, exit: r.status === null ? 1 : r.status, out });
});
fs.closeSync(fd);
const logText = fs.readFileSync(RUN_LOG, 'utf8');

// ── Results, read from Newman's JSON reports ─────────────────────────────────
const totals = { requests: 0, requests_failed: 0, assertions: 0, assertions_failed: 0 };
const failures = [];
const remote = new Set();
const broken = [];
for (const run of runs) {
  let r;
  let report;
  try { report = JSON.parse(fs.readFileSync(run.out, 'utf8')); r = report.run; } catch { broken.push(run); continue; }
  // Each request's folder path, from the collection Newman ran: a request error carries no parent.
  const names = {};
  const index = (items, trail) => { for (const it of items || []) { const n = [...trail, it.name]; names[it.id] = n.join(' / '); index(it.item, n); } };
  index(report.collection?.item, []);
  const s = r.stats || {};
  run.requests = s.requests?.total || 0;
  run.assertions = s.assertions?.total || 0;
  totals.requests += run.requests;
  totals.requests_failed += s.requests?.failed || 0;
  totals.assertions += run.assertions;
  totals.assertions_failed += s.assertions?.failed || 0;
  for (const f of r.failures || []) {
    const e = f.error || {};
    failures.push({
      collection: run.collection,
      request: names[f.source?.id] || [f.parent?.name, f.source?.name].filter(Boolean).join(' / ') || '(collection)',
      test: e.test || undefined,
      at: f.at,
      error: `${e.name && e.name !== 'Error' && e.name !== 'AssertionError' ? `${e.name}: ` : ''}${e.message || 'unknown error'}`.replace(/\s+/g, ' ').slice(0, 300),
    });
  }
  for (const x of r.executions || []) {
    const u = x.request?.url;
    const host = u && (Array.isArray(u.host) ? u.host.join('.') : u.host);
    if (host && !host.includes('{{') && !/^(localhost|127\.0\.0\.1|\[::1\]|::1)$/.test(host)) remote.add(host);
  }
  delete run.out;
}
Object.assign(scope, { runs, ...totals });
if (remote.size) notes.push(`requests went to hosts outside this machine: ${[...remote].slice(0, 5).join(', ')}`);
if (!broken.length && totals.assertions === 0) notes.push('the collections hold no test assertions, so only a request that errors can fail them');

const fmt = (f) => `${f.request}${f.test ? ` "${f.test}"` : ''}: ${f.error}`;
if (failures.length) {
  // A request that errored also fails every assertion on its response: name the request error alone.
  const errored = new Set(failures.filter((f) => f.at === 'request').map((f) => `${f.collection}|${f.request}`));
  const head = failures.filter((f) => f.at === 'request' || !errored.has(`${f.collection}|${f.request}`));
  const what = [totals.assertions_failed && `${totals.assertions_failed} of ${totals.assertions} assertions failed`, totals.requests_failed && `${totals.requests_failed} of ${totals.requests} requests errored`, failures.length > totals.assertions_failed + totals.requests_failed && 'a script threw'].filter(Boolean).join(', ') || `${failures.length} failures`;
  let hint = '';
  if (failures.some((f) => /ENOTFOUND .*\{\{|getaddrinfo .*\{\{|invalid uri/i.test(f.error))) hint = '. A request URL still holds a {{variable}}: set HARNESS_POSTMAN_URL_VAR to the variable that holds the API base URL, or HARNESS_POSTMAN_ENVIRONMENT to the environment that defines it';
  else if (failures.every((f) => /ECONNREFUSED/.test(f.error))) hint = `. Nothing listened where the requests went: check the slot's API at ${apiUrl} and the variables the stage set`;
  done({ status: 'fail', reason: `Newman: ${what} against ${apiUrl}: ${head.slice(0, 3).map(fmt).join('; ')}${head.length > 3 ? `; and ${head.length - 3} more` : ''}${hint}`, failures });
}
if (broken.length) {
  const lines = logText.split('\n').filter((l) => /^(error|Error)\b|newman: |could not|unable to|ENOENT|SyntaxError/i.test(l.trim())).slice(0, 4).join(' ').replace(/\s+/g, ' ').slice(0, 500);
  fail(`Newman stopped without a report for ${broken.map((b) => b.collection).join(', ')} (exit ${broken[0].exit}): ${lines || 'no error line'}. See .har/artifacts/api-collections/newman.log`);
}
if (runs.some((r) => r.exit !== 0)) fail(`Newman exited ${runs.find((r) => r.exit !== 0).exit} with no failure in its report, see .har/artifacts/api-collections/newman.log`);
done({ status: 'pass', reason: `Newman ran ${runs.length} collection${runs.length === 1 ? '' : 's'} against ${apiUrl}: ${totals.requests} request${totals.requests === 1 ? '' : 's'} and ${totals.assertions} assertion${totals.assertions === 1 ? '' : 's'}, all passed` });
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "api-collections failed, see $ARTIFACT_DIR/report.json and $ARTIFACT_DIR/newman.log"
  exit 1
fi
log "Done"
exit 0
