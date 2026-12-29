#!/usr/bin/env bash
# TFLint check for an agent slot.
# Runs TFLint on the slot's Terraform folders with the repo's .tflint.hcl,
# rulesets and options, and fails where the repo's CI fails.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/terraform-lint.sh <agent-id>
#
# Prerequisite: tflint on PATH (or HARNESS_TFLINT_BIN) at HARNESS_TFLINT_VERSION,
# or network access once: the stage then downloads that release into
# ~/.cache/har/tflint and checks its SHA-256 against the release's
# checksums.txt (or HARNESS_TFLINT_SHA256). tflint --init downloads the
# rulesets the repo's .tflint.hcl declares.
# See: ./.har/stages/TFLINT.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: terraform-lint.sh <agent-id>}}"
DEFAULT_VERSION="0.66.0"
VERSION="${HARNESS_TFLINT_VERSION:-$DEFAULT_VERSION}"
VERSION="${VERSION#v}"
SHA256="${HARNESS_TFLINT_SHA256:-}"
TFLINT_BIN="${HARNESS_TFLINT_BIN:-}"
DIRS="${HARNESS_TFLINT_DIRS:-.}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/tflint"
# Split like a shell does, so quotes in a CI command group words. xargs reads them.
ARGS_LINES="$(printf '%s' "${HARNESS_TFLINT_ARGS:-}" | xargs printf '%s\n' 2>/dev/null)" ||
  { echo "Error: HARNESS_TFLINT_ARGS has an unmatched quote (got '${HARNESS_TFLINT_ARGS:-}')." >&2; exit 1; }

log() { echo "==> [terraform-lint agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_TFLINT_VERSION must be a release number such as $DEFAULT_VERSION (got '${HARNESS_TFLINT_VERSION:-}')."
[ -z "$SHA256" ] || [[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] ||
  die "HARNESS_TFLINT_SHA256 must be the 64-character SHA-256 of the tflint release zip for this machine (got '$SHA256')."
for d in $DIRS; do
  case "$d" in
    /*|..|../*|*/../*|*/..) die "HARNESS_TFLINT_DIRS entry '$d' must be a folder inside the repo." ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/terraform-lint"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/tflint.log"
rm -f "$REPORT_PATH" "$RUN_LOG"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" \
VERSION="$VERSION" VERSION_SET="${HARNESS_TFLINT_VERSION:-}" SHA256="$SHA256" TFLINT_BIN="$TFLINT_BIN" CACHE_DIR="$CACHE_DIR" \
DIRS="$DIRS" ARGS_LINES="$ARGS_LINES" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const env = process.env;
const log = (m) => process.stderr.write(`==> [terraform-lint agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const version = env.VERSION;
const versionFrom = env.VERSION_SET ? 'HARNESS_TFLINT_VERSION' : 'default';
// CI often passes --config "$GITHUB_WORKSPACE/.tflint.hcl" so one config holds
// in every folder of a recursive run. Both names mean the slot's work dir here.
const args = (env.ARGS_LINES || '').split('\n').filter(Boolean)
  .map((a) => a.replace(/\$\{?(?:GITHUB_WORKSPACE|WORK_DIR)\}?/g, env.WORK_DIR));
const dirs = env.DIRS.split(/\s+/).filter(Boolean);
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'terraform-lint', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/terraform-lint', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, version, version_from: versionFrom, ...extra }); process.exit(1); };
const run = (cmd, a, opts = {}) => spawnSync(cmd, a, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 << 20, ...opts });

const refused = /^(--format|--fix|--force|--init|--langserver|--chdir|--color|--no-color|--version|--help)(=|$)|^-[fvh]/;
for (const a of args) {
  if (refused.test(a)) {
    fail(`HARNESS_TFLINT_ARGS cannot set ${a}: the stage sets the output format and folders itself, runs --init, and fails where TFLint's exit code says (folders go in HARNESS_TFLINT_DIRS)`);
  }
}

