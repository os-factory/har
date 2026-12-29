#!/usr/bin/env bash
# Bombadil property-based testing for an agent slot: explores the slot's running
# web app with random clicks, typing and navigation (Bombadil's fuzz mode, with
# swarm testing and parallel runs) and checks the repo's properties after every
# step. With no spec, Bombadil's built-in properties apply: no uncaught
# exceptions, no unhandled promise rejections, no console errors and no HTTP
# error responses. A violated property fails the stage, named with the value
# that broke it and the trace to replay it.
#
# Outputs JSON to stdout, progress to stderr.
#
# Usage: ./.har/stages/ui-properties.sh <agent-id>
# Settings (.har/harness.env): HARNESS_BOMBADIL_SPEC, HARNESS_BOMBADIL_URL,
#   HARNESS_BOMBADIL_TIME_LIMIT, HARNESS_BOMBADIL_PARALLELISM,
#   HARNESS_BOMBADIL_FAIL_ON, HARNESS_BOMBADIL_VERSION, HARNESS_BOMBADIL_ARGS
# See: ./.har/stages/BOMBADIL.md
set -euo pipefail

HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: ui-properties.sh <agent-id>}}"
PINNED_VERSION="0.9.0"

log() { echo "==> [ui-properties agent-$AGENT_ID] $*" >&2; }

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

ARTIFACT_DIR="$REPO_ROOT/.har/artifacts/ui-properties"
rm -rf "$ARTIFACT_DIR"
mkdir -p "$ARTIFACT_DIR/traces"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" ARTIFACT_DIR="$ARTIFACT_DIR" REPO_ROOT="$REPO_ROOT" BASE_URL="$BASE_URL" \
PINNED_VERSION="$PINNED_VERSION" CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/har/bombadil" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const env = process.env;
const log = (m) => process.stderr.write(`==> [ui-properties agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const art = env.ARTIFACT_DIR;
const rel = (f) => path.relative(env.REPO_ROOT, f);
const REPORT = path.join(art, 'report.json');
const RUN_LOG = path.join(art, 'bombadil.log');
const notes = [];
const scope = {};
const summary = (o) => {
  process.stdout.write(JSON.stringify({ stageId: 'ui-properties', kind: 'test', agent_id: Number(env.AGENT_ID), ...scope, ...o,
    note: notes.length ? notes.join('; ') : undefined,
    artifacts: [{ path: '.har/artifacts/ui-properties', kind: 'directory' }, { path: '.har/artifacts/ui-properties/report.json', kind: 'report' }] }, null, 2) + '\n');
};
const done = (o) => {
  fs.writeFileSync(REPORT, JSON.stringify({ ...scope, ...o }, null, 2) + '\n');
  summary({ ...o, violations: o.violations ? o.violations.map(({ steps, ...v }) => v) : undefined, total_ms: Date.now() - start });
  process.exit(o.status === 'pass' ? 0 : 1);
};
const fail = (error) => done({ status: 'error', error });

// ── Settings ─────────────────────────────────────────────────────────────────
const failOn = env.HARNESS_BOMBADIL_FAIL_ON || 'violation';
if (!['violation', 'never'].includes(failOn)) fail(`HARNESS_BOMBADIL_FAIL_ON takes violation or never (got '${failOn}')`);
const timeLimit = env.HARNESS_BOMBADIL_TIME_LIMIT || '60s';
const tm = /^([1-9]\d*)(s|m|h)$/.exec(timeLimit);
if (!tm) fail(`HARNESS_BOMBADIL_TIME_LIMIT takes a number with s, m or h, such as 60s or 5m (got '${timeLimit}')`);
const seconds = Number(tm[1]) * { s: 1, m: 60, h: 3600 }[tm[2]];
const parallelism = env.HARNESS_BOMBADIL_PARALLELISM || '4';
if (!/^([1-9]|1[0-6])$/.test(parallelism)) fail(`HARNESS_BOMBADIL_PARALLELISM takes a whole number from 1 to 16 (got '${parallelism}')`);
// Each run starts from the first page again, so a long run budget wastes time on
// one walk: runs last at most 10 seconds.
const runLimit = `${Math.min(seconds, 10)}s`;

let extra = [];
if (env.HARNESS_BOMBADIL_ARGS) {
  const r = spawnSync('bash', ['-c', 'eval "set -- $HARNESS_BOMBADIL_ARGS" && printf "%s\\0" "$@"'], { env, encoding: 'utf8' });
  if (r.status !== 0) fail(`HARNESS_BOMBADIL_ARGS does not parse as shell words (got '${env.HARNESS_BOMBADIL_ARGS}')`);
  extra = r.stdout.split('\0').filter((a, i, all) => i < all.length - 1);
  const owned = extra.find((a) => /^--(output-path|output-path-overwrite|headless|time-limit|time-limit-fuzz|time-limit-run|parallelism|swarm|exit-on-violation|reproduce|quest-[a-z-]+|goal|weights)(=|$)/.test(a));
  if (owned) fail(`HARNESS_BOMBADIL_ARGS cannot set ${owned}: the stage sets it (the time budget is HARNESS_BOMBADIL_TIME_LIMIT, parallel runs HARNESS_BOMBADIL_PARALLELISM), and Quest uploads are not part of a HAR run`);
}

// The app under test: the slot's app, or a page of it. Never a shared environment.
const isLocal = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(u);
const urlSetting = env.HARNESS_BOMBADIL_URL || '';
let origin = env.BASE_URL;
if (urlSetting.startsWith('/')) origin = env.BASE_URL.replace(/\/+$/, '') + urlSetting;
else if (urlSetting) {
  if (!isLocal(urlSetting)) fail(`HARNESS_BOMBADIL_URL ${urlSetting} is not on this machine. The stage only tests the slot's app: give a path such as /app, or http://localhost:<port>`);
  origin = urlSetting;
}
scope.url = origin;

