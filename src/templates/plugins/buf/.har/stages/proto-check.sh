#!/usr/bin/env bash
# buf protobuf check for an agent slot.
# Runs buf lint, buf format and buf breaking on the slot's .proto files the way
# the repo's CI runs them. buf breaking compares the slot with the point where
# its branch left the base branch, in the repo's own git history.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/proto-check.sh <agent-id>
#
# Prerequisite: buf on PATH (or HARNESS_BUF_BIN) at HARNESS_BUF_VERSION, or
# network access once: the stage then downloads that release into
# ~/.cache/har/buf and checks its SHA-256 against the release's sha256.txt (or
# HARNESS_BUF_SHA256).
# See: ./.har/stages/BUF.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: proto-check.sh <agent-id>}}"
DEFAULT_VERSION="1.76.0"
VERSION="${HARNESS_BUF_VERSION:-$DEFAULT_VERSION}"
VERSION="${VERSION#v}"
SHA256="${HARNESS_BUF_SHA256:-}"
BUF_BIN="${HARNESS_BUF_BIN:-}"
INPUT="${HARNESS_BUF_INPUT:-.}"
CHECKS="${HARNESS_BUF_CHECKS:-lint format breaking}"
AGAINST="${HARNESS_BUF_AGAINST:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/buf"
# Split like a shell does, so quotes in a CI command group words. xargs reads them.
ARGS_LINES="$(printf '%s' "${HARNESS_BUF_ARGS:-}" | xargs printf '%s\n' 2>/dev/null)" ||
  { echo "Error: HARNESS_BUF_ARGS has an unmatched quote (got '${HARNESS_BUF_ARGS:-}')." >&2; exit 1; }

log() { echo "==> [proto-check agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_BUF_VERSION must be a release number such as $DEFAULT_VERSION (got '${HARNESS_BUF_VERSION:-}')."
[ -z "$SHA256" ] || [[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] ||
  die "HARNESS_BUF_SHA256 must be the 64-character SHA-256 of the buf release file for this machine (got '$SHA256')."
for c in $CHECKS; do
  case "$c" in
    lint|format|breaking) ;;
    *) die "HARNESS_BUF_CHECKS takes lint, format and breaking (got '$c')." ;;
  esac
done
[ -n "${CHECKS// /}" ] || die "HARNESS_BUF_CHECKS is empty: name at least one of lint, format and breaking."
case "$INPUT" in
  /*|..|../*|*/../*|*/..) die "HARNESS_BUF_INPUT '$INPUT' must be a folder inside the repo." ;;
