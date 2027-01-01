#!/usr/bin/env bash
# e2e tests for an agent slot: runs the repo's own e2e suite (e2e.com) with its
# e2e config in strict-cache mode (`e2e run --strict-cache`), replaying the
# committed recordings against the slot's running app, and fails when a test
# fails. Each failure is reported with its test, file and error, read from e2e's
# JSON report. By default the run calls no model: a step with no recording fails.
#
# Outputs JSON to stdout, progress to stderr.
#
# Usage: ./.har/stages/e2e-tests.sh <agent-id>
# Settings (.har/harness.env): HARNESS_E2E_CONFIG, HARNESS_E2E_URL, HARNESS_E2E_ARGS, HARNESS_E2E_MODEL
# See: ./.har/stages/E2E.md
set -euo pipefail

HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: e2e-tests.sh <agent-id>}}"

log() { echo "==> [e2e-tests agent-$AGENT_ID] $*" >&2; }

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

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/e2e-tests"
rm -rf "$ARTIFACT_DIR"
mkdir -p "$ARTIFACT_DIR"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" ARTIFACT_DIR="$ARTIFACT_DIR" BASE_URL="$BASE_URL" \
API_URL="${API_URL:-http://localhost:${API_PORT}}" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const env = process.env;
const log = (m) => process.stderr.write(`==> [e2e-tests agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const art = env.ARTIFACT_DIR;
const REPORT = path.join(art, 'report.json');
const E2E_REPORT = path.join(art, 'e2e-report.json');
const RUN_LOG = path.join(art, 'e2e.log');
const notes = [];
const scope = {};
const done = (o) => {
  fs.writeFileSync(REPORT, JSON.stringify({ ...scope, ...o }, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ stageId: 'e2e-tests', kind: 'test', agent_id: Number(env.AGENT_ID), ...scope, ...o,
    failing: o.failing ? o.failing.slice(0, 50) : undefined,
    note: notes.length ? notes.join('; ') : undefined, total_ms: Date.now() - start,
    artifacts: [{ path: '.har/artifacts/e2e-tests', kind: 'directory' }, { path: '.har/artifacts/e2e-tests/report.json', kind: 'report' }] }, null, 2) + '\n');
  process.exit(o.status === 'pass' ? 0 : 1);
};
const fail = (error) => done({ status: 'error', error });
const rel = (f) => path.relative(env.WORK_DIR, f) || '.';
const isLocal = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(u);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// ── Settings ─────────────────────────────────────────────────────────────────
const model = env.HARNESS_E2E_MODEL || 'off';
if (!['off', 'on'].includes(model)) fail(`HARNESS_E2E_MODEL must be off or on (got '${model}')`);
scope.model = model;

let extra = [];
if (env.HARNESS_E2E_ARGS) {
  const r = spawnSync('bash', ['-c', 'eval "set -- $HARNESS_E2E_ARGS" && printf "%s\\0" "$@"'], { env, encoding: 'utf8' });
  if (r.status !== 0) fail(`HARNESS_E2E_ARGS does not parse as shell words (got '${env.HARNESS_E2E_ARGS}')`);
  extra = r.stdout.split('\0').filter((a, i, all) => i < all.length - 1);
  const owned = extra.find((a) => /^(--config|--reporter|--no-cache|--watch|-w|--step|--update-snapshots|-u)(=|$)/.test(a));
  if (owned) fail(`HARNESS_E2E_ARGS cannot set ${owned}: the stage picks the config (HARNESS_E2E_CONFIG) and the reporter, replays the committed recordings, never writes snapshots, and watch and step modes wait for a person`);
}

// The app under test: the slot's app, or a page of it. Never a shared environment.
const urlSetting = env.HARNESS_E2E_URL || '';
let appUrl = env.BASE_URL.replace(/\/+$/, '');
if (urlSetting.startsWith('/')) appUrl += urlSetting.replace(/\/+$/, '');
else if (urlSetting) {
  if (!isLocal(urlSetting)) fail(`HARNESS_E2E_URL ${urlSetting} is not on this machine. The stage only tests the slot's app: give a path such as /app, or http://localhost:<port>`);
  appUrl = urlSetting.replace(/\/+$/, '');
}
// A config that starts its own app (app.command, a server() service) reads the URL
// variables too, so they are set only when the slot's app answers there.
const answering = spawnSync('curl', ['-s', '-o', '/dev/null', '-m', '5', appUrl]).status === 0;
if (!answering && urlSetting) fail(`nothing answers at ${appUrl} (HARNESS_E2E_URL). Start the slot's app with har env launch ${env.AGENT_ID}, or fix HARNESS_E2E_URL, see .har/stages/E2E.md`);
if (answering) scope.app_url = appUrl;
else notes.push(`the slot's app does not answer at ${appUrl}, so APP_URL was left to the config (its default URL, or the app it starts itself)`);

// ── The suite: the repo's e2e config and its e2e ─────────────────────────────
const CONFIG = /^e2e\.config\.m?[jt]s$/;
const SKIP = new Set(['node_modules', '.git', '.har', 'dist', 'build', 'coverage', 'vendor', '.next']);
let config = '';
if (env.HARNESS_E2E_CONFIG) {
  config = path.resolve(env.WORK_DIR, env.HARNESS_E2E_CONFIG);
  if (!fs.existsSync(config) || !fs.statSync(config).isFile()) fail(`HARNESS_E2E_CONFIG ${env.HARNESS_E2E_CONFIG} is not a file in the work dir`);
} else {
  // The shallowest e2e.config.* wins: the repo root, then tests/, apps/web/ and the like.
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
      if (hits.length > 1) notes.push(`${hits.length} e2e configs found, ran ${rel(config)}: set HARNESS_E2E_CONFIG to the one CI runs (${hits.map(rel).join(', ')})`);
    }
    level = next;
  }
  if (!config) fail('found no e2e.config.ts in the repo. Set HARNESS_E2E_CONFIG to the config the repo\'s CI runs, see .har/stages/E2E.md');
}
scope.config = rel(config);

