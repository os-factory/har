#!/usr/bin/env bash
# oasdiff breaking-change check for an agent slot.
# Compares the slot's OpenAPI spec with the same spec where the slot's branch
# left the base branch, the way the repo's CI runs `oasdiff breaking`, and fails
# at the severity CI fails on.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/openapi-check.sh <agent-id>
#
# Prerequisite: oasdiff on PATH (or HARNESS_OASDIFF_BIN) at
# HARNESS_OASDIFF_VERSION, or network access once: the stage then downloads that
# release into ~/.cache/har/oasdiff and checks its SHA-256 against the release's
# checksums.txt (or HARNESS_OASDIFF_SHA256).
# See: ./.har/stages/OASDIFF.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: openapi-check.sh <agent-id>}}"
DEFAULT_VERSION="1.46.0"
VERSION="${HARNESS_OASDIFF_VERSION:-$DEFAULT_VERSION}"
VERSION="${VERSION#v}"
SHA256="${HARNESS_OASDIFF_SHA256:-}"
OASDIFF_BIN="${HARNESS_OASDIFF_BIN:-}"
SPEC="${HARNESS_OASDIFF_SPEC:-}"
BASE_SPEC="${HARNESS_OASDIFF_BASE_SPEC:-$SPEC}"
AGAINST="${HARNESS_OASDIFF_AGAINST:-}"
FAIL_ON="${HARNESS_OASDIFF_FAIL_ON:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/oasdiff"
# Split like a shell does, so quotes in a CI command group words. xargs reads them.
ARGS_LINES="$(printf '%s' "${HARNESS_OASDIFF_ARGS:-}" | xargs printf '%s\n' 2>/dev/null)" ||
  { echo "Error: HARNESS_OASDIFF_ARGS has an unmatched quote (got '${HARNESS_OASDIFF_ARGS:-}')." >&2; exit 1; }

log() { echo "==> [openapi-check agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_OASDIFF_VERSION must be a release number such as $DEFAULT_VERSION (got '${HARNESS_OASDIFF_VERSION:-}')."
[ -z "$SHA256" ] || [[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] ||
  die "HARNESS_OASDIFF_SHA256 must be the 64-character SHA-256 of the oasdiff release archive for this machine (got '$SHA256')."
[ -n "$SPEC" ] ||
  die "HARNESS_OASDIFF_SPEC is not set: set it to the spec file CI passes as the revision (such as openapi.yaml)."
case "$FAIL_ON" in
  ''|ERR|WARN|MISSING-VERSION-BUMP) ;;
  *) die "HARNESS_OASDIFF_FAIL_ON takes ERR, WARN or MISSING-VERSION-BUMP (got '$FAIL_ON')." ;;
esac
for p in "$SPEC" "$BASE_SPEC"; do
  case "$p" in
    *://*) die "'$p' is a URL: set the spec's path in the repo. The stage reads the base side from git." ;;
    /*|..|../*|*/../*|*/..) die "'$p' must be a path inside the repo." ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/openapi-check"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/oasdiff.log"
