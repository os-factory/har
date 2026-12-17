#!/usr/bin/env bash
# OSV-Scanner dependency vulnerability scan for an agent slot.
# Checks every lockfile in the agent work dir (.gitignore respected) against
# the OSV vulnerability database and writes a JSON findings report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/dependency-scan.sh <agent-id>
#
# Prerequisite: osv-scanner on PATH (brew install osv-scanner), or Docker (the
# stage runs the official ghcr.io/google/osv-scanner image).
# Accepted vulnerabilities live in osv-scanner.toml; the failure threshold in
# HARNESS_OSV_SEVERITY in .har/harness.env (default: low, so every finding fails).
# See: ./.har/stages/OSV-SCANNER.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: dependency-scan.sh <agent-id>}}"
OSV_IMAGE="ghcr.io/google/osv-scanner:v2.8.0"
SEVERITY="${HARNESS_OSV_SEVERITY:-low}"
OFFLINE="${HARNESS_OSV_OFFLINE:-0}"
OSV_BIN="${HARNESS_OSV_BIN:-osv-scanner}"
DB_DIR="${OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY:-$HOME/.cache/osv-scanner}"

log() { echo "==> [dependency-scan agent-$AGENT_ID] $*" >&2; }

# ── Preflight ─────────────────────────────────────────────────────────────────
case "$SEVERITY" in
  low|medium|high|critical) ;;
  *)
    echo "Error: HARNESS_OSV_SEVERITY must be low, medium, high or critical (got '$SEVERITY')." >&2
    exit 1
    ;;
esac

if command -v "$OSV_BIN" >/dev/null 2>&1; then
  RUNNER=native
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
else
  echo "Error: $OSV_BIN not found on PATH and Docker is not running." >&2
  echo "  Start Docker (the stage then runs ${OSV_IMAGE})" >&2
  echo "  Or install it: brew install osv-scanner, go install github.com/google/osv-scanner/v2/cmd/osv-scanner@latest," >&2
  echo "  or a release binary from https://github.com/google/osv-scanner/releases" >&2
  echo "  Then re-run: ./.har/stages/dependency-scan.sh ${AGENT_ID}" >&2
  exit 1
fi

# ── Artifact directory (main repo root, not the worktree) ─────────────────────
ARTIFACT_DIR="$REPO_ROOT/.har/artifacts/dependency-scan"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/osv-scanner.log"
rm -f "$REPORT_PATH" "$SCAN_LOG"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# A relative database path is relative to the work dir, as it is for osv-scanner run there.
case "$DB_DIR" in /*) ;; *) DB_DIR="$WORK_DIR/$DB_DIR" ;; esac
if [ "$OFFLINE" = "1" ] && [ ! -d "$DB_DIR" ]; then
  echo "Error: HARNESS_OSV_OFFLINE=1 but there is no local OSV database in $DB_DIR." >&2
  echo "  Download one zip per ecosystem you use, for example npm:" >&2
  echo "  mkdir -p \"$DB_DIR/osv-scalibr/npm\" && curl -fsSL -o \"$DB_DIR/osv-scalibr/npm/all.zip\" https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip" >&2
  echo "  Or set OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY in .har/harness.env to where it lives. See .har/stages/OSV-SCANNER.md" >&2
  exit 1
fi

# ── Scan ──────────────────────────────────────────────────────────────────────
# Recursive source scan. osv-scanner.toml files are read per directory, as the
# tool documents. --allow-no-lockfiles makes a repo with nothing to scan pass;
# --all-packages lists clean lockfiles too, so the summary can count them.
ARGS=(scan source -r --all-packages --allow-no-lockfiles --format json)
[ "$OFFLINE" = "1" ] && ARGS+=(--offline)

MODE=online
[ "$OFFLINE" = "1" ] && MODE="offline ($DB_DIR)"
log "osv-scanner ($RUNNER, $MODE) on $WORK_DIR, failing at $SEVERITY"
START_MS=$(node -e 'process.stdout.write(String(Date.now()))')

set +e
if [ "$RUNNER" = native ]; then
  export OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY="$DB_DIR"
  (cd "$WORK_DIR" && "$OSV_BIN" "${ARGS[@]}" .) >"$REPORT_PATH" 2>"$SCAN_LOG"
else
  DOCKER_ARGS=(run --rm -v "$WORK_DIR:/src:ro" -w /src)
  if [ "$OFFLINE" = "1" ]; then
    DOCKER_ARGS+=(-v "$DB_DIR:/osv-db:ro" -e OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=/osv-db)
  fi
  docker "${DOCKER_ARGS[@]}" "$OSV_IMAGE" "${ARGS[@]}" . >"$REPORT_PATH" 2>"$SCAN_LOG"
fi
OSV_EXIT=$?
set -e

# ── Report ────────────────────────────────────────────────────────────────────
# Exit codes: 0 no vulnerabilities, 1 vulnerabilities found, anything else is
# a tool error (bad config, missing local database, network failure). A
# scan that skipped an ecosystem still exits 1 but logs "Error running ...",
# so the log is checked too.
# Each finding is an OSV group (one vulnerability and its aliases) with the
# highest CVSS score OSV knows for it. A finding without a score always fails.
REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" RUNNER="$RUNNER" \
SEVERITY="$SEVERITY" OFFLINE="$OFFLINE" OSV_EXIT="$OSV_EXIT" START_MS="$START_MS" node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const env = process.env;
const MIN = { low: 0, medium: 4, high: 7, critical: 9 };
const level = (score) => score >= 9 ? 'critical' : score >= 7 ? 'high' : score >= 4 ? 'medium' : 'low';
const rel = (p) => String(p || '').replace(/^\/src\//, '').replace(env.WORK_DIR + '/', '');

let report = null;
try { report = JSON.parse(fs.readFileSync(env.REPORT_PATH, 'utf8')); } catch { /* tool error */ }
const code = Number(env.OSV_EXIT);
const results = (report && Array.isArray(report.results)) ? report.results : [];

