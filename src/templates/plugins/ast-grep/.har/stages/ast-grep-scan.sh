#!/usr/bin/env bash
# ast-grep check for an agent slot.
# Runs `ast-grep scan` with the repo's sgconfig.yml rules on the slot's work
# dir, the way the repo's CI runs it, and fails when a rule at error severity
# matches. HARNESS_AST_GREP_TEST=1 runs the rules' own tests (`ast-grep test`)
# first, as CI does when it runs them.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/ast-grep-scan.sh <agent-id>
#
# Prerequisite: ast-grep on PATH (or HARNESS_AST_GREP_BIN) at
# HARNESS_AST_GREP_VERSION, or network access once: the stage then downloads
# that version's binary package from the npm registry into
# ~/.cache/har/ast-grep and checks it against the SHA-512 the registry
# publishes for it.
# See: ./.har/stages/AST-GREP.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: ast-grep-scan.sh <agent-id>}}"
DEFAULT_VERSION="0.51.4"
VERSION="${HARNESS_AST_GREP_VERSION:-$DEFAULT_VERSION}"
VERSION="${VERSION#v}"
AST_GREP_BIN="${HARNESS_AST_GREP_BIN:-}"
RUN_TEST="${HARNESS_AST_GREP_TEST:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/ast-grep"
# Split like a shell does, so quotes in a CI command group words. xargs reads them.
ARGS_LINES="$(printf '%s' "${HARNESS_AST_GREP_ARGS:-}" | xargs printf '%s\n' 2>/dev/null)" ||
  { echo "Error: HARNESS_AST_GREP_ARGS has an unmatched quote (got '${HARNESS_AST_GREP_ARGS:-}')." >&2; exit 1; }

