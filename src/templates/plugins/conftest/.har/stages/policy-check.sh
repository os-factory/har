#!/usr/bin/env bash
# Conftest policy check for an agent slot.
# Runs `conftest test` on the files the repo's CI checks, with its Rego
# policies, options and Conftest version, and writes a JSON results report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/policy-check.sh <agent-id>
#
# Prerequisite: conftest on PATH (or HARNESS_CONFTEST_BIN) at
# HARNESS_CONFTEST_VERSION, or network access once: the stage then downloads
# that release into ~/.cache/har/conftest and checks its SHA-256 against the
# release's checksums.txt (or HARNESS_CONFTEST_SHA256).
# The files come from HARNESS_CONFTEST_FILES and the options from
# HARNESS_CONFTEST_ARGS, copied from CI. See: ./.har/stages/CONFTEST.md.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: policy-check.sh <agent-id>}}"
DEFAULT_VERSION="0.71.1"
VERSION="${HARNESS_CONFTEST_VERSION:-$DEFAULT_VERSION}"
VERSION="${VERSION#v}"
SHA256="${HARNESS_CONFTEST_SHA256:-}"
CONFTEST_BIN="${HARNESS_CONFTEST_BIN:-}"
FILES_SET="${HARNESS_CONFTEST_FILES:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/conftest"
# Split like a shell does, so the quotes CI commands use (--ignore '.*/vendor/.*')
# group words and are not part of them, and no glob expands. xargs reads the quotes.
ARGS_LINES="$(printf '%s' "${HARNESS_CONFTEST_ARGS:-}" | xargs printf '%s\n' 2>/dev/null)" ||
  { echo "Error: HARNESS_CONFTEST_ARGS has an unmatched quote (got '${HARNESS_CONFTEST_ARGS:-}')." >&2; exit 1; }

log() { echo "==> [policy-check agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_CONFTEST_VERSION must be a release number such as $DEFAULT_VERSION (got '${HARNESS_CONFTEST_VERSION:-}')."
[ -z "$SHA256" ] || [[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] ||
  die "HARNESS_CONFTEST_SHA256 must be the 64-character SHA-256 of the conftest release file for this machine (got '$SHA256')."
[ -n "${FILES_SET// /}" ] ||
  die "HARNESS_CONFTEST_FILES is not set. Copy the files, folders or globs the repo's CI passes to conftest test, see .har/stages/CONFTEST.md."

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Files, expanded in the work dir as CI's shell does (unmatched globs drop) ─
FILES_LINES=""
UNMATCHED=""
set -f
for pattern in $FILES_SET; do
  case "$pattern" in
    /*|..|../*|*/../*|*/..) die "HARNESS_CONFTEST_FILES entry '$pattern' must be inside the repo." ;;
    *'**'*) die "HARNESS_CONFTEST_FILES entry '$pattern' uses **, which the stage's shell (bash 3.2) does not expand: name the folder instead, conftest checks folders recursively." ;;
  esac
  set +f
  matched=0
  while IFS= read -r m; do
    if [ -n "$m" ]; then FILES_LINES="$FILES_LINES$m"$'\n'; matched=1; fi
  done < <(cd "$WORK_DIR" && shopt -s nullglob && for f in $pattern; do [ -e "$f" ] && printf '%s\n' "$f"; done)
  set -f
  if [ "$matched" = 0 ]; then UNMATCHED="$UNMATCHED$pattern"$'\n'; fi
done
set +f

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/policy-check"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/conftest.log"
rm -f "$REPORT_PATH" "$RUN_LOG"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" \
VERSION="$VERSION" VERSION_SET="${HARNESS_CONFTEST_VERSION:-}" SHA256="$SHA256" CONFTEST_BIN="$CONFTEST_BIN" \
CACHE_DIR="$CACHE_DIR" FILES_LINES="$FILES_LINES" UNMATCHED="$UNMATCHED" ARGS_LINES="$ARGS_LINES" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const env = process.env;
const lines = (s) => (s || '').split('\n').filter(Boolean);
const log = (m) => process.stderr.write(`==> [policy-check agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const version = env.VERSION;
const versionFrom = env.VERSION_SET ? 'HARNESS_CONFTEST_VERSION' : 'default';
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'policy-check', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/policy-check', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, version, version_from: versionFrom, ...extra }); process.exit(1); };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 << 20, ...opts });

// ── Options as CI passes them; the stage sets the output format itself ───────
const args = [];
const ignored = [];
const raw = lines(env.ARGS_LINES);
for (let i = 0; i < raw.length; i++) {
  const a = raw[i];
  if (a === 'test' && i === 0) continue;
  if (a === 'verify' || a === 'pull' || a === 'push' || a === 'parse' || a === 'fmt') {
    fail(`HARNESS_CONFTEST_ARGS cannot run conftest ${a}: the stage runs conftest test, so copy only that step's options`);
  }
  if (a === '-o' || a === '--output') { ignored.push(`${a} ${raw[i + 1] || ''}`.trim()); i++; continue; }
  if (/^(-o.+|--output=.*)$/.test(a)) { ignored.push(a); continue; }
  if (a === '--quiet' || a === '--no-color' || a === '--github-hide-passed' || a === '--junit-hide-message') { ignored.push(a); continue; }
  args.push(a);
}
const noFail = args.includes('--no-fail');
const failOnWarn = args.includes('--fail-on-warn');