// ── tflint binary at the CI version ──────────────────────────────────────────
const versionOf = (cmd) => {
  const r = run(cmd, ['--version'], { timeout: 60000 });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  const m = /TFLint version (\d+\.\d+\.\d+)\b/.exec(out);
  if (r.status === 0 && m) return m[1];
  if (!(r.error && r.error.code === 'ENOENT' && cmd === 'tflint' && !env.TFLINT_BIN)) {
    log(`${cmd} --version failed: ${(r.error ? r.error.message : out || `exit ${r.status}`).slice(0, 300)}`);
  }
  return '';
};
let bin = '';
let binFrom = '';
for (const c of env.TFLINT_BIN ? [env.TFLINT_BIN] : ['tflint']) {
  const v = versionOf(c);
  if (v && v !== version) log(`${c} is tflint ${v}, not ${version} (${versionFrom}): using the release download`);
  if (v === version) { bin = c; binFrom = c === 'tflint' ? 'PATH' : 'HARNESS_TFLINT_BIN'; }
}
if (!bin) {
  const plat = { 'darwin/arm64': 'darwin_arm64', 'darwin/x64': 'darwin_amd64', 'linux/x64': 'linux_amd64', 'linux/arm64': 'linux_arm64' }[`${process.platform}/${process.arch}`];
  if (!plat) fail(`no tflint release file for ${process.platform}/${process.arch}: install tflint ${version} and set HARNESS_TFLINT_BIN`);
  const name = `tflint_${plat}.zip`;
  const dir = path.join(env.CACHE_DIR, version);
  bin = path.join(dir, 'tflint');
  binFrom = 'download';
  const rel = `https://github.com/terraform-linters/tflint/releases/download/v${version}`;
  if (!fs.existsSync(bin)) {
    // The SHA-256 the release's checksums.txt lists for the zip, unless the repo
    // pins one. Release download URLs, unlike the GitHub API, have no rate limit.
    let want = env.SHA256;
    if (!want) {
      const sums = run('curl', ['-fsSL', '--retry', '2', `${rel}/checksums.txt`], { cwd: undefined });
      if (sums.status !== 0) {
        fail(`could not read tflint release v${version} from GitHub (is it a release, and is the network up?). Or install tflint ${version} and set HARNESS_TFLINT_BIN`);
      }
      const line = (sums.stdout || '').split('\n').find((l) => l.trim().split(/\s+/)[1] === name);
      want = line ? line.trim().split(/\s+/)[0] : '';
      if (!/^[0-9a-f]{64}$/.test(want)) fail(`tflint v${version}'s checksums.txt lists no ${name}: set HARNESS_TFLINT_SHA256 to the zip's checksum`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(dir, '.download-'));
    const zip = path.join(tmp, name);
    log(`Downloading tflint ${version} (${name}) into ${dir} (once)`);
    const d = run('curl', ['-fsSL', '--retry', '2', '-o', zip, `${rel}/${name}`], { cwd: undefined });
    if (d.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(env.SHA256 ? `could not read tflint release v${version} from GitHub (${rel}/${name}). Or install tflint ${version} and set HARNESS_TFLINT_BIN` : `could not download ${rel}/${name}`);
    }
    const got = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    if (got !== want) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(`tflint ${version} download failed its SHA-256 check (got ${got}, ${env.SHA256 ? 'HARNESS_TFLINT_SHA256 is' : 'checksums.txt lists'} ${want})`);
    }
    const u = run('unzip', ['-o', '-q', zip, 'tflint', '-d', tmp], { cwd: undefined });
    if (u.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(u.error && u.error.code === 'ENOENT' ? `unzip is not installed, and the tflint release is a zip: install unzip, or install tflint ${version} and set HARNESS_TFLINT_BIN` : `could not unzip ${name}: ${(u.stderr || '').trim().slice(0, 200)}`);
    }
    fs.chmodSync(path.join(tmp, 'tflint'), 0o755);
    fs.renameSync(path.join(tmp, 'tflint'), bin);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const v = versionOf(bin);
  if (v !== version) fail(`${bin} reports tflint '${v}', not ${version}: delete ${dir} and re-run`);
}

const base = { version, version_from: versionFrom, binary: binFrom, dirs, options: args.length ? args : undefined };
// Rulesets go to a HAR cache unless the repo or the machine names a plugin dir.
const plugEnv = { ...process.env, TFLINT_PLUGIN_DIR: env.TFLINT_PLUGIN_DIR || path.join(env.CACHE_DIR, 'plugins') };
const missing = dirs.filter((d) => !fs.existsSync(path.join(env.WORK_DIR, d)));
if (missing.length) fail(`HARNESS_TFLINT_DIRS names ${missing.join(', ')}, which is not a folder in the work dir`, base);

// ── tflint --init, then tflint per folder ────────────────────────────────────
// --init takes the same --config and --recursive, so it installs the rulesets
// the same config files declare. Exit 0: no issue at the failure severity.
// 2: issues at it. 1: an error (config, ruleset, Terraform syntax).
const initArgs = [];
args.forEach((a, i) => {
  if (a === '--recursive') initArgs.push(a);
  else if (/^(--config|-c)=/.test(a) || /^-c./.test(a)) initArgs.push(a);
  else if (a === '--config' || a === '-c') initArgs.push(a, args[i + 1]);
});
const logParts = [];
const issues = [];
const errors = [];
let failed = false;
for (const d of dirs) {
  const init = run(bin, [`--chdir=${d}`, '--init', ...initArgs], { env: plugEnv });
  logParts.push(`$ tflint --chdir=${d} --init ${initArgs.join(' ')}\n(exit ${init.status})\n${init.stdout || ''}${init.stderr || ''}`);
  if (init.status !== 0) {
    const why = ((init.stdout || '') + (init.stderr || '')).trim().split('\n').filter(Boolean).pop() || `exit ${init.status}`;
    fs.writeFileSync(env.RUN_LOG, logParts.join('\n'));
    fail(`tflint --init failed in ${d}: ${why.slice(0, 400)}${/rate limit/i.test(why) ? ' (set GITHUB_TOKEN to raise GitHub\'s limit)' : ''}, see .har/artifacts/terraform-lint/tflint.log`, base);
  }
  const a = [`--chdir=${d}`, '--format=json', ...args];
  log(`tflint ${a.join(' ')}`);
  const r = run(bin, a, { env: plugEnv });
  logParts.push(`$ tflint ${a.join(' ')}\n(exit ${r.status})\n${r.stderr || ''}${r.stdout || ''}`);
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
  if (![0, 1, 2].includes(r.status) || !out) {
    fs.writeFileSync(env.RUN_LOG, logParts.join('\n'));
    fail(`tflint exited ${r.status} in ${d} without a JSON result: ${((r.stderr || '').trim().split('\n').pop() || '').slice(0, 300)}`, base);
  }
  for (const i of out.issues || []) {
    issues.push({ rule: i.rule.name, severity: i.rule.severity === 'info' ? 'notice' : i.rule.severity,
      message: i.message, file: i.range && i.range.filename, line: i.range && i.range.start && i.range.start.line });
  }
  for (const e of out.errors || []) {
    errors.push({ dir: d, message: [e.summary, e.message].filter(Boolean).join(': ').trim(),
      file: e.range && e.range.filename, line: e.range && e.range.start && e.range.start.line });
  }
  if (r.status === 1) break;
  if (r.status === 2) failed = true;
}
fs.writeFileSync(env.RUN_LOG, logParts.join('\n'));
fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ issues, errors }, null, 2) + '\n');
if (errors.length) {
  const e = errors[0];
  fail(`tflint could not check ${e.dir}: ${e.message.split('\n')[0].slice(0, 400)}${e.file ? ` (${e.file}${e.line ? ':' + e.line : ''})` : ''}`, { ...base, errors: errors.slice(0, 20) });
}
const bySev = {};
for (const i of issues) bySev[i.severity] = (bySev[i.severity] || 0) + 1;
const order = { error: 0, warning: 1, notice: 2 };
issues.sort((x, y) => (order[x.severity] ?? 9) - (order[y.severity] ?? 9) || String(x.file).localeCompare(String(y.file)) || (x.line || 0) - (y.line || 0));
// TFLint fails on every issue unless --minimum-failure-severity says otherwise.
const minArg = args.map((a, i) => (a === '--minimum-failure-severity' ? args[i + 1] : (/^--minimum-failure-severity=(.*)$/.exec(a) || [])[1])).filter(Boolean).pop();
const minSev = minArg === 'error' ? 0 : minArg === 'warning' ? 1 : 2;
const reasonOf = () => {
  const at = issues.filter((i) => (order[i.severity] ?? 9) <= minSev);
  const counts = {};
  for (const i of at) counts[i.severity] = (counts[i.severity] || 0) + 1;
  return `${at.length} issue${at.length === 1 ? '' : 's'} at ${['error', 'warning', 'notice'][minSev]} severity or above (${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ')})`;
};
summary({
  status: failed ? 'fail' : 'pass',
  ...base,
  total_ms: Date.now() - start,
  issues_count: issues.length,
  issues_by_severity: bySev,
  reason: failed ? reasonOf() : undefined,
  issues: issues.length ? issues.slice(0, 50) : undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "terraform-lint failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
