#!/usr/bin/env bash
# Squawk check for an agent slot.
# Lints the Postgres migrations the slot adds or changes against the base
# branch (committed, uncommitted and new files) with the repo's .squawk.toml,
# the way the repo's CI runs Squawk, and fails on any finding.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/migration-lint.sh <agent-id>
#
# Prerequisite: squawk on PATH (or HARNESS_SQUAWK_BIN) at HARNESS_SQUAWK_VERSION,
# or network access once: the stage then downloads that version's binary
# package from the npm registry into ~/.cache/har/squawk and checks it against
# the SHA-512 the registry publishes for it.
# See: ./.har/stages/SQUAWK.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: migration-lint.sh <agent-id>}}"
DEFAULT_VERSION="2.77.0"
VERSION="${HARNESS_SQUAWK_VERSION:-$DEFAULT_VERSION}"
VERSION="${VERSION#v}"
SQUAWK_BIN="${HARNESS_SQUAWK_BIN:-}"
FILES_SET="${HARNESS_SQUAWK_FILES:-}"
AGAINST="${HARNESS_SQUAWK_AGAINST:-}"
ALL="${HARNESS_SQUAWK_ALL:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/squawk"
# Split like a shell does, so quotes in a CI command group words. xargs reads them.
ARGS_LINES="$(printf '%s' "${HARNESS_SQUAWK_ARGS:-}" | xargs printf '%s\n' 2>/dev/null)" ||
  { echo "Error: HARNESS_SQUAWK_ARGS has an unmatched quote (got '${HARNESS_SQUAWK_ARGS:-}')." >&2; exit 1; }

log() { echo "==> [migration-lint agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_SQUAWK_VERSION must be a release number such as $DEFAULT_VERSION (got '${HARNESS_SQUAWK_VERSION:-}')."
[ -n "${FILES_SET// /}" ] ||
  die "HARNESS_SQUAWK_FILES is not set. Set the migration files the repo's CI lints, such as 'migrations/*.sql', see .har/stages/SQUAWK.md."
case "$ALL" in ''|0|1|true|false) ;; *) die "HARNESS_SQUAWK_ALL takes 1 or 0 (got '$ALL')." ;; esac

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Files, expanded in the work dir as CI's shell does (unmatched globs drop) ─
FILES_LINES=""
UNMATCHED=""
set -f
for pattern in $FILES_SET; do
  case "$pattern" in
    /*|..|../*|*/../*|*/..) die "HARNESS_SQUAWK_FILES entry '$pattern' must be inside the repo." ;;
    *'**'*) die "HARNESS_SQUAWK_FILES entry '$pattern' uses **, which the stage's shell (bash 3.2) does not expand: list each migration folder, such as 'db/migrations/*.sql'." ;;
  esac
  set +f
  matched=0
  while IFS= read -r m; do
    if [ -n "$m" ]; then FILES_LINES="$FILES_LINES$m"$'\n'; matched=1; fi
  done < <(cd "$WORK_DIR" && shopt -s nullglob && for f in $pattern; do [ -f "$f" ] && printf '%s\n' "$f"; done)
  set -f
  if [ "$matched" = 0 ]; then UNMATCHED="$UNMATCHED$pattern"$'\n'; fi
done
set +f

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/migration-lint"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/squawk.log"
rm -f "$REPORT_PATH" "$RUN_LOG"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" \
VERSION="$VERSION" VERSION_SET="${HARNESS_SQUAWK_VERSION:-}" SQUAWK_BIN="$SQUAWK_BIN" CACHE_DIR="$CACHE_DIR" \
FILES_LINES="$FILES_LINES" UNMATCHED="$UNMATCHED" AGAINST="$AGAINST" ALL="$ALL" ARGS_LINES="$ARGS_LINES" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const env = process.env;
const log = (m) => process.stderr.write(`==> [migration-lint agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const version = env.VERSION;
const versionFrom = env.VERSION_SET ? 'HARNESS_SQUAWK_VERSION' : 'default';
const args = (env.ARGS_LINES || '').split('\n').filter(Boolean);
const matched = (env.FILES_LINES || '').split('\n').filter(Boolean);
const unmatched = (env.UNMATCHED || '').split('\n').filter(Boolean);
const all = env.ALL === '1' || env.ALL === 'true';
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'migration-lint', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/migration-lint', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, version, version_from: versionFrom, ...extra }); process.exit(1); };
const run = (cmd, a, opts = {}) => spawnSync(cmd, a, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
const git = (...a) => run('git', a);

// Options only: the stage passes the files, and sets the output itself.
const takesValue = /^(--exclude-path|-e|--exclude|-i|--include|--pg-version|-c|--config)$/;
args.forEach((a, i) => {
  if (/^(--reporter|--debug|--stdin-filepath|--help|-h|--version|-V)(=|$)/.test(a)) {
    fail(`HARNESS_SQUAWK_ARGS cannot set ${a}: the stage sets the output format itself`);
  }
  if (!a.startsWith('-') && !(i > 0 && takesValue.test(args[i - 1]))) {
    fail(`HARNESS_SQUAWK_ARGS takes Squawk's options only, and '${a}' is a path or command: the migration files go in HARNESS_SQUAWK_FILES`);
  }
});