log() { echo "==> [ast-grep-scan agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_AST_GREP_VERSION must be a release number such as $DEFAULT_VERSION (got '${HARNESS_AST_GREP_VERSION:-}')."
case "$RUN_TEST" in ''|0|1|true|false) ;; *) die "HARNESS_AST_GREP_TEST takes 1 or 0 (got '$RUN_TEST')." ;; esac

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/ast-grep-scan"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/ast-grep.log"
rm -f "$REPORT_PATH" "$RUN_LOG"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" \
VERSION="$VERSION" VERSION_SET="${HARNESS_AST_GREP_VERSION:-}" AST_GREP_BIN="$AST_GREP_BIN" CACHE_DIR="$CACHE_DIR" \
RUN_TEST="$RUN_TEST" ARGS_LINES="$ARGS_LINES" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const env = process.env;
const log = (m) => process.stderr.write(`==> [ast-grep-scan agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const version = env.VERSION;
const versionFrom = env.VERSION_SET ? 'HARNESS_AST_GREP_VERSION' : 'default';
const args = (env.ARGS_LINES || '').split('\n').filter(Boolean);
const runTest = env.RUN_TEST === '1' || env.RUN_TEST === 'true';
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'ast-grep-scan', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/ast-grep-scan', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, version, version_from: versionFrom, ...extra }); process.exit(1); };
const run = (cmd, a, opts = {}) => spawnSync(cmd, a, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 512 << 20, ...opts });
const lastLine = (r) => ((r.stderr || '').split('\n').map((l) => l.trim()).filter((l) => l && !/^(Help|See also):/.test(l))[0]
  || (r.error ? String(r.error) : `exit ${r.status}`)).slice(0, 400);

// Scan options and paths in the work dir. The stage sets the output itself.
if (/^(scan|test|run|new|lsp|completions)$/.test(args[0] || '')) {
  fail(`HARNESS_AST_GREP_ARGS starts with '${args[0]}': the stage runs ast-grep scan itself, so give only its options and paths`);
}
for (const a of args) {
  if (/^(--json|--format|--report-style|-i|--interactive|-U|--update-all|--stdin|--files-with-matches|--help|-h|--version|-V)(=|$)/.test(a)) {
    fail(`HARNESS_AST_GREP_ARGS cannot set ${a}: the stage sets the output format itself and never rewrites files`);
  }
  if (/^\//.test(a) || /(^|\/)\.\.(\/|$)/.test(a)) fail(`HARNESS_AST_GREP_ARGS path '${a}' must be inside the repo`);
}
const configArgs = [];
args.forEach((a, i) => {
  if (a === '-c' || a === '--config') configArgs.push(a, args[i + 1] || '');
  else if (/^(--config|-c)=/.test(a)) configArgs.push(a);
});

// ── ast-grep binary at the CI version ────────────────────────────────────────
const versionOf = (cmd) => {
  const r = run(cmd, ['--version'], { timeout: 60000 });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  const m = /ast-grep v?(\d+\.\d+\.\d+)\b/.exec(out);
  if (r.status === 0 && m) return m[1];
  if (!(r.error && r.error.code === 'ENOENT' && cmd === 'ast-grep' && !env.AST_GREP_BIN)) {
    log(`${cmd} --version failed: ${(r.error ? r.error.message : out || `exit ${r.status}`).slice(0, 300)}`);
  }
  return '';
};
let bin = '';
let binFrom = '';
for (const c of env.AST_GREP_BIN ? [env.AST_GREP_BIN] : ['ast-grep']) {
  const v = versionOf(c);
  if (v && v !== version) log(`${c} is ast-grep ${v}, not ${version} (${versionFrom}): using the npm download`);
  if (v === version) { bin = c; binFrom = c === 'ast-grep' ? 'PATH' : 'HARNESS_AST_GREP_BIN'; }
}
if (!bin) {
  // ast-grep's GitHub releases list no checksums, and its npm packages carry
  // the same binaries with a SHA-512 the registry publishes (no API rate limit).
  const libc = process.platform === 'linux' ? (fs.existsSync('/etc/alpine-release') ? '-musl' : '-gnu') : '';
  const plat = { 'darwin/arm64': 'darwin-arm64', 'darwin/x64': 'darwin-x64', 'linux/x64': `linux-x64${libc}`, 'linux/arm64': `linux-arm64${libc}` }[`${process.platform}/${process.arch}`];
  if (!plat) fail(`no ast-grep package for ${process.platform}/${process.arch}: install ast-grep ${version} and set HARNESS_AST_GREP_BIN`);
  const dir = path.join(env.CACHE_DIR, version);
  bin = path.join(dir, 'ast-grep');
  binFrom = 'download';
  if (!fs.existsSync(bin)) {
    const pkg = `@ast-grep/cli-${plat}`;
    const meta = run('curl', ['-fsSL', '--retry', '2', `https://registry.npmjs.org/${pkg}/${version}`], { cwd: undefined });
    let dist = null;
    try { dist = JSON.parse(meta.stdout).dist; } catch { /* no metadata */ }
    if (meta.status !== 0 || !dist) {
      fail(`could not read ${pkg}@${version} from the npm registry (is it an ast-grep version, and is the network up?). Or install ast-grep ${version} and set HARNESS_AST_GREP_BIN`);
    }
    const m = /^sha512-(.+)$/.exec(dist.integrity || '');
    if (!m || !/^https:\/\/registry\.npmjs\.org\//.test(dist.tarball || '')) fail(`the npm registry lists no SHA-512 or tarball for ${pkg}@${version}`);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(dir, '.download-'));
    const tgz = path.join(tmp, 'package.tgz');
    log(`Downloading ast-grep ${version} (${pkg}) into ${dir} (once)`);
    const d = run('curl', ['-fsSL', '--retry', '2', '-o', tgz, dist.tarball], { cwd: undefined });
    if (d.status !== 0) { fs.rmSync(tmp, { recursive: true, force: true }); fail(`could not download ${dist.tarball}`); }
    const got = crypto.createHash('sha512').update(fs.readFileSync(tgz)).digest('base64');
    if (got !== m[1]) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(`ast-grep ${version} download failed its SHA-512 check against the npm registry (got sha512-${got}, the registry lists ${dist.integrity})`);
    }
    const x = run('tar', ['-xzf', tgz, '-C', tmp, 'package/ast-grep'], { cwd: undefined });
    if (x.status !== 0) { fs.rmSync(tmp, { recursive: true, force: true }); fail(`could not unpack ${pkg}@${version}: ${(x.stderr || '').trim().slice(0, 200)}`); }
    fs.chmodSync(path.join(tmp, 'package/ast-grep'), 0o755);
    fs.renameSync(path.join(tmp, 'package/ast-grep'), bin);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const v = versionOf(bin);
  if (v !== version) fail(`${bin} reports ast-grep '${v}', not ${version}: delete ${dir} and re-run`);
}