const files = lines(env.FILES_LINES);
const unmatched = lines(env.UNMATCHED);
const base = { version, version_from: versionFrom, files: files.length };
if (!files.length) {
  summary({
    status: 'pass', ...base, binary: undefined, total_ms: Date.now() - start, files_checked: 0, failures_count: 0, warnings_count: 0,
    note: `no file matches HARNESS_CONFTEST_FILES (${unmatched.join(' ')}), nothing to check`,
  });
  process.exit(0);
}

// ── Conftest binary at the CI version ────────────────────────────────────────
const versionOf = (cmd) => {
  const r = run(cmd, ['--version'], { timeout: 60000 });
  const m = ((r.stdout || '') + (r.stderr || '')).match(/Conftest:\s*v?(\d+\.\d+\.\d+)/);
  if (r.status === 0 && m) return m[1];
  if (!(r.error && r.error.code === 'ENOENT' && cmd === 'conftest' && !env.CONFTEST_BIN)) {
    log(`${cmd} --version failed: ${(r.error ? r.error.message : ((r.stderr || r.stdout || '').trim().split('\n')[0]) || `exit ${r.status}`).slice(0, 300)}`);
  }
  return '';
};
let bin = '';
let binFrom = '';
for (const c of env.CONFTEST_BIN ? [env.CONFTEST_BIN] : ['conftest']) {
  const v = versionOf(c);
  if (v && v !== version) log(`${c} is Conftest ${v}, not ${version} (${versionFrom}): using the release download`);
  if (v === version) { bin = c; binFrom = c === 'conftest' ? 'PATH' : 'HARNESS_CONFTEST_BIN'; }
}
if (!bin) {
  const plat = { 'darwin/arm64': 'Darwin_arm64', 'darwin/x64': 'Darwin_x86_64', 'linux/x64': 'Linux_x86_64', 'linux/arm64': 'Linux_arm64' }[`${process.platform}/${process.arch}`];
  if (!plat) fail(`no Conftest release file for ${process.platform}/${process.arch}: install conftest ${version} and set HARNESS_CONFTEST_BIN`);
  const name = `conftest_${version}_${plat}.tar.gz`;
  const dir = path.join(env.CACHE_DIR, version);
  bin = path.join(dir, 'conftest');
  binFrom = 'download';
  if (!fs.existsSync(bin)) {
    // The SHA-256 the release's checksums.txt lists for the archive, unless the
    // repo pins one. Release download URLs, unlike the GitHub API, have no rate limit.
    const rel = `https://github.com/open-policy-agent/conftest/releases/download/v${version}`;
    let want = env.SHA256;
    if (!want) {
      const sums = run('curl', ['-fsSL', '--retry', '2', `${rel}/checksums.txt`], { cwd: undefined });
      if (sums.status !== 0) {
        fail(`could not read Conftest release v${version} from GitHub (is it a release, and is the network up?). Or install conftest ${version} and set HARNESS_CONFTEST_BIN`);
      }
      const line = (sums.stdout || '').split('\n').find((l) => l.trim().split(/\s+/)[1] === name);
      want = line ? line.trim().split(/\s+/)[0] : '';
      if (!/^[0-9a-f]{64}$/.test(want)) fail(`Conftest v${version}'s checksums.txt lists no ${name}: set HARNESS_CONFTEST_SHA256 to the file's checksum`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(dir, '.download.'));
    const tgz = path.join(tmp, name);
    log(`Downloading Conftest ${version} (${name}) into ${dir} (once)`);
    const d = run('curl', ['-fsSL', '--retry', '2', '-o', tgz, `${rel}/${name}`], { cwd: undefined });
    if (d.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(env.SHA256 ? `could not read Conftest release v${version} from GitHub (${rel}/${name}). Or install conftest ${version} and set HARNESS_CONFTEST_BIN` : `could not download ${rel}/${name}`);
    }
    const got = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
    if (got !== want) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(`Conftest ${version} download failed its SHA-256 check (got ${got}, ${env.SHA256 ? 'HARNESS_CONFTEST_SHA256 is' : 'checksums.txt lists'} ${want})`);
    }
    const x = run('tar', ['-xzf', tgz, '-C', tmp, 'conftest'], { cwd: undefined });
    if (x.status !== 0) { fs.rmSync(tmp, { recursive: true, force: true }); fail(`could not unpack ${name}: ${(x.stderr || '').trim()}`); }
    fs.renameSync(path.join(tmp, 'conftest'), bin);
    fs.rmSync(tmp, { recursive: true, force: true });
  } else if (env.SHA256) {
    log(`HARNESS_CONFTEST_SHA256 is checked on download; ${bin} was downloaded before, delete ${dir} to check it again`);
  }
  const v = versionOf(bin);
  if (v !== version) fail(`${bin} reports Conftest '${v}', not ${version}: delete ${dir} and re-run`);
}
base.binary = binFrom;

