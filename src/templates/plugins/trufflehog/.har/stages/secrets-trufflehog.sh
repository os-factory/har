#!/usr/bin/env bash
# TruffleHog secrets scan for an agent slot.
# Scans the files in the agent work dir (tracked and new, .gitignore respected)
# for hardcoded secrets and writes a redacted JSON report. With
# HARNESS_TRUFFLEHOG_SINCE it scans the commits since that ref plus uncommitted
# changes instead, like the TruffleHog GitHub Action on a branch.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/secrets-trufflehog.sh <agent-id>
#
# Prerequisite: trufflehog on PATH (brew install trufflehog), or Docker (the
# stage runs the official trufflesecurity/trufflehog image).
# Offline by default. HARNESS_TRUFFLEHOG_VERIFY=1 in .har/harness.env sends each
# found secret to its provider to check that it is live: read
# ./.har/stages/TRUFFLEHOG.md before turning it on.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: secrets-trufflehog.sh <agent-id>}}"
TRUFFLEHOG_VERSION="${HARNESS_TRUFFLEHOG_VERSION:-3.100.2}"
TRUFFLEHOG_IMAGE="trufflesecurity/trufflehog:${TRUFFLEHOG_VERSION}"
TRUFFLEHOG_BIN="${HARNESS_TRUFFLEHOG_BIN:-trufflehog}"
VERIFY="${HARNESS_TRUFFLEHOG_VERIFY:-0}"
RESULTS="${HARNESS_TRUFFLEHOG_RESULTS:-}"
RESULTS="${RESULTS// /}"
EXCLUDE_FILE="${HARNESS_TRUFFLEHOG_EXCLUDE:-.trufflehog-exclude-paths}"
SINCE="${HARNESS_TRUFFLEHOG_SINCE:-}"
MEMORY_MB="${HARNESS_TRUFFLEHOG_MEMORY_MB:-2048}"
read -ra EXTRA_ARGS <<<"${HARNESS_TRUFFLEHOG_ARGS:-}"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }
log() { echo "==> [secrets-trufflehog agent-$AGENT_ID] $*" >&2; }

# ── Preflight ─────────────────────────────────────────────────────────────────
case "$VERIFY" in
  0|1) ;;
  *)
    echo "Error: HARNESS_TRUFFLEHOG_VERIFY must be 0 (offline, default) or 1 (send found secrets to their providers), got '$VERIFY'." >&2
    exit 1
    ;;
esac
if ! [[ "$TRUFFLEHOG_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: HARNESS_TRUFFLEHOG_VERSION must be a release number such as 3.100.2 (got '$TRUFFLEHOG_VERSION')." >&2
  exit 1
fi
if ! [[ "$MEMORY_MB" =~ ^[0-9]+$ ]] || [ "$MEMORY_MB" -lt 256 ]; then
  echo "Error: HARNESS_TRUFFLEHOG_MEMORY_MB must be a number of megabytes, 256 or more (got '$MEMORY_MB')." >&2
  exit 1
fi
for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "$a" in
    -j|--json|--results|--results=*|--only-verified|--no-verification|--fail|--no-fail-on-scan-errors|--since-commit|--since-commit=*|--branch|--branch=*|--verifier|--verifier=*)
      echo "Error: HARNESS_TRUFFLEHOG_ARGS cannot set $a. Use HARNESS_TRUFFLEHOG_RESULTS, _VERIFY and _SINCE for results, verification and scope; the stage sets the output and failure flags itself." >&2
      exit 1
      ;;
  esac
done

if [ -n "$RESULTS" ]; then
  for r in ${RESULTS//,/ }; do
    case "$r" in
      verified|unknown|unverified|filtered_unverified) ;;
      *)
        echo "Error: HARNESS_TRUFFLEHOG_RESULTS takes a comma list of verified, unknown, unverified, filtered_unverified (got '$RESULTS')." >&2
        exit 1
        ;;
    esac
  done
  if [ "$VERIFY" = "0" ] && [[ ",$RESULTS," != *",unverified,"* ]] && [[ ",$RESULTS," != *",filtered_unverified,"* ]]; then
    echo "Error: HARNESS_TRUFFLEHOG_RESULTS=$RESULTS hides every finding while verification is off (all results are unverified). Add unverified, or set HARNESS_TRUFFLEHOG_VERIFY=1." >&2
    exit 1
  fi
