#!/usr/bin/env bash
# Grype dependency vulnerability scan for an agent slot.
# Scans the agent work dir (dir:, lockfiles and installed packages) for known
# vulnerabilities and writes a JSON report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/grype-scan.sh <agent-id>
#
# Prerequisite: grype on PATH (brew install grype), or Docker (the stage runs
# the official anchore/grype image).
# Accepted findings come from .grype.yaml (ignore rules); the failure threshold
# from HARNESS_GRYPE_SEVERITY in .har/harness.env (default: high).
# See: ./.har/stages/GRYPE.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: grype-scan.sh <agent-id>}}"
GRYPE_IMAGE="anchore/grype:v0.124.0"
SEVERITY="${HARNESS_GRYPE_SEVERITY:-high}"
GRYPE_BIN="${HARNESS_GRYPE_BIN:-grype}"
# The vulnerability database (about 1 GB on disk) is shared by every slot and repo.
CACHE_DIR="${HARNESS_GRYPE_CACHE_DIR:-$HOME/.cache/har/grype}"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }

log() { echo "==> [grype-scan agent-$AGENT_ID] $*" >&2; }

# ── Preflight ─────────────────────────────────────────────────────────────────
case "$SEVERITY" in
  negligible|low|medium|high|critical) ;;
  *)
    echo "Error: HARNESS_GRYPE_SEVERITY must be negligible, low, medium, high or critical (got '$SEVERITY')." >&2
    exit 1
    ;;
esac

if command -v "$GRYPE_BIN" >/dev/null 2>&1; then
  RUNNER=native
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
else
  echo "Error: $GRYPE_BIN not found on PATH and Docker is not running." >&2
  echo "  Start Docker (the stage then runs ${GRYPE_IMAGE})" >&2
  echo "  Or install it: brew install grype, or a release binary from" >&2
  echo "  https://github.com/anchore/grype/releases" >&2
  echo "  Then re-run: ./.har/stages/grype-scan.sh ${AGENT_ID}" >&2
  exit 1
fi

# ── Artifact directory (main repo root, not the worktree) ─────────────────────
ARTIFACT_DIR="$REPO_ROOT/.har/artifacts/grype-scan"
mkdir -p "$ARTIFACT_DIR" "$CACHE_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/grype.log"
rm -f "$REPORT_PATH" "$SCAN_LOG"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Scan ──────────────────────────────────────────────────────────────────────
# Grype runs from the work dir so it reads the work dir's .grype.yaml (ignore
# rules reviewed with the change). It keeps its database in CACHE_DIR, refreshes
# it when a newer build is published, and skips its own update check. stdin is
# closed so grype never waits on it. HAR's own .har/ folder (the slot's Python
# venv, for one) is not part of the project and is skipped.
NAME="$(basename "$WORK_DIR")"

log "grype ($RUNNER) on $WORK_DIR, failing at $SEVERITY, database in $CACHE_DIR"
START=$(now_ms)
set +e
if [ "$RUNNER" = native ]; then
  (cd "$WORK_DIR" && GRYPE_DB_CACHE_DIR="$CACHE_DIR" GRYPE_CHECK_FOR_APP_UPDATE=false "$GRYPE_BIN" dir:. --name "$NAME" --exclude ./.har -o json) </dev/null >"$REPORT_PATH" 2>"$SCAN_LOG"
else
  # Other GRYPE_* settings from the environment or harness.env reach the
  # container too. It runs as the current user so the cache stays user-owned.
  DOCKER_ENV=()
  while IFS= read -r var; do DOCKER_ENV+=(-e "$var"); done < <(env | sed -n 's/^\(GRYPE_[A-Z0-9_]*\)=.*/\1/p')
  docker run --rm --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,mode=1777 -e HOME=/tmp \
    ${DOCKER_ENV[@]+"${DOCKER_ENV[@]}"} -e GRYPE_DB_CACHE_DIR=/cache -e GRYPE_CHECK_FOR_APP_UPDATE=false \
    -v "$CACHE_DIR:/cache" -v "$WORK_DIR:/work:ro" -w /work \
    "$GRYPE_IMAGE" dir:. --name "$NAME" --exclude ./.har -o json </dev/null >"$REPORT_PATH" 2>"$SCAN_LOG"