// ── squawk binary at the CI version ──────────────────────────────────────────
const versionOf = (cmd) => {
  const r = run(cmd, ['--version'], { timeout: 60000 });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  const m = /squawk v?(\d+\.\d+\.\d+)\b/.exec(out);
  if (r.status === 0 && m) return m[1];
  if (!(r.error && r.error.code === 'ENOENT' && cmd === 'squawk' && !env.SQUAWK_BIN)) {
    log(`${cmd} --version failed: ${(r.error ? r.error.message : out || `exit ${r.status}`).slice(0, 300)}`);
  }
  return '';
};
let bin = '';
let binFrom = '';
for (const c of env.SQUAWK_BIN ? [env.SQUAWK_BIN] : ['squawk']) {
  const v = versionOf(c);
  if (v && v !== version) log(`${c} is squawk ${v}, not ${version} (${versionFrom}): using the npm download`);
  if (v === version) { bin = c; binFrom = c === 'squawk' ? 'PATH' : 'HARNESS_SQUAWK_BIN'; }
}
if (!bin) {
  // Squawk's GitHub releases list no checksums, and its npm packages carry the
  // same binaries with a SHA-512 the registry publishes (no API rate limit).
  const musl = process.platform === 'linux' && fs.existsSync('/etc/alpine-release') ? '-musl' : '';
  const plat = { 'darwin/arm64': 'darwin-arm64', 'darwin/x64': 'darwin-x64', 'linux/x64': `linux-x64${musl}`, 'linux/arm64': `linux-arm64${musl}` }[`${process.platform}/${process.arch}`];
  if (!plat) fail(`no squawk package for ${process.platform}/${process.arch}: install squawk ${version} and set HARNESS_SQUAWK_BIN`);
  const dir = path.join(env.CACHE_DIR, version);
  bin = path.join(dir, 'squawk');
  binFrom = 'download';
  if (!fs.existsSync(bin)) {
    const pkg = `@squawk-cli/${plat}`;
    const meta = run('curl', ['-fsSL', '--retry', '2', `https://registry.npmjs.org/${pkg}/${version}`], { cwd: undefined });
    let dist = null;
    try { dist = JSON.parse(meta.stdout).dist; } catch { /* no metadata */ }
    if (meta.status !== 0 || !dist) {
      fail(`could not read ${pkg}@${version} from the npm registry (is it a squawk version, and is the network up?). Or install squawk ${version} and set HARNESS_SQUAWK_BIN`);
    }
    const m = /^sha512-(.+)$/.exec(dist.integrity || '');
    if (!m || !/^https:\/\/registry\.npmjs\.org\//.test(dist.tarball || '')) fail(`the npm registry lists no SHA-512 or tarball for ${pkg}@${version}`);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(dir, '.download-'));
    const tgz = path.join(tmp, 'package.tgz');
    log(`Downloading squawk ${version} (${pkg}) into ${dir} (once)`);
    const d = run('curl', ['-fsSL', '--retry', '2', '-o', tgz, dist.tarball], { cwd: undefined });
    if (d.status !== 0) { fs.rmSync(tmp, { recursive: true, force: true }); fail(`could not download ${dist.tarball}`); }
    const got = crypto.createHash('sha512').update(fs.readFileSync(tgz)).digest('base64');
    if (got !== m[1]) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(`squawk ${version} download failed its SHA-512 check against the npm registry (got sha512-${got}, the registry lists ${dist.integrity})`);
    }
    const x = run('tar', ['-xzf', tgz, '-C', tmp, 'package/bin/squawk'], { cwd: undefined });
    if (x.status !== 0) { fs.rmSync(tmp, { recursive: true, force: true }); fail(`could not unpack ${pkg}@${version}: ${(x.stderr || '').trim().slice(0, 200)}`); }
    fs.chmodSync(path.join(tmp, 'package/bin/squawk'), 0o755);
    fs.renameSync(path.join(tmp, 'package/bin/squawk'), bin);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const v = versionOf(bin);
  if (v !== version) fail(`${bin} reports squawk '${v}', not ${version}: delete ${dir} and re-run`);
}

const base = { version, version_from: versionFrom, binary: binFrom, options: args.length ? args : undefined };
const notes = unmatched.length ? [`no file matches ${unmatched.join(', ')}`] : [];

// ── The migrations this change adds or edits ─────────────────────────────────
// Against where the slot's branch left the base branch: committed, uncommitted
// and untracked files, as CI sees them once the change is pushed.
let files = matched;
let against;
if (!all) {
  let branch = env.AGAINST;
  if (!branch) {
    const head = git('symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD');
    branch = head.status === 0 && head.stdout.trim() ? head.stdout.trim()
      : ['origin/main', 'origin/master', 'main', 'master'].find((b) => git('rev-parse', '-q', '--verify', `${b}^{commit}`).status === 0);
    if (!branch) fail('no base branch to compare with: set HARNESS_SQUAWK_AGAINST to the branch CI compares with (such as origin/main), or HARNESS_SQUAWK_ALL=1 to lint every matching file', base);
  }
  if (git('rev-parse', '-q', '--verify', `${branch}^{commit}`).status !== 0) fail(`HARNESS_SQUAWK_AGAINST '${branch}' is not a branch or commit in this repo`, base);
  const mb = git('merge-base', 'HEAD', branch);
  if (mb.status !== 0) fail(`the slot's HEAD has no common history with ${branch}`, base);
  against = { branch, commit: mb.stdout.trim() };
  const diff = git('diff', '--name-only', '--no-renames', '--diff-filter=AM', against.commit);
  const untracked = git('ls-files', '--others', '--exclude-standard');
  if (diff.status !== 0) fail(`git diff against ${branch} failed: ${(diff.stderr || '').trim().split('\n').pop()}`, base);
  const changed = new Set([...diff.stdout.split('\n'), ...untracked.stdout.split('\n')].filter(Boolean));
  files = matched.filter((f) => changed.has(path.normalize(f)));
}
const scope = { ...base, mode: all ? 'all' : 'changed', against, files };
if (!files.length) {
  summary({ status: 'pass', ...scope, total_ms: Date.now() - start, findings_count: 0,
    note: [...notes, all ? 'no migration file to lint' : `no migration file matching HARNESS_SQUAWK_FILES is added or changed against ${against.branch}`].join('; ') });
  process.exit(0);
}

// ── squawk ───────────────────────────────────────────────────────────────────
// Exit 0: no finding. 1: findings (JSON on stdout), or an error such as a
// config that doesn't load (nothing on stdout).
const a = ['--reporter', 'json', ...args, ...files];
log(`squawk ${a.join(' ')}`);
const r = run(bin, a);
fs.writeFileSync(env.RUN_LOG, `$ squawk ${a.join(' ')}\n(exit ${r.status})\n${r.stderr || ''}${r.stdout || ''}`);
let out = null;
try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
if (![0, 1].includes(r.status) || !Array.isArray(out) || (r.status === 1 && !out.length)) {
  const why = ((r.stderr || '').trim().split('\n').filter(Boolean).pop() || (r.error ? String(r.error) : `exit ${r.status}`));
  fail(`squawk exited ${r.status} without findings: ${why.slice(0, 400)}, see .har/artifacts/migration-lint/squawk.log`, scope);
}
const findings = out.map((f) => ({ rule: f.rule_name, level: String(f.level || '').toLowerCase(), message: f.message,
  help: f.help || undefined, file: f.file, line: typeof f.line === 'number' ? f.line + 1 : undefined }));
fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ against, files, findings }, null, 2) + '\n');
const byLevel = {};
for (const f of findings) byLevel[f.level] = (byLevel[f.level] || 0) + 1;
const failedFiles = new Set(findings.map((f) => f.file)).size;
summary({
  status: r.status === 1 ? 'fail' : 'pass',
  ...scope,
  total_ms: Date.now() - start,
  findings_count: findings.length,
  findings_by_level: byLevel,
  reason: r.status === 1 ? `${findings.length} finding${findings.length === 1 ? '' : 's'} in ${failedFiles} migration${failedFiles === 1 ? '' : 's'} (${Object.entries(byLevel).map(([k, n]) => `${n} ${k}`).join(', ')})` : undefined,
  findings: findings.length ? findings.slice(0, 50) : undefined,
  note: notes.length ? notes.join('; ') : undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "migration-lint failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