// e2e runs from the repo's own install, next to the config or above it: its
// engines and model providers come from there.
let bin = '';
for (let d = path.dirname(config); ; d = path.dirname(d)) {
  if (fs.existsSync(path.join(d, 'node_modules', '.bin', 'e2e'))) { bin = path.join(d, 'node_modules', '.bin', 'e2e'); break; }
  if (d === env.WORK_DIR || !d.startsWith(env.WORK_DIR + path.sep)) break;
}
if (!bin) fail(`e2e is not installed: no node_modules/.bin/e2e next to ${rel(config)} or above it. Install the repo's dependencies${path.dirname(config) === env.WORK_DIR ? '' : ` in ${rel(path.dirname(config))}/`} (such as npm install), which brings e2e and the engines the config names`);
const project = path.dirname(config);
const v = spawnSync(bin, ['--version'], { cwd: project, encoding: 'utf8', timeout: 60000, env: { ...env, E2E_UPDATE_CHECK_DISABLED: '1', E2E_TELEMETRY_DISABLED: '1' } });
scope.e2e_version = ((/(\d+\.\d+\.\d+[\w.-]*)/.exec(`${v.stdout || ''}`)) || [])[1];
if (!scope.e2e_version) fail(`${rel(bin)} does not run (e2e --version failed): ${`${v.stderr || ''}`.trim().split('\n')[0].slice(0, 200)}. Reinstall the repo's dependencies`);

