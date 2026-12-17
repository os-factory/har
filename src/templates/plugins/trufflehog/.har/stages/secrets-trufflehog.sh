#!/usr/bin/env bash
# TruffleHog secrets scan for an agent slot.
# Scans the files in the agent work dir (tracked and new, .gitignore respected)
# for hardcoded secrets and writes a redacted JSON report.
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
TRUFFLEHOG_IMAGE="trufflesecurity/trufflehog:3.100.2"
TRUFFLEHOG_BIN="${HARNESS_TRUFFLEHOG_BIN:-trufflehog}"
VERIFY="${HARNESS_TRUFFLEHOG_VERIFY:-0}"
RESULTS="${HARNESS_TRUFFLEHOG_RESULTS:-}"
EXCLUDE_FILE="${HARNESS_TRUFFLEHOG_EXCLUDE:-.trufflehog-exclude-paths}"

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

if command -v "$TRUFFLEHOG_BIN" >/dev/null 2>&1; then
  RUNNER=native
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
else
  echo "Error: $TRUFFLEHOG_BIN not found on PATH and Docker is not running." >&2
  echo "  Start Docker (the stage then runs ${TRUFFLEHOG_IMAGE})" >&2
  echo "  Or install it: brew install trufflehog, or a release binary from" >&2
  echo "  https://github.com/trufflesecurity/trufflehog/releases" >&2
  echo "  Then re-run: ./.har/stages/secrets-trufflehog.sh ${AGENT_ID}" >&2
  exit 1
fi

# ── Artifact directory (main repo root, not the worktree) ─────────────────────
ARTIFACT_DIR="$REPO_ROOT/.har/artifacts/secrets-trufflehog"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/trufflehog.log"
rm -f "$REPORT_PATH" "$SCAN_LOG"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

if [ "$VERIFY" = "1" ]; then
  log "trufflehog ($RUNNER) with verification ON: found secrets are sent to their providers"
else
  log "trufflehog ($RUNNER) offline, no verification"
fi

# ── Scan and report ───────────────────────────────────────────────────────────
# Files come from git (tracked and new, .gitignore respected), minus HAR's own
# .har/ folder and the regexes in the exclude file. TruffleHog gets them as
# explicit paths in batches, because its own --exclude-paths only applies when
# it walks a directory. Without verification the container has no network.
# Only redacted fields reach the report: no secret value is ever written.
START=$(now_ms)
WORK_DIR="$WORK_DIR" REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" AGENT_ID="$AGENT_ID" \
RUNNER="$RUNNER" VERIFY="$VERIFY" RESULTS="$RESULTS" EXCLUDE_FILE="$EXCLUDE_FILE" \
TRUFFLEHOG_BIN="$TRUFFLEHOG_BIN" TRUFFLEHOG_IMAGE="$TRUFFLEHOG_IMAGE" START="$START" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const env = process.env;
const verify = env.VERIFY === '1';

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
    verification: verify,
    results: env.RESULTS || undefined,
    ...fields,
    total_ms: Date.now() - Number(env.START),
    artifacts: [{ path: '.har/artifacts/secrets-trufflehog', kind: 'directory' }],
  };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
};

(function main() {
  let patterns = [];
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

  const listed = execFileSync('git', ['-C', env.WORK_DIR, 'ls-files', '-z', '-co', '--exclude-standard'],
    { maxBuffer: 1 << 28 }).toString().split('\0').filter(Boolean);
  const files = [];
  let excluded = 0;
  for (const f of new Set(listed)) {
    if (f.startsWith('.har/')) continue;
    let st;
    try { st = fs.lstatSync(path.join(env.WORK_DIR, f)); } catch { continue; }
    if (!st.isFile()) continue;
    if (patterns.some((re) => re.test(f))) { excluded++; continue; }
    files.push(f);
  }
  if (files.length === 0) process.stderr.write('==> [secrets-trufflehog agent-' + env.AGENT_ID + '] No files to scan\n');

  const flags = ['filesystem', '--json', '--no-update', '--no-color'];
  if (!verify) flags.push('--no-verification');
  if (env.RESULTS) flags.push('--results=' + env.RESULTS);
  const command = (batch) => env.RUNNER === 'native'
    ? [env.TRUFFLEHOG_BIN, [...flags, ...batch]]
    : ['docker', ['run', '--rm', ...(verify ? [] : ['--network', 'none']),
        '-v', env.WORK_DIR + ':/scan:ro', '-w', '/scan', env.TRUFFLEHOG_IMAGE, ...flags, ...batch]];

  const results = [];
  let log = '';
  const BATCH = 1000;
  for (let i = 0; i < files.length; i += BATCH) {
    const [cmd, args] = command(files.slice(i, i + BATCH));
    const r = spawnSync(cmd, args, { cwd: env.WORK_DIR, maxBuffer: 1 << 28 });
    log += String(r.stderr || '') + (r.error ? String(r.error) + '\n' : '');
    if (r.status !== 0) {
      fs.writeFileSync(env.SCAN_LOG, log);
      return fail('trufflehog exited ' + (r.status ?? r.error) + ', see .har/artifacts/secrets-trufflehog/trufflehog.log',
        { files_scanned: i });
    }
    for (const line of String(r.stdout).split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const r = JSON.parse(line);
        if (r.DetectorName) results.push(r);
      } catch { /* not a result line */ }
    }
  }
  fs.writeFileSync(env.SCAN_LOG, log);

  const findings = results.map((r) => ({
    detector: r.DetectorName,
    status: r.Verified ? 'verified' : r.VerificationError ? 'unknown' : 'unverified',
    file: String(r.SourceMetadata?.Data?.Filesystem?.file ?? ''),
    line: r.SourceMetadata?.Data?.Filesystem?.line,
    decoder: r.DecoderName,
    rotation_guide: r.ExtraData?.rotation_guide,
  }));
  const RANK = { verified: 0, unknown: 1, unverified: 2 };
  findings.sort((a, b) => RANK[a.status] - RANK[b.status]);
  const byStatus = {};
  for (const f of findings) byStatus[f.status] = (byStatus[f.status] || 0) + 1;
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ findings }, null, 2) + '\n');

  const status = findings.length ? 'fail' : 'pass';
  emit({
    status,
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