// The spec: HARNESS_BOMBADIL_SPEC, else the usual places, else Bombadil's built-in properties.
const SPEC_PLACES = ['bombadil/spec.ts', 'bombadil/specification.ts', 'bombadil/spec.js', 'bombadil/specification.js'];
let spec = '';
if (env.HARNESS_BOMBADIL_SPEC) {
  spec = path.resolve(env.WORK_DIR, env.HARNESS_BOMBADIL_SPEC);
  if (!fs.existsSync(spec) || !fs.statSync(spec).isFile()) fail(`HARNESS_BOMBADIL_SPEC ${env.HARNESS_BOMBADIL_SPEC} is not a file in the work dir`);
} else {
  const found = SPEC_PLACES.find((p) => fs.existsSync(path.join(env.WORK_DIR, p)));
  if (found) spec = path.join(env.WORK_DIR, found);
}
scope.spec = spec ? path.relative(env.WORK_DIR, spec) : 'built-in properties';

// ── Bombadil ─────────────────────────────────────────────────────────────────
// The repo's own install (the version its CI runs), else the version it pins in
// package.json, HARNESS_BOMBADIL_VERSION or the stage's pinned one, installed once
// into the user cache with npm. The repo's node_modules is never touched.
const versionOf = (bin) => {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 30000 });
  return ((/bombadil (\d+\.\d+\.\d+)/.exec(`${r.stdout || ''}${r.stderr || ''}`)) || [])[1];
};
const platform = `${os.platform()}-${os.arch()}`;
if (!['linux-x64', 'linux-arm64', 'darwin-arm64'].includes(platform)) fail(`Bombadil ships no binary for ${platform}: it runs on Linux (x64 or arm64) and Apple Silicon macOS`);
// A spec often has its own package.json beside it (bombadil/package.json): look
// there first, then in each folder up to the work dir.
const folders = [];
for (let d = spec ? path.dirname(spec) : env.WORK_DIR; ; d = path.dirname(d)) {
  folders.push(d);
  if (d === env.WORK_DIR || !d.startsWith(env.WORK_DIR + path.sep)) break;
}
if (folders[folders.length - 1] !== env.WORK_DIR) folders.push(env.WORK_DIR);
const pinOf = (d) => {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
    return ((/^\d+\.\d+\.\d+$/.exec((p.devDependencies || {})['@antithesishq/bombadil'] || (p.dependencies || {})['@antithesishq/bombadil'] || '')) || [])[0] || '';
  } catch { return ''; }
};
const local = folders.map((d) => path.join(d, 'node_modules', '.bin', 'bombadil')).find((b) => fs.existsSync(b));
const pinFolder = folders.find(pinOf);
const pinned = pinFolder ? pinOf(pinFolder) : '';
let bombadil = '';
if (!env.HARNESS_BOMBADIL_VERSION && local && versionOf(local)) {
  bombadil = local;
  scope.bombadil_from = path.relative(env.WORK_DIR, path.dirname(path.dirname(local))) || 'node_modules';
} else {
  const version = (env.HARNESS_BOMBADIL_VERSION || pinned || env.PINNED_VERSION).replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`HARNESS_BOMBADIL_VERSION must be a Bombadil release such as ${env.PINNED_VERSION} (got '${env.HARNESS_BOMBADIL_VERSION}')`);
  scope.bombadil_from = env.HARNESS_BOMBADIL_VERSION ? 'HARNESS_BOMBADIL_VERSION' : pinned ? path.relative(env.WORK_DIR, path.join(pinFolder, 'package.json')) : 'default';
  const dir = path.join(env.CACHE_ROOT, version);
  bombadil = path.join(dir, 'node_modules', '.bin', 'bombadil');
  if (!fs.existsSync(bombadil)) {
    log(`Installing @antithesishq/bombadil@${version} (about 50 MB) into ${dir}`);
    fs.mkdirSync(env.CACHE_ROOT, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(env.CACHE_ROOT, '.install.'));
    const r = spawnSync('npm', ['install', '--prefix', tmp, '--no-save', '--no-package-lock', '--no-audit', '--no-fund', '--ignore-scripts', `@antithesishq/bombadil@${version}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    fs.writeFileSync(path.join(art, 'install.log'), `$ npm install @antithesishq/bombadil@${version}\n${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}\n`);
    if (r.status !== 0 || !fs.existsSync(path.join(tmp, 'node_modules', '.bin', 'bombadil'))) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(r.error?.code === 'ENOENT' || r.status === 127
        ? `npm not found. The stage installs @antithesishq/bombadil@${version} with npm: install Node.js and npm, or add @antithesishq/bombadil to the repo's devDependencies and install it`
        : `could not install @antithesishq/bombadil@${version} with npm. Check the network, the npm registry and the version, see .har/artifacts/ui-properties/install.log`);
    }
    if (fs.existsSync(dir)) fs.rmSync(tmp, { recursive: true, force: true }); else fs.renameSync(tmp, dir);
  }
}
scope.bombadil_version = versionOf(bombadil);
if (!scope.bombadil_version) fail(`${bombadil} does not run (bombadil --version failed). Delete it and re-run`);
// 0.8.0 brought the trace files and trace command the stage reads violations from.
if (spawnSync(bombadil, ['trace', '--help']).status !== 0) fail(`Bombadil ${scope.bombadil_version} is older than 0.8.0, whose trace files the stage reads. Set HARNESS_BOMBADIL_VERSION=${env.PINNED_VERSION}, or upgrade the repo's @antithesishq/bombadil`);