esac

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
[ -d "$WORK_DIR/$INPUT" ] || die "HARNESS_BUF_INPUT '$INPUT' not found in the work dir."

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/proto-check"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/buf.log"
rm -f "$REPORT_PATH" "$RUN_LOG" "$ARTIFACT_DIR/format.diff"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" ARTIFACT_DIR="$ARTIFACT_DIR" \
VERSION="$VERSION" VERSION_SET="${HARNESS_BUF_VERSION:-}" SHA256="$SHA256" BUF_BIN="$BUF_BIN" CACHE_DIR="$CACHE_DIR" \
INPUT="$INPUT" CHECKS="$CHECKS" AGAINST="$AGAINST" ARGS_LINES="$ARGS_LINES" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawnSync } = require('child_process');
const env = process.env;
const log = (m) => process.stderr.write(`==> [proto-check agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const version = env.VERSION;
const versionFrom = env.VERSION_SET ? 'HARNESS_BUF_VERSION' : 'default';
const checks = env.CHECKS.split(/\s+/).filter(Boolean);
const args = (env.ARGS_LINES || '').split('\n').filter(Boolean);
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'proto-check', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/proto-check', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, version, version_from: versionFrom, ...extra }); process.exit(1); };
const run = (cmd, a, opts = {}) => spawnSync(cmd, a, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
const git = (...a) => run('git', a);

for (const a of args) {
  if (/^--(error-format|against|against-registry|exit-code|diff|write)(=|$)|^-[dw]$/.test(a)) {
    fail(`HARNESS_BUF_ARGS cannot set ${a}: the stage sets the output, the comparison and the format mode itself`);
  }
}

// ── buf binary at the CI version ─────────────────────────────────────────────
const versionOf = (cmd) => {
  const r = run(cmd, ['--version'], { timeout: 60000 });
  const out = ((r.stdout || '') + (r.stderr || '')).trim().split('\n').pop() || '';
  if (r.status === 0 && /^\d+\.\d+\.\d+$/.test(out)) return out;
  if (!(r.error && r.error.code === 'ENOENT' && cmd === 'buf' && !env.BUF_BIN)) {
    log(`${cmd} --version failed: ${(r.error ? r.error.message : out || `exit ${r.status}`).slice(0, 300)}`);
  }
  return '';
};
let bin = '';
let binFrom = '';
for (const c of env.BUF_BIN ? [env.BUF_BIN] : ['buf']) {
  const v = versionOf(c);
  if (v && v !== version) log(`${c} is buf ${v}, not ${version} (${versionFrom}): using the release download`);
  if (v === version) { bin = c; binFrom = c === 'buf' ? 'PATH' : 'HARNESS_BUF_BIN'; }
}
if (!bin) {
  const plat = { 'darwin/arm64': 'Darwin-arm64', 'darwin/x64': 'Darwin-x86_64', 'linux/x64': 'Linux-x86_64', 'linux/arm64': 'Linux-aarch64' }[`${process.platform}/${process.arch}`];
  if (!plat) fail(`no buf release file for ${process.platform}/${process.arch}: install buf ${version} and set HARNESS_BUF_BIN`);
  const name = `buf-${plat}`;
  const dir = path.join(env.CACHE_DIR, version);
  bin = path.join(dir, 'buf');
  binFrom = 'download';
  if (!fs.existsSync(bin)) {
    // The SHA-256 the release's sha256.txt lists for the file, unless the repo
    // pins one. Release download URLs, unlike the GitHub API, have no rate limit.
    const rel = `https://github.com/bufbuild/buf/releases/download/v${version}`;
    let want = env.SHA256;
    if (!want) {
      const sums = run('curl', ['-fsSL', '--retry', '2', `${rel}/sha256.txt`], { cwd: undefined });
      if (sums.status !== 0) {
        fail(`could not read buf release v${version} from GitHub (is it a release, and is the network up?). Or install buf ${version} and set HARNESS_BUF_BIN`);
      }
      const line = (sums.stdout || '').split('\n').find((l) => l.trim().split(/\s+/)[1] === name);
      want = line ? line.trim().split(/\s+/)[0] : '';
      if (!/^[0-9a-f]{64}$/.test(want)) fail(`buf v${version}'s sha256.txt lists no ${name}: set HARNESS_BUF_SHA256 to the file's checksum`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.download.${process.pid}`);
    log(`Downloading buf ${version} (${name}) into ${dir} (once)`);
    const d = run('curl', ['-fsSL', '--retry', '2', '-o', tmp, `${rel}/${name}`], { cwd: undefined });
    if (d.status !== 0) {
      fs.rmSync(tmp, { force: true });
      fail(env.SHA256 ? `could not read buf release v${version} from GitHub (${rel}/${name}). Or install buf ${version} and set HARNESS_BUF_BIN` : `could not download ${rel}/${name}`);
    }
    const got = crypto.createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
    if (got !== want) {
      fs.rmSync(tmp, { force: true });
      fail(`buf ${version} download failed its SHA-256 check (got ${got}, ${env.SHA256 ? 'HARNESS_BUF_SHA256 is' : 'sha256.txt lists'} ${want})`);
    }
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, bin);
  } else if (env.SHA256) {
    const got = crypto.createHash('sha256').update(fs.readFileSync(bin)).digest('hex');
    if (got !== env.SHA256) fail(`${bin} does not match HARNESS_BUF_SHA256 (it is ${got}): check the pin against the repo's CI, or delete ${dir} to download again`);
  }
  const v = versionOf(bin);
  if (v !== version) fail(`${bin} reports buf '${v}', not ${version}: delete ${dir} and re-run`);
}
const base = { version, version_from: versionFrom, binary: binFrom, input: env.INPUT, checks };

// ── Base for buf breaking: where the slot's branch left the base branch ──────
let against = null;
if (checks.includes('breaking')) {
  let branch = env.AGAINST;
  if (!branch) {
    const head = git('symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD');
    branch = head.status === 0 && head.stdout.trim() ? head.stdout.trim()
      : ['origin/main', 'origin/master', 'main', 'master'].find((b) => git('rev-parse', '-q', '--verify', `${b}^{commit}`).status === 0);
    if (!branch) fail('no base branch for buf breaking: set HARNESS_BUF_AGAINST to the branch CI compares with (such as origin/main)', base);
  }
  if (git('rev-parse', '-q', '--verify', `${branch}^{commit}`).status !== 0) fail(`HARNESS_BUF_AGAINST '${branch}' is not a branch or commit in this repo`, base);
  const mb = git('merge-base', 'HEAD', branch);
  if (mb.status !== 0) fail(`the slot's HEAD has no common history with ${branch}`, base);
  const sha = mb.stdout.trim();
  // The base tree, exported with git archive (which fetches missing objects in
  // a partial clone) into a one-commit repo. buf reads it as a git input, as in
  // CI, so --path and --exclude-path apply to both sides the same way.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'har-buf-base-'));
  process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* gone */ } });
  const x = run('bash', ['-c', [
    'set -eo pipefail', 'git archive --format=tar "$1" | tar -x -C "$2"', 'cd "$2"', 'git init -q',
    'git add -A', 'git -c user.name=har -c user.email=har@localhost -c core.hooksPath=/dev/null commit -q --no-verify --allow-empty -m base',
  ].join('\n'), 'bash', sha, tmp]);
  if (x.status !== 0) fail(`could not read ${branch} at ${sha.slice(0, 8)} with git archive: ${(x.stderr || '').trim().split('\n').pop()}`, base);
  const rel = path.normalize(env.INPUT);
  against = { branch, commit: sha, input: `${tmp}/.git#ref=HEAD${rel === '.' ? '' : ',subdir=' + rel}`, missing: !fs.existsSync(path.join(tmp, rel)) };
}