const findings = [];
let packages = 0;
for (const r of results) {
  for (const p of r.packages || []) {
    packages++;
    const vulns = new Map((p.vulnerabilities || []).map((v) => [v.id, v]));
    for (const g of p.groups || []) {
      const score = g.max_severity === '' || g.max_severity == null ? null : Number(g.max_severity);
      const first = vulns.get(g.ids[0]) || {};
      findings.push({
        id: g.ids[0],
        aliases: (g.aliases || []).filter((a) => a !== g.ids[0]),
        package: p.package.name,
        version: p.package.version,
        ecosystem: p.package.ecosystem,
        lockfile: rel(r.source && r.source.path),
        score,
        level: score == null || Number.isNaN(score) ? 'unknown' : level(score),
        summary: String(first.summary || '').slice(0, 160),
      });
    }
  }
}
const failing = findings.filter((f) => f.level === 'unknown' || f.score >= MIN[env.SEVERITY]);
const logText = fs.existsSync(env.SCAN_LOG) ? fs.readFileSync(env.SCAN_LOG, 'utf8') : '';
const toolError = !report || (code !== 0 && code !== 1) || /^Error /m.test(logText);
const status = toolError ? 'error' : failing.length ? 'fail' : 'pass';
const byLevel = {};
for (const f of findings) byLevel[f.level] = (byLevel[f.level] || 0) + 1;
const out = {
  status,
  stageId: 'dependency-scan',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Date.now() - Number(env.START_MS),
  runner: env.RUNNER,
  database: env.OFFLINE === '1' ? 'local' : 'osv.dev',
  severity: env.SEVERITY,
  lockfiles: results.length,
  packages,
  findings_count: findings.length,
  failing_count: failing.length,
  by_level: byLevel,
  findings: failing.concat(findings.filter((f) => !failing.includes(f))).slice(0, 50),
  error: toolError
    ? 'osv-scanner exited ' + code + ' and could not check every package, see .har/artifacts/dependency-scan/osv-scanner.log'
    : undefined,
  artifacts: [{ path: '.har/artifacts/dependency-scan', kind: 'directory' }],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exitCode = status === 'pass' ? 0 : 1;
JS

# Accepted vulnerabilities and their reasons, as osv-scanner logs them.
grep 'filtered out because' "$SCAN_LOG" 2>/dev/null | sed 's/^/    accepted: /' >&2 || true
if [ "$STAGE_EXIT" != "0" ]; then
  log "dependency-scan failed, see $REPORT_PATH and $SCAN_LOG"
  grep -Ev '^(Scanning|Starting|Scanned|End status|Loaded)' "$SCAN_LOG" 2>/dev/null | tail -5 | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