const base = { version, version_from: versionFrom, binary: binFrom, options: args.length ? args : undefined };
const logParts = [];
const writeLog = () => fs.writeFileSync(env.RUN_LOG, logParts.join('\n'));

// ── ast-grep test (the rules' own tests), when CI runs it ────────────────────
let tests;
if (runTest) {
  const ta = ['test', ...configArgs];
  log(`ast-grep ${ta.join(' ')}`);
  const t = run(bin, ta);
  logParts.push(`$ ast-grep ${ta.join(' ')}\n(exit ${t.status})\n${t.stdout || ''}${t.stderr || ''}`);
  writeLog();
  // ast-grep colours its test report even when it isn't printing to a terminal.
  const plain = `${t.stdout || ''}${t.stderr || ''}`.replace(/\x1b\[[0-9;]*m/g, '');
  const m = /(\d+) passed; (\d+) failed;/.exec(plain);
  tests = m ? { passed: Number(m[1]), failed: Number(m[2]) } : undefined;
  const failing = [...plain.matchAll(/^FAIL (\S+)/gm)].map((x) => x[1]);
  if (t.status !== 0 && tests && tests.failed > 0) {
    summary({ status: 'fail', ...base, total_ms: Date.now() - start, tests: { ...tests, failing },
      reason: `ast-grep test: ${tests.failed} rule test${tests.failed === 1 ? '' : 's'} failed${failing.length ? ` (${failing.join(', ')})` : ''}: ${lastLine(t)}` });
    process.exit(1);
  }
  if (t.status !== 0) fail(`ast-grep test exited ${t.status}: ${lastLine(t)}, see .har/artifacts/ast-grep-scan/ast-grep.log`, base);
}

// ── ast-grep scan ────────────────────────────────────────────────────────────
// Exit 0: no error-severity match. 1: error-severity matches (JSON on stdout).
// Anything else, or exit 1 with no error match, is a tool error.
const a = ['scan', '--json=compact', ...args];
log(`ast-grep ${a.join(' ')}`);
const r = run(bin, a);
logParts.push(`$ ast-grep ${a.join(' ')}\n(exit ${r.status})\n${r.stderr || ''}${r.stdout || ''}`);
writeLog();
let out = null;
try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
const findings = Array.isArray(out) ? out.map((f) => ({
  rule: f.ruleId, severity: f.severity, message: f.message, note: f.note || undefined, file: f.file,
  line: f.range && f.range.start ? f.range.start.line + 1 : undefined,
  column: f.range && f.range.start ? f.range.start.column + 1 : undefined,
})) : [];
const errors = findings.filter((f) => f.severity === 'error');
if (![0, 1].includes(r.status) || !Array.isArray(out) || (r.status === 1 && !errors.length)) {
  fail(`ast-grep scan exited ${r.status} without error findings: ${lastLine(r)}, see .har/artifacts/ast-grep-scan/ast-grep.log`, { ...base, tests });
}
fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ tests, findings }, null, 2) + '\n');
const bySeverity = {};
for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
const errorFiles = new Set(errors.map((f) => f.file)).size;
const others = Object.entries(bySeverity).filter(([k]) => k !== 'error').map(([k, n]) => `${n} ${k}`);
// Errors first, so the 50 shown are the ones that fail the stage.
const shown = [...errors, ...findings.filter((f) => f.severity !== 'error')].slice(0, 50);
summary({
  status: r.status === 1 ? 'fail' : 'pass',
  ...base,
  tests,
  total_ms: Date.now() - start,
  findings_count: findings.length,
  findings_by_severity: bySeverity,
  reason: r.status === 1
    ? `${errors.length} error${errors.length === 1 ? '' : 's'} in ${errorFiles} file${errorFiles === 1 ? '' : 's'}${others.length ? ` (and ${others.join(', ')})` : ''}`
    : undefined,
  findings: shown.length ? shown : undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "ast-grep-scan failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