// ── Checks ───────────────────────────────────────────────────────────────────
// buf exits 0 clean, 100 with findings (format: with a diff), and 1 on errors.
const logParts = [];
const parseAnn = (out) => out.split('\n').filter((l) => l.startsWith('{')).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
  .map((a) => ({ file: a.path, line: a.start_line, rule: a.type, message: String(a.message || '').slice(0, 300) }));
const results = {};
const errors = [];
const notes = [];
for (const c of checks) {
  if (c === 'breaking' && against.missing) {
    results[c] = { status: 'pass', findings: [] };
    notes.push(`buf breaking: ${env.INPUT} does not exist at ${against.branch} (${against.commit.slice(0, 8)}), so nothing can break`);
    continue;
  }
  const a = c === 'format'
    ? ['format', env.INPUT, '--diff', '--exit-code', ...args]
    : c === 'lint' ? ['lint', env.INPUT, '--error-format', 'json', ...args]
    : ['breaking', env.INPUT, '--against', against.input, '--error-format', 'json', ...args];
  log(`buf ${a.join(' ')}`);
  const r = run(bin, a);
  logParts.push(`$ buf ${a.join(' ')}\n(exit ${r.status})\n${r.stderr || ''}${c === 'format' ? '' : r.stdout || ''}`);
  const why = ((r.stderr || '') + (r.error ? String(r.error) : '')).trim().split('\n').filter(Boolean).slice(0, 3).join(' ').replace(/^Failure:\s*/, '').slice(0, 400);
  if (r.status === 0) { results[c] = { status: 'pass', findings: [] }; continue; }
  if (r.status === 100) {
    if (c === 'format') {
      fs.writeFileSync(path.join(env.ARTIFACT_DIR, 'format.diff'), r.stdout || '');
      const files = [...new Set((r.stdout || '').split('\n').filter((l) => l.startsWith('+++ ')).map((l) => l.slice(4).split('\t')[0]))];
      results[c] = { status: 'fail', files: files.slice(0, 50) };
    } else {
      results[c] = { status: 'fail', findings: parseAnn(r.stdout || '') };
    }
    continue;
  }
  if (c === 'breaking' && /had no \.proto files/.test(why)) {
    results[c] = { status: 'pass', findings: [] };
    notes.push(`buf breaking: no .proto files at ${against.branch} (${against.commit.slice(0, 8)}) to compare with, so nothing can break`);
    continue;
  }
  results[c] = { status: 'error' };
  errors.push(`buf ${c} exited ${r.status}${why ? ': ' + why : ''}`);
}
fs.writeFileSync(env.RUN_LOG, logParts.join('\n'));
fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ against: against && { branch: against.branch, commit: against.commit }, results }, null, 2) + '\n');

if (errors.length) fail(`${errors.join('; ')}, see .har/artifacts/proto-check/buf.log`, { ...base, against: against && { branch: against.branch, commit: against.commit } });
const n = (c) => results[c] ? (results[c].files || results[c].findings || []).length : 0;
const failed = checks.filter((c) => results[c].status === 'fail');
const reasons = failed.map((c) => c === 'format'
  ? `${n(c)} file${n(c) === 1 ? '' : 's'} not formatted (buf format)`
  : `${n(c)} ${c === 'breaking' ? 'breaking change' : 'lint finding'}${n(c) === 1 ? '' : 's'}`);
summary({
  status: failed.length ? 'fail' : 'pass',
  ...base,
  against: against ? { branch: against.branch, commit: against.commit } : undefined,
  options: args.length ? args : undefined,
  total_ms: Date.now() - start,
  results: Object.fromEntries(checks.map((c) => [c, results[c].status])),
  breaking_count: checks.includes('breaking') ? n('breaking') : undefined,
  lint_count: checks.includes('lint') ? n('lint') : undefined,
  unformatted_count: checks.includes('format') ? n('format') : undefined,
  reason: reasons.length ? reasons.join(', ') : undefined,
  breaking: results.breaking && results.breaking.findings.length ? results.breaking.findings.slice(0, 50) : undefined,
  lint: results.lint && results.lint.findings.length ? results.lint.findings.slice(0, 50) : undefined,
  unformatted: results.format && results.format.files && results.format.files.length ? results.format.files : undefined,
  note: notes.length ? notes.join('; ') : undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "proto-check failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