fi
SCAN_EXIT=$?
set -e
END=$(now_ms)

# ── Output ────────────────────────────────────────────────────────────────────
# The threshold is applied here, so HARNESS_GRYPE_SEVERITY decides and a
# fail-on-severity in .grype.yaml (non-zero exit with a report) does not. A
# report that is not grype JSON means the tool failed.
REPORT_PATH="$REPORT_PATH" SCAN_EXIT="$SCAN_EXIT" TOTAL_MS="$(( END - START ))" AGENT_ID="$AGENT_ID" \
RUNNER="$RUNNER" SEVERITY="$SEVERITY" node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const env = process.env;
const RANK = { unknown: 0, negligible: 1, low: 2, medium: 3, high: 4, critical: 5 };
const rank = (s) => RANK[String(s).toLowerCase()] || 0;
let report = null;
try {
  const parsed = JSON.parse(fs.readFileSync(env.REPORT_PATH, 'utf8'));
  if (Array.isArray(parsed.matches)) report = parsed;
} catch { /* not JSON: tool error */ }
const code = Number(env.SCAN_EXIT);
const toolError = !report;
const finding = (m) => ({
  id: m.vulnerability.id,
  severity: m.vulnerability.severity,
  package: m.artifact.name,
  version: m.artifact.version,
  type: m.artifact.type,
  location: String(m.artifact.locations?.[0]?.path || '').replace(/^\//, ''),
  fixed_in: m.vulnerability.fix?.versions?.length ? m.vulnerability.fix.versions : undefined,
  aliases: (m.relatedVulnerabilities || []).map((r) => r.id).filter((id) => id !== m.vulnerability.id),
});
const findings = (report?.matches || []).map(finding)
  .sort((a, b) => rank(b.severity) - rank(a.severity) || a.id.localeCompare(b.id) || a.package.localeCompare(b.package));
const ignored = (report?.ignoredMatches || []).map((m) => ({
  ...finding(m), reason: (m.appliedIgnoreRules || []).map((r) => r.reason).filter(Boolean).join('; ') || undefined,
}));
const failing = findings.filter((f) => rank(f.severity) >= RANK[env.SEVERITY]);
const bySeverity = {};
for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
const db = report?.descriptor?.db?.status || {};
const built = Date.parse(db.built);
const status = toolError ? 'error' : failing.length ? 'fail' : 'pass';
const out = {
  status,
  stageId: 'grype-scan',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Number(env.TOTAL_MS),
  runner: env.RUNNER,
  grype_version: report?.descriptor?.version,
  severity: env.SEVERITY,
  db: report ? { built: db.built, age_hours: Number.isNaN(built) ? undefined : Math.round((Date.now() - built) / 36e5), schema: db.schemaVersion } : undefined,
  matches_count: findings.length,
  failing_count: failing.length,
  ignored_count: ignored.length,
  by_severity: bySeverity,
  findings: findings.slice(0, 50),
  ignored: ignored.length ? ignored.slice(0, 50) : undefined,
  error: toolError ? 'grype exited ' + code + ' without a report, see .har/artifacts/grype-scan/grype.log' : undefined,
  artifacts: [{ path: '.har/artifacts/grype-scan', kind: 'directory' }],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.stderr.write(`==> [grype-scan agent-${env.AGENT_ID}] ${findings.length} match(es), ${failing.length} at or above ${env.SEVERITY}; database built ${db.built || 'unknown'}\n`);
process.exitCode = status === 'pass' ? 0 : 1;
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "grype-scan failed, see $REPORT_PATH and $SCAN_LOG"
  tail -5 "$SCAN_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done in $(( END - START ))ms"
exit 0