// ── Run ──────────────────────────────────────────────────────────────────────
// CI mode: the replay cache is read-only and no prompt waits. The update check
// and telemetry are off, so the run sends nothing to e2e.com.
const runEnv = { ...env, CI: '1', API_URL: env.API_URL, E2E_UPDATE_CHECK_DISABLED: '1', E2E_TELEMETRY_DISABLED: '1' };
delete runEnv.BASE_URL;
// APP_URL is the variable `e2e init` writes into a config; E2E_BASE_URL and E2E_APP_URL are the next most read.
if (answering) Object.assign(runEnv, { APP_URL: appUrl, E2E_BASE_URL: appUrl, E2E_APP_URL: appUrl, BASE_URL: appUrl });
// With the model off, the keys e2e's model providers read stay out of the run, so a
// step with no recording fails instead of calling the model.
const MODEL_KEYS = ['AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'OPENCODE_API_KEY', 'E2E_OAUTH_CREDENTIALS'];
if (model === 'off') MODEL_KEYS.forEach((k) => delete runEnv[k]);
const args = ['run', '--config', config, '--strict-cache', '--reporter', 'json,list', ...extra];
const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
scope.command = ['e2e', ...args.map((a) => (a.startsWith(env.WORK_DIR + path.sep) ? rel(a) : a))].map(quote).join(' ');
log(`e2e run ${rel(config)} --strict-cache${answering ? `, APP_URL ${appUrl}` : ''} (log: .har/artifacts/e2e-tests/e2e.log)`);
const out = fs.openSync(E2E_REPORT, 'w');
const err = fs.openSync(RUN_LOG, 'w');
fs.writeSync(err, `$ ${scope.command}\n`);
const r = spawnSync(bin, args, { cwd: project, stdio: ['ignore', out, err], env: runEnv });
fs.closeSync(out);
fs.closeSync(err);
const exit = r.status === null ? 1 : r.status;
scope.exit_code = exit;
const text = fs.readFileSync(RUN_LOG, 'utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
const logLines = () => text.split('\n').map((l) => l.trim()).filter((l) => /\b(ERROR|Error|error)\b/.test(l))
  .filter((l, i, all) => all.indexOf(l) === i).slice(0, 3).join(' | ').slice(0, 600);

let run;
try { run = JSON.parse(fs.readFileSync(E2E_REPORT, 'utf8')).run; } catch { run = null; }
if (!run) fail(`e2e exited ${exit} without a report. ${logLines() || 'See the log'}. See .har/artifacts/e2e-tests/e2e.log`);

// ── Results, from e2e's report ───────────────────────────────────────────────
const one = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const errText = (e) => (e ? one(`${e.code ? `${e.code}: ` : ''}${e.message || ''}`).slice(0, 300) : '');
const selected = (run.results || []).filter((x) => x.selected !== false);
const results = selected.filter((x) => x.kind !== 'setup' || x.status !== 'passed');
const sum = run.summary || {};
const targets = [...new Set(selected.map((x) => x.targetId).filter(Boolean))];
const files = new Set(selected.map((x) => x.file).filter(Boolean));
Object.assign(scope, { tests: sum.selected, passed: sum.passed, failed: sum.failed, flaky: sum.flaky, skipped: sum.skipped, files: files.size, targets: targets.length ? targets : undefined, model_tokens: (run.usage || {}).modelTokens || 0 });
const on = targets.length ? ` on ${targets.join(', ')}` : '';

// A step that replayed no recording went to the model (or tried to).
const missed = (a) => (a.steps || []).filter((s) => s.cache && s.cache.mode === 'missed' && s.cache.reason !== 'retry');
const failing = [];
const unrecorded = [];
for (const x of results) {
  const a = (x.attempts || [])[x.attempts.length - 1] || {};
  const name = (x.titlePath || []).join(' › ');
  const m = (x.attempts || []).flatMap(missed);
  if (m.length) unrecorded.push({ name, file: x.file, steps: m.length, reason: m[0].cache.reason });
  if (x.status === 'failed' || x.status === 'timed-out') failing.push({ name, file: x.file, target: x.targetId, category: (a.error || {}).category, code: (a.error || {}).code, error: errText(a.error) || x.status });
}
const runErrors = (run.errors || []).map(errText).filter(Boolean);
const fmt = (t) => `${t.name}${t.error ? `: ${t.error.length > 200 ? `${t.error.slice(0, 200)}...` : t.error}` : ''}`;

// The config starts its own app where one already answers, such as the slot's app on a port its dev script fixes.
const already = (run.errors || []).map((e) => /(https?:\/\/(localhost|127\.0\.0\.1)[^\s/]*)\/? already answered/.exec(`${e.code === 'APP_ALREADY_RUNNING' ? e.message : ''}`)).find(Boolean);
if (already && !failing.length) fail(`an app already answers at ${already[1]}, where the config starts its own. If it is the slot's app (its dev script fixes the port), set HARNESS_E2E_URL=${already[1]} in .har/harness.env, see .har/stages/E2E.md. e2e: ${runErrors[0]}`);
// Errors before any test ran: the config, a test file that does not load, a model the config needs.
if (runErrors.length && !failing.length) fail(`e2e could not run the suite (exit ${exit}): ${runErrors.slice(0, 2).join(' | ')}. See .har/artifacts/e2e-tests/e2e.log`);
// Every test failed because nothing answered at the app's URL: the app is down, not broken.
if (failing.length && failing.every((t) => t.code === 'APP_UNREACHABLE')) {
  fail(`the app does not answer, so ${plural(failing.length, 'test')} could not start: ${failing[0].error}. Start the slot's app with har env launch ${env.AGENT_ID}, or set HARNESS_E2E_URL to where it serves, see .har/stages/E2E.md`);
}
const record = 'record the step locally with a model (e2e run without --strict-cache) and commit its .e2e/cache recording';
if (failing.length) {
  const needRecording = failing.filter((t) => unrecorded.some((u) => u.name === t.name) || /^MODEL_(PROVIDER_FAILED|UNAVAILABLE)/.test(t.code || ''));
  if (needRecording.length && model === 'off') notes.push(`${plural(needRecording.length, 'failing test')} ${needRecording.length === 1 ? 'has' : 'have'} a step with no committed recording, which needs a model: ${record}, or set HARNESS_E2E_MODEL=on`);
  if (exit === 0) notes.push(`${plural(failing.length, 'test')} failed but e2e exited 0: tell the person`);
  done({ status: exit === 0 ? 'pass' : 'fail', reason: `${failing.length} of ${plural(sum.selected || results.length, 'e2e test')} failed${on}: ${failing.slice(0, 3).map(fmt).join('; ')}${failing.length > 3 ? `; and ${failing.length - 3} more` : ''}`, failing, unrecorded: unrecorded.length ? unrecorded : undefined });
}
if (exit !== 0) fail(`e2e failed (exit ${exit}) with no failing test${runErrors.length ? `: ${runErrors.slice(0, 2).join(' | ')}` : `. ${logLines() || 'See the log'}`}. See .har/artifacts/e2e-tests/e2e.log`);
if (!sum.selected) fail('no tests ran: the config\'s tests matched no file, or every test was filtered out. Check the config and HARNESS_E2E_ARGS select the tests the repo\'s CI runs, see .har/artifacts/e2e-tests/e2e.log');
// A pass that called a model is not a replay: with the model off, it fails.
if (model === 'off' && (unrecorded.length || scope.model_tokens)) {
  done({ status: 'fail', reason: `the suite passed but called a model${scope.model_tokens ? ` (${scope.model_tokens} tokens)` : ''}${unrecorded.length ? `, for ${plural(unrecorded.length, 'test')} with a step that has no committed recording: ${unrecorded.slice(0, 3).map((u) => u.name).join('; ')}` : ''}. ${record[0].toUpperCase()}${record.slice(1)}, or set HARNESS_E2E_MODEL=on`, unrecorded });
}
if (sum.flaky) notes.push(`${plural(sum.flaky, 'test')} passed only on a retry: tell the person`);
if (sum.skipped === sum.selected) notes.push('every test was skipped: check the suite runs in this environment');
done({ status: 'pass', reason: `${plural(sum.passed + (sum.flaky || 0), 'e2e test')} passed${sum.skipped ? `, ${sum.skipped} skipped` : ''}, in ${plural(files.size, 'file')}${on}, ${scope.model_tokens ? `with ${scope.model_tokens} model tokens` : 'with no model call'}` });
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "e2e-tests failed, see $ARTIFACT_DIR/report.json and $ARTIFACT_DIR/e2e.log"
  exit 1
fi
log "Done"
exit 0