fi

# The installed trufflehog is used only at the version set; otherwise the image.
RUNNER=""
if command -v "$TRUFFLEHOG_BIN" >/dev/null 2>&1; then
  NATIVE_VERSION="$("$TRUFFLEHOG_BIN" --version 2>&1 | awk '{print $2}' || true)"
  if [ "$NATIVE_VERSION" = "$TRUFFLEHOG_VERSION" ]; then
    RUNNER=native
  else
    log "installed $TRUFFLEHOG_BIN is ${NATIVE_VERSION:-unknown}, not $TRUFFLEHOG_VERSION: using $TRUFFLEHOG_IMAGE"
  fi
fi
if [ -z "$RUNNER" ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    RUNNER=docker
  else
    echo "Error: trufflehog $TRUFFLEHOG_VERSION not found on PATH and Docker is not running." >&2
    echo "  Start Docker (the stage then runs ${TRUFFLEHOG_IMAGE})" >&2
    echo "  Or install it: brew install trufflehog, or a release binary from" >&2
    echo "  https://github.com/trufflesecurity/trufflehog/releases" >&2
    echo "  Or set HARNESS_TRUFFLEHOG_VERSION in .har/harness.env to the installed version" >&2
    echo "  Then re-run: ./.har/stages/secrets-trufflehog.sh ${AGENT_ID}" >&2
    exit 1
  fi
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/secrets-trufflehog"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/trufflehog.log"
rm -f "$REPORT_PATH" "$SCAN_LOG"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

BASE=""
if [ -n "$SINCE" ]; then
  if ! BASE="$(git -C "$WORK_DIR" merge-base HEAD "$SINCE" 2>/dev/null)"; then
    echo "Error: HARNESS_TRUFFLEHOG_SINCE=$SINCE has no common commit with HEAD in $WORK_DIR. Fetch it (git fetch origin) or fix the ref." >&2
    exit 1
  fi
fi

MODE="offline, no verification"; [ "$VERIFY" = "1" ] && MODE="verification ON: found secrets are sent to their providers"
SCOPE="files"; [ -n "$SINCE" ] && SCOPE="commits since $SINCE and uncommitted changes"
log "trufflehog $TRUFFLEHOG_VERSION ($RUNNER, $MODE) on $SCOPE"

# ── Scan and report ───────────────────────────────────────────────────────────
# Files come from git (tracked and new, .gitignore respected; with
# HARNESS_TRUFFLEHOG_SINCE only uncommitted ones), minus HAR's own .har/ folder
# and the regexes in the exclude file. TruffleHog gets them as explicit ./paths
# in batches, because its own --exclude-paths only applies when it walks a
# directory. With HARNESS_TRUFFLEHOG_SINCE, `trufflehog git` also scans the
# commits since the merge base, and the same exclusions apply to its findings.
# Without verification the container has no network. Only redacted fields reach
# the report: no secret value is ever written.
START=$(now_ms)
WORK_DIR="$WORK_DIR" REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" AGENT_ID="$AGENT_ID" \
RUNNER="$RUNNER" VERIFY="$VERIFY" RESULTS="$RESULTS" EXCLUDE_FILE="$EXCLUDE_FILE" \
TRUFFLEHOG_BIN="$TRUFFLEHOG_BIN" TRUFFLEHOG_IMAGE="$TRUFFLEHOG_IMAGE" START="$START" \
TRUFFLEHOG_VERSION="$TRUFFLEHOG_VERSION" SINCE="$SINCE" BASE="$BASE" MEMORY_MB="$MEMORY_MB" \
EXTRA_ARGS="$(printf '%s\n' ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"})" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const env = process.env;
const verify = env.VERIFY === '1';
const extra = env.EXTRA_ARGS.split('\n').filter(Boolean);

const fail = (error, extra = {}) => {
  emit({ status: 'error', error, ...extra });
  process.exitCode = 1;
};
const emit = (fields) => {
  const out = {
    stageId: 'secrets-trufflehog',
    kind: 'test',
    agent_id: Number(env.AGENT_ID),
    runner: env.RUNNER,
    version: env.TRUFFLEHOG_VERSION,
    verification: verify,
    results: env.RESULTS || undefined,
    since: env.SINCE || undefined,
    extra_args: extra.length ? extra : undefined,
    ...fields,
    total_ms: Date.now() - Number(env.START),
    artifacts: [{ path: '.har/artifacts/secrets-trufflehog', kind: 'directory' }],
  };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
};
const git = (...args) => execFileSync('git', ['-C', env.WORK_DIR, ...args], { maxBuffer: 1 << 28 }).toString();

// What TruffleHog says it could not scan: the units named in its error log.
function scanErrors(stderr) {
  const errs = [];
  for (const line of stderr.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const j = JSON.parse(line);
      if (Array.isArray(j.errors)) errs.push(...j.errors.map(String));
      else if (j.level === 'error' && j.error && !/encountered errors during scan/.test(j.error)) errs.push(String(j.error));
    } catch { /* not a log line */ }
  }
  return [...new Set(errs)];
}

(function main() {
  let patterns = [/^\.har\//];
  const excludePath = path.resolve(env.WORK_DIR, env.EXCLUDE_FILE);
  if (fs.existsSync(excludePath)) {
    for (const line of fs.readFileSync(excludePath, 'utf8').split(/\r?\n/)) {
      const p = line.trim();
      if (!p || p.startsWith('#')) continue;
      try { patterns.push(new RegExp(p)); } catch (e) {
        return fail('bad regex in ' + env.EXCLUDE_FILE + ': ' + p);
      }
    }
  }
  const isExcluded = (f) => patterns.some((re) => re.test(f));

  // Every file git sees, or with SINCE only the uncommitted ones (changed,
  // staged or new); committed changes are scanned as commits below.
  const listed = env.BASE
    ? [...git('diff', '-z', '--name-only', 'HEAD').split('\0'), ...git('ls-files', '-z', '-o', '--exclude-standard').split('\0')]
    : git('ls-files', '-z', '-co', '--exclude-standard').split('\0');
  const files = [];
  let excluded = 0;
  for (const f of new Set(listed.filter(Boolean))) {
    let st;
    try { st = fs.lstatSync(path.join(env.WORK_DIR, f)); } catch { continue; }
    if (!st.isFile()) continue;
    if (isExcluded(f)) { if (!f.startsWith('.har/')) excluded++; continue; }
    files.push(f);
  }

  const flags = ['--json', '--no-update', '--no-color', '--fail-on-scan-errors', ...extra];
  if (!verify) flags.push('--no-verification');
  if (env.RESULTS) flags.push('--results=' + env.RESULTS);
  const memoryMb = Number(env.MEMORY_MB);
  // The work dir, and for a git worktree the repository's git dir, mounted at
  // the same paths so git and file:// URLs work unchanged in the container.
  const mounts = [env.WORK_DIR];
  if (env.BASE) {
    const common = path.resolve(env.WORK_DIR, git('rev-parse', '--git-common-dir').trim());
    if (!common.startsWith(env.WORK_DIR + path.sep)) mounts.push(common);
  }
  const command = (args) => env.RUNNER === 'native'
    ? [env.TRUFFLEHOG_BIN, args]
    : ['docker', ['run', '--rm', '--user', process.getuid() + ':' + process.getgid(),
        '--memory', memoryMb + 'm', '--memory-swap', memoryMb + 'm', '--cpus', '2',
        ...(verify ? [] : ['--network', 'none']),
        ...mounts.flatMap((m) => ['--mount', `type=bind,src=${m},dst=${m},readonly`]),
        '-w', env.WORK_DIR, env.TRUFFLEHOG_IMAGE, ...args]];

  const results = [];
  let log = '';
  const runScan = (args, what) => {
    const [cmd, cmdArgs] = command(args);
    const r = spawnSync(cmd, cmdArgs, { cwd: env.WORK_DIR, maxBuffer: 1 << 28 });
    const stderr = String(r.stderr || '');
    log += stderr + (r.error ? String(r.error) + '\n' : '');
    if (r.status !== 0) {
      if (r.status === 137 && env.RUNNER === 'docker') {
        return 'trufflehog needed more than ' + memoryMb + ' MB of memory on ' + what + ' and was stopped. Raise HARNESS_TRUFFLEHOG_MEMORY_MB, see .har/stages/TRUFFLEHOG.md';
      }
      const errs = scanErrors(stderr);
      const hint = /failed to read index file/.test(stderr)
        ? '. TruffleHog ' + env.TRUFFLEHOG_VERSION + ' cannot scan commits in a git worktree (3.95.9 and later can): raise HARNESS_TRUFFLEHOG_VERSION'
        : '';
      return 'trufflehog exited ' + (r.status ?? r.error) + ' on ' + what + (errs.length ? ': ' + errs.slice(0, 5).join('; ') : '') + hint +
        ', see .har/artifacts/secrets-trufflehog/trufflehog.log';
    }
    for (const line of String(r.stdout).split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const j = JSON.parse(line);
        if (j.DetectorName) results.push(j);
      } catch { /* not a result line */ }
    }
    return null;
  };

  let commitsScanned = false;
  if (env.BASE) {
    const head = git('rev-parse', 'HEAD').trim();
    if (head !== env.BASE) {
      const err = runScan(['git', 'file://' + env.WORK_DIR, '--since-commit', env.BASE, '--branch', head, ...flags], 'commits since ' + env.SINCE);
      if (err) { fs.writeFileSync(env.SCAN_LOG, log); return fail(err); }
      commitsScanned = true;
    }
  }
  if (files.length === 0 && !commitsScanned) process.stderr.write('==> [secrets-trufflehog agent-' + env.AGENT_ID + '] Nothing to scan\n');
  const BATCH = 1000;
  for (let i = 0; i < files.length; i += BATCH) {
    const err = runScan(['filesystem', ...flags, ...files.slice(i, i + BATCH).map((f) => './' + f)], 'files');
    if (err) { fs.writeFileSync(env.SCAN_LOG, log); return fail(err, { files_scanned: i }); }
  }
  fs.writeFileSync(env.SCAN_LOG, log);

  const findings = [];
  for (const r of results) {
    const fsMeta = r.SourceMetadata?.Data?.Filesystem;
    const gitMeta = r.SourceMetadata?.Data?.Git;
    const file = String((fsMeta || gitMeta)?.file ?? '').replace(/^\.\//, '');
    if (gitMeta && isExcluded(file)) continue;
    findings.push({
      detector: r.DetectorName,
      status: r.Verified ? 'verified' : r.VerificationError ? 'unknown' : 'unverified',
      file,
      line: (fsMeta || gitMeta)?.line,
      commit: gitMeta?.commit ? String(gitMeta.commit).slice(0, 12) : undefined,
      decoder: r.DecoderName,
      rotation_guide: r.ExtraData?.rotation_guide,
    });
  }
  const RANK = { verified: 0, unknown: 1, unverified: 2 };
  findings.sort((a, b) => RANK[a.status] - RANK[b.status]);
  const byStatus = {};
  for (const f of findings) byStatus[f.status] = (byStatus[f.status] || 0) + 1;
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ findings }, null, 2) + '\n');

  const status = findings.length ? 'fail' : 'pass';
  emit({
    status,
    commits_scanned: env.BASE ? commitsScanned : undefined,
    files_scanned: files.length,
    files_excluded: excluded,
    findings_count: findings.length,
    by_status: byStatus,
    findings: findings.slice(0, 50),
  });
  process.exitCode = status === 'pass' ? 0 : 1;
})();
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "secrets-trufflehog failed, see $REPORT_PATH and $SCAN_LOG"
  exit 1
fi
log "Done"
exit 0