// ── Run ──────────────────────────────────────────────────────────────────────
const appAnswers = () => spawnSync('curl', ['-s', '-o', '/dev/null', '-m', '5', origin]).status === 0;
if (!appAnswers()) fail(`the slot's app does not answer at ${origin}. Start it with har env launch ${env.AGENT_ID}, or set HARNESS_BOMBADIL_URL to the page to explore, see .har/stages/BOMBADIL.md`);

const tracesDir = path.join(art, 'traces');
const args = ['browser', 'fuzz', '--headless', '--swarm', '--exit-on-violation',
  '--parallelism', parallelism, '--time-limit-fuzz', timeLimit, '--time-limit-run', runLimit,
  '--output-path', path.join(tracesDir, 'run.bin'), '--output-path-overwrite',
  // GitHub-hosted and container Linux runners restrict the namespaces Chrome's sandbox needs.
  ...(os.platform() === 'linux' ? ['--no-sandbox'] : []),
  ...extra, origin, ...(spec ? [spec] : [])];
const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
scope.command = ['bombadil', ...args].map(quote).join(' ');
Object.assign(scope, { time_limit: timeLimit, parallelism: Number(parallelism), fail_on: failOn });
log(`exploring ${origin} for ${timeLimit}, ${parallelism} at a time, with ${scope.spec} (log: .har/artifacts/ui-properties/bombadil.log)`);
const fd = fs.openSync(RUN_LOG, 'w');
fs.writeSync(fd, `$ ${scope.command}\n`);
const r = spawnSync(bombadil, args, { cwd: env.WORK_DIR, stdio: ['ignore', fd, fd] });
fs.closeSync(fd);
const exit = r.status === null ? 1 : r.status;
// The live table repaints with escape codes: keep the plain lines.
const lines = fs.readFileSync(RUN_LOG, 'utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
const runs = Number(((/in (?:\d+ of )?(\d+) runs?!/.exec(lines.join('\n'))) || [])[1] || 0);
Object.assign(scope, { exit_code: exit, runs });

// ── Violations, read from the traces ─────────────────────────────────────────
const traces = fs.readdirSync(tracesDir).filter((f) => f.endsWith('.bin')).map((f) => path.join(tracesDir, f));
const KEYS = { 8: 'Backspace', 9: 'Tab', 13: 'Enter', 27: 'Escape', 32: 'Space', 33: 'Page Up', 34: 'Page Down', 35: 'End', 36: 'Home', 37: 'Left', 38: 'Up', 39: 'Right', 40: 'Down', 46: 'Delete' };
const describe = (a) => {
  if (!a) return 'the first page';
  const [kind, v] = Object.entries(a)[0] || [];
  const fp = v && v.fingerprint;
  const what = fp ? `<${fp.tag}>${fp.text_content ? ` "${String(fp.text_content).trim().slice(0, 40)}"` : fp.id ? ` #${fp.id}` : ''}` : '';
  if (kind === 'TypeText') return `typing ${JSON.stringify(v.text ?? '').slice(0, 40)}`;
  if (kind === 'PressKey') return `press ${KEYS[v.code] || `key ${v.code}`}`;
  return `${kind.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()}${what ? ` ${what}` : ''}`;
};
const valueText = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
const violations = [];
for (const t of traces) {
  const tr = spawnSync(bombadil, ['trace', t, '--json'], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  const states = (tr.stdout || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((s) => s && s.metadata);
  const at = states.findIndex((s) => (s.metadata.violations || []).length);
  if (at < 0) { fs.rmSync(t, { force: true }); continue; }
  for (const v of states[at].metadata.violations) {
    // The values the property saw when it broke: every snapshot in the violation.
    const snaps = [];
    const collect = (o) => { if (o && typeof o === 'object') for (const [k, x] of Object.entries(o)) { if (k === 'snapshots' && Array.isArray(x)) snaps.push(...x); else collect(x); } };
    collect(v.violation);
    const values = snaps.map((s) => s.value).filter((x) => x !== null && x !== undefined && !(Array.isArray(x) && !x.length));
    violations.push({
      property: v.name,
      value: values.length ? values.map((x) => (Array.isArray(x) ? x.map(valueText).join(' | ') : valueText(x))).join(' | ').replace(/\s+/g, ' ').slice(0, 400) : undefined,
      url: states[at].metadata.state?.url,
      after: describe(states[at].metadata.action),
      step: at,
      trace: rel(t),
      // Absolute paths: the trace is in the main checkout, the spec in the work dir.
      replay: `${quote(bombadil)} browser test ${quote(origin)} --headless --reproduce ${quote(t)}${spec ? ` ${quote(spec)}` : ''}`,
      inspect: `${quote(bombadil)} browser inspect ${quote(t)}`,
      steps: states.slice(Math.max(0, at - 9), at + 1).map((s) => describe(s.metadata.action)),
    });
  }
}

const fmt = (v) => `${v.property}${v.value ? `: ${v.value.slice(0, 200)}` : ''} (on ${v.url || origin}, after ${v.after}, step ${v.step})`;
if (exit === 2 || violations.length) {
  // Exit 2 is also how Bombadil rejects its arguments: show its own error line.
  const argError = lines.find((l) => /^error:/.test(l));
  if (!violations.length) fail(argError ? `Bombadil refused its arguments: ${argError.slice(0, 300)}. Check HARNESS_BOMBADIL_ARGS` : `Bombadil reported a violation (exit 2) but no trace holds one, see .har/artifacts/ui-properties/bombadil.log`);
  const names = [...new Set(violations.map((v) => v.property))];
  const head = `Bombadil broke ${names.length} propert${names.length === 1 ? 'y' : 'ies'} exploring ${origin}: ${[...new Map(violations.map((v) => [`${v.property}|${v.value}`, v])).values()].slice(0, 3).map(fmt).join('; ')}. Each violation's replay command in the result reruns it`;
  if (failOn === 'never') {
    notes.push(`HARNESS_BOMBADIL_FAIL_ON=never: ${head}`);
    done({ status: 'pass', reason: `Bombadil found ${violations.length} violation${violations.length === 1 ? '' : 's'}, which HARNESS_BOMBADIL_FAIL_ON=never lets pass: ${names.join(', ')}`, violations });
  }
  done({ status: 'fail', reason: head, violations });
}
if (exit === 0) {
  done({ status: 'pass', reason: `Bombadil explored ${origin} for ${timeLimit} in ${runs} run${runs === 1 ? '' : 's'} (${parallelism} at a time) and broke none of ${spec ? `the properties in ${scope.spec}` : 'its built-in properties'}. A pass means none was found in that time` });
}
// Any other exit is an error: say why.
const text = lines.join('\n');
// Fuzz sums up errored runs as "N runs errored:" plus one line per error; Bombadil's
// own timestamped log lines are noise here.
const erroredAt = lines.findIndex((l) => /runs? errored:$/.test(l));
const errorLines = (erroredAt >= 0 ? lines.slice(erroredAt, erroredAt + 2)
  : lines.filter((l) => /^(Error|error)\b|^runs? [\d,]+.*: |failed|panicked/.test(l) && !/^Worker\s|^\[\d{4}-/.test(l)).slice(0, 6)).join(' ').slice(0, 700);
let why = errorLines || lines.slice(-3).join(' | ').slice(0, 400) || `exit ${exit}`;
if (/ended before evaluating any state/.test(text)) why = `the time limit ran out before Bombadil saw a page. Chrome can take several seconds to start the first time on a machine: raise HARNESS_BOMBADIL_TIME_LIMIT. ${why}`;
else if (/no actions available/.test(text)) why = `the page offered nothing to click, type or scroll (no actions available). Check ${origin} shows the app, or set HARNESS_BOMBADIL_URL to a page that does. ${why}`;
else if (/could not find|no (chrome|chromium)|failed to (launch|spawn)|DevTools listening|Session initialization failed/i.test(text)) why = `Chrome did not start: install Chrome or Chromium, or point CHROME at it. ${why}`;
else if (spec && /\.(ts|js):\d+|SyntaxError|TypeError|ReferenceError|Cannot find module|specification/i.test(text)) why = `the spec ${scope.spec} did not load, or threw while running. ${why}`;
fail(`Bombadil stopped with an error (exit ${exit}): ${why}. See .har/artifacts/ui-properties/bombadil.log`);
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "ui-properties failed, see $ARTIFACT_DIR/report.json and $ARTIFACT_DIR/bombadil.log"
  exit 1
fi
log "Done"
exit 0