rm -f "$REPORT_PATH" "$RUN_LOG"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" \
VERSION="$VERSION" VERSION_SET="${HARNESS_OASDIFF_VERSION:-}" SHA256="$SHA256" OASDIFF_BIN="$OASDIFF_BIN" CACHE_DIR="$CACHE_DIR" \
SPEC="$SPEC" BASE_SPEC="$BASE_SPEC" AGAINST="$AGAINST" FAIL_ON="$FAIL_ON" ARGS_LINES="$ARGS_LINES" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawnSync } = require('child_process');
const env = process.env;
const log = (m) => process.stderr.write(`==> [openapi-check agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const version = env.VERSION;
const versionFrom = env.VERSION_SET ? 'HARNESS_OASDIFF_VERSION' : 'default';
const args = (env.ARGS_LINES || '').split('\n').filter(Boolean);
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'openapi-check', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/openapi-check', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, version, version_from: versionFrom, ...extra }); process.exit(1); };
const run = (cmd, a, opts = {}) => spawnSync(cmd, a, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
const git = (...a) => run('git', a);

for (const a of args) {
  if (/^(--format|--fail-on|--open|--fetch)(=|$)|^-[fo]/.test(a)) {
    fail(`HARNESS_OASDIFF_ARGS cannot set ${a}: the stage sets the output format itself, the severity that fails goes in HARNESS_OASDIFF_FAIL_ON, and nothing is uploaded or fetched`);
  }
}
const composed = args.some((a) => /^(-c|--composed)(=true)?$/.test(a));

// ── oasdiff binary at the CI version ─────────────────────────────────────────
const versionOf = (cmd) => {
  const r = run(cmd, ['--version'], { timeout: 60000 });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  const m = /oasdiff version v?(\d+\.\d+\.\d+)\b/.exec(out);
  if (r.status === 0 && m) return m[1];
  if (!(r.error && r.error.code === 'ENOENT' && cmd === 'oasdiff' && !env.OASDIFF_BIN)) {
    log(`${cmd} --version failed: ${(r.error ? r.error.message : out || `exit ${r.status}`).slice(0, 300)}`);
  }
  return '';
};
let bin = '';
let binFrom = '';
for (const c of env.OASDIFF_BIN ? [env.OASDIFF_BIN] : ['oasdiff']) {
  const v = versionOf(c);
  if (v && v !== version) log(`${c} is oasdiff ${v}, not ${version} (${versionFrom}): using the release download`);
  if (v === version) { bin = c; binFrom = c === 'oasdiff' ? 'PATH' : 'HARNESS_OASDIFF_BIN'; }
}
if (!bin) {
  const plat = { 'darwin/arm64': 'darwin_all', 'darwin/x64': 'darwin_all', 'linux/x64': 'linux_amd64', 'linux/arm64': 'linux_arm64' }[`${process.platform}/${process.arch}`];
  if (!plat) fail(`no oasdiff release archive for ${process.platform}/${process.arch}: install oasdiff ${version} and set HARNESS_OASDIFF_BIN`);
  const name = `oasdiff_${version}_${plat}.tar.gz`;
  const dir = path.join(env.CACHE_DIR, version);
  bin = path.join(dir, 'oasdiff');
  binFrom = 'download';
  const rel = `https://github.com/oasdiff/oasdiff/releases/download/v${version}`;
  if (!fs.existsSync(bin)) {
    // The SHA-256 the release's checksums.txt lists for the archive, unless the
    // repo pins one. Release download URLs, unlike the GitHub API, have no rate limit.
    let want = env.SHA256;
    if (!want) {
      const sums = run('curl', ['-fsSL', '--retry', '2', `${rel}/checksums.txt`], { cwd: undefined });
      if (sums.status !== 0) {
        fail(`could not read oasdiff release v${version} from GitHub (is it a release, and is the network up?). Or install oasdiff ${version} and set HARNESS_OASDIFF_BIN`);
      }
      const line = (sums.stdout || '').split('\n').find((l) => l.trim().split(/\s+/)[1] === name);
      want = line ? line.trim().split(/\s+/)[0] : '';
      if (!/^[0-9a-f]{64}$/.test(want)) fail(`oasdiff v${version}'s checksums.txt lists no ${name}: set HARNESS_OASDIFF_SHA256 to the archive's checksum`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(dir, '.download.'));
    log(`Downloading oasdiff ${version} (${name}) into ${dir} (once)`);
    const arc = path.join(tmp, name);
    const d = run('curl', ['-fsSL', '--retry', '2', '-o', arc, `${rel}/${name}`], { cwd: undefined });
    if (d.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(env.SHA256 ? `could not read oasdiff release v${version} from GitHub (${rel}/${name}). Or install oasdiff ${version} and set HARNESS_OASDIFF_BIN` : `could not download ${rel}/${name}`);
    }
    const got = crypto.createHash('sha256').update(fs.readFileSync(arc)).digest('hex');
    if (got !== want) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(`oasdiff ${version} download failed its SHA-256 check (got ${got}, ${env.SHA256 ? 'HARNESS_OASDIFF_SHA256 is' : 'checksums.txt lists'} ${want})`);
    }
    const x = run('tar', ['-xzf', arc, '-C', tmp, 'oasdiff'], { cwd: undefined });
    if (x.status !== 0) { fs.rmSync(tmp, { recursive: true, force: true }); fail(`could not unpack ${name}: ${(x.stderr || '').trim()}`); }
    fs.chmodSync(path.join(tmp, 'oasdiff'), 0o755);
    fs.renameSync(path.join(tmp, 'oasdiff'), bin);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const v = versionOf(bin);
  if (v !== version) fail(`${bin} reports oasdiff '${v}', not ${version}: delete ${dir} and re-run`);
}
const base = { version, version_from: versionFrom, binary: binFrom, spec: env.SPEC, base_spec: env.BASE_SPEC !== env.SPEC ? env.BASE_SPEC : undefined };

if (!composed && !fs.existsSync(path.join(env.WORK_DIR, env.SPEC))) fail(`HARNESS_OASDIFF_SPEC '${env.SPEC}' not found in the work dir`, base);

// ── fail-on: HARNESS_OASDIFF_FAIL_ON, else the repo's oasdiff config, else ERR ─
// oasdiff reads fail-on from its config itself, so the stage only adds the flag
// when neither sets it.
let failOn = env.FAIL_ON;
let failOnFrom = failOn ? 'HARNESS_OASDIFF_FAIL_ON' : '';
if (!failOn) {
  const ci = args.findIndex((a) => a === '--config' || a.startsWith('--config='));
  const cfg = ci < 0 ? (env.OASDIFF_CONFIG ? [env.OASDIFF_CONFIG] : ['.oasdiff.yaml', '.oasdiff.yml', '.oasdiff.json', '.oasdiff.toml', 'oasdiff.yaml'])
    : [args[ci].includes('=') ? args[ci].split('=').slice(1).join('=') : args[ci + 1]];
  for (const f of cfg) {
    const p = f && path.resolve(env.WORK_DIR, f);
    if (!p || !fs.existsSync(p)) continue;
    const m = /["']?fail-on["']?\s*[:=]\s*["']?([A-Za-z-]+)/.exec(fs.readFileSync(p, 'utf8'));
    if (m) { failOn = m[1].toUpperCase(); failOnFrom = f; }
    break;
  }
}
if (!failOn) { failOn = 'ERR'; failOnFrom = 'default'; }
const flag = failOnFrom === 'HARNESS_OASDIFF_FAIL_ON' || failOnFrom === 'default' ? ['--fail-on', failOn] : [];

// ── Base: the spec where the slot's branch left the base branch ──────────────
let branch = env.AGAINST;
if (!branch) {
  const head = git('symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD');
  branch = head.status === 0 && head.stdout.trim() ? head.stdout.trim()
    : ['origin/main', 'origin/master', 'main', 'master'].find((b) => git('rev-parse', '-q', '--verify', `${b}^{commit}`).status === 0);
  if (!branch) fail('no base branch to compare with: set HARNESS_OASDIFF_AGAINST to the branch CI compares with (such as origin/main)', base);
}
if (git('rev-parse', '-q', '--verify', `${branch}^{commit}`).status !== 0) fail(`HARNESS_OASDIFF_AGAINST '${branch}' is not a branch or commit in this repo`, base);
const mb = git('merge-base', 'HEAD', branch);
if (mb.status !== 0) fail(`the slot's HEAD has no common history with ${branch}`, base);
const sha = mb.stdout.trim();
const against = { branch, commit: sha };
// The base tree, exported with git archive (which fetches missing objects in a
// partial clone), so specs that $ref other files resolve as in CI's checkout.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'har-oasdiff-base-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* gone */ } });
const x = run('bash', ['-c', 'set -o pipefail; git archive --format=tar "$1" | tar -x -C "$2"', 'bash', sha, tmp]);
if (x.status !== 0) fail(`could not read ${branch} at ${sha.slice(0, 8)} with git archive: ${(x.stderr || '').trim().split('\n').pop()}`, { ...base, against });
if (!composed && !fs.existsSync(path.join(tmp, env.BASE_SPEC))) {
  summary({ status: 'pass', ...base, against, fail_on: failOn, fail_on_from: failOnFrom, total_ms: Date.now() - start, changes_count: 0,
    note: `${env.BASE_SPEC} does not exist at ${branch} (${sha.slice(0, 8)}), so nothing can break` });
  process.exit(0);
}

// ── oasdiff breaking ─────────────────────────────────────────────────────────
// Exit 0: nothing at the fail-on severity. 1: a change at it. 100 and up: an error.
const a = ['breaking', path.join(tmp, env.BASE_SPEC), env.SPEC, '--format', 'json', ...flag, ...args];
log(`oasdiff ${a.join(' ').split(tmp + '/').join(`${branch}:`)}`);
const r = run(bin, a);
fs.writeFileSync(env.RUN_LOG, `$ oasdiff ${a.join(' ')}\n(exit ${r.status})\n${r.stderr || ''}${r.stdout || ''}`);
let changes = null;
try { changes = JSON.parse(r.stdout || ''); } catch { /* not JSON */ }
if (![0, 1].includes(r.status) || !Array.isArray(changes)) {
  const why = ((r.stderr || '') + (r.error ? String(r.error) : '')).trim().split('\n').filter(Boolean)[0] || '';
  fail(`oasdiff exited ${r.status}${why ? ': ' + why.replace(/^Error:\s*/, '').slice(0, 400) : ''}, see .har/artifacts/openapi-check/oasdiff.log`, { ...base, against, fail_on: failOn });
}
const lvl = { 3: 'ERR', 2: 'WARN', 1: 'INFO' };
const rows = changes.map((c) => ({
  level: lvl[c.level] || String(c.level), id: c.id, text: String(c.text || '').slice(0, 300),
  operation: c.operation, path: c.path,
  file: c.revisionSource && c.revisionSource.file ? path.relative(env.WORK_DIR, path.resolve(env.WORK_DIR, c.revisionSource.file)) : undefined,
  line: c.revisionSource ? c.revisionSource.line : undefined,
}));
fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ against, fail_on: failOn, changes: rows }, null, 2) + '\n');
const count = (l) => rows.filter((c) => c.level === l).length;
const [errs, warns, infos] = [count('ERR'), count('WARN'), count('INFO')];
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
summary({
  status: r.status === 1 ? 'fail' : 'pass',
  ...base,
  against,
  fail_on: failOn,
  fail_on_from: failOnFrom,
  options: args.length ? args : undefined,
  total_ms: Date.now() - start,
  changes_count: rows.length,
  errors_count: errs,
  warnings_count: warns,
  info_count: infos,
  reason: r.status === 1
    ? (failOn === 'MISSING-VERSION-BUMP' ? `${plural(errs + warns, 'breaking change')} without a major version bump in info.version`
      : `${plural(errs, 'breaking error')}, ${plural(warns, 'warning')} (fail-on ${failOn})`)
    : undefined,
  changes: rows.length ? rows.slice(0, 50) : undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "openapi-check failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