// ── Check ─────────────────────────────────────────────────────────────────────
// Conftest's exit code decides, as in CI: 0 passes (warnings too, unless
// --fail-on-warn), 1 or 2 fails, and a run with no JSON report is a tool error.
const cmd = ['test', ...args, '--no-color', '-o', 'json', ...files];
log(`conftest ${version} (${binFrom}) on ${files.length} file(s)${args.length ? ', options: ' + args.join(' ') : ''}`);
const r = run(bin, cmd);
fs.writeFileSync(env.RUN_LOG, `$ conftest ${cmd.join(' ')}\n(exit ${r.status})\n` + (r.stderr || '') + (r.error ? String(r.error) + '\n' : ''));
let results = null;
try { const p = JSON.parse(r.stdout); if (Array.isArray(p)) results = p; } catch { /* not JSON: tool error */ }
if (results) fs.writeFileSync(env.REPORT_PATH, JSON.stringify(results, null, 2) + '\n');
if (r.status === null) fail(`conftest did not finish (${r.error || r.signal}), see .har/artifacts/policy-check/conftest.log`, base);
if (!results) {
  const why = (r.stderr || '').trim().split('\n').filter(Boolean).slice(0, 4).join(' ').replace(/^Error:\s*/, '').slice(0, 500);
  fail(`conftest exited ${r.status} without results${why ? ': ' + why : ''}, see .har/artifacts/policy-check/conftest.log`, base);
}

const flat = (k) => results.flatMap((f) => (f[k] || []).map((x) => ({
  file: f.filename, namespace: f.namespace, message: String(x.msg || '').replace(/\s+/g, ' ').slice(0, 300),
  rule: x.metadata && x.metadata.query, ...(x.metadata && x.metadata.details ? { details: x.metadata.details } : {}),
})));
const failures = flat('failures');
const warnings = flat('warnings');
const exceptions = flat('exceptions');
const failed = r.status !== 0;
const reason = failed
  ? [failures.length && `${failures.length} policy failure${failures.length === 1 ? '' : 's'}`,
     failOnWarn && warnings.length && `${warnings.length} warning${warnings.length === 1 ? '' : 's'} (--fail-on-warn)`].filter(Boolean).join(' and ') || `conftest exited ${r.status}`
  : undefined;
const notes = [];
if (unmatched.length) notes.push(`no file matches ${unmatched.join(', ')} in HARNESS_CONFTEST_FILES`);
if (ignored.length) notes.push(`output options ignored (the stage writes JSON): ${ignored.join(' ')}`);
if (noFail && failures.length) notes.push(`--no-fail: ${failures.length} policy failure${failures.length === 1 ? '' : 's'} reported without failing, as in CI`);
summary({
  status: failed ? 'fail' : 'pass',
  ...base,
  options: args.length ? args : undefined,
  total_ms: Date.now() - start,
  files_checked: new Set(results.map((f) => f.filename)).size,
  successes_count: results.reduce((n, f) => n + (f.successes || 0), 0),
  failures_count: failures.length,
  warnings_count: warnings.length,
  exceptions_count: exceptions.length || undefined,
  reason,
  failures: failures.slice(0, 50),
  warnings: warnings.length ? warnings.slice(0, 50) : undefined,
  note: notes.length ? notes.join('; ') : undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "policy-check failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
