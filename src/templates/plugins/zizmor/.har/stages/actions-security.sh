#!/usr/bin/env bash
# zizmor GitHub Actions security audit for an agent slot.
# Audits every GitHub Actions workflow and composite action in the agent work
# dir (.gitignore respected), offline, and writes a JSON findings report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/actions-security.sh <agent-id>
#
# Prerequisite: zizmor on PATH (brew/pipx/uv/cargo install zizmor), or Docker
# (the stage runs the official ghcr.io/zizmorcore/zizmor image).
# Accepted findings come from zizmor.yml or .github/zizmor.yml; the failure
# threshold from HARNESS_ZIZMOR_SEVERITY in .har/harness.env (default:
# informational, so every finding fails, like zizmor's own exit code).
# No GitHub token is used: zizmor runs with --offline.
# See: ./.har/stages/ZIZMOR.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: actions-security.sh <agent-id>}}"
ZIZMOR_IMAGE="ghcr.io/zizmorcore/zizmor:1.33.1"
SEVERITY="${HARNESS_ZIZMOR_SEVERITY:-informational}"
ZIZMOR_BIN="${HARNESS_ZIZMOR_BIN:-zizmor}"

log() { echo "==> [actions-security agent-$AGENT_ID] $*" >&2; }

# ── Preflight ─────────────────────────────────────────────────────────────────
case "$SEVERITY" in
  informational|low|medium|high) ;;
  *)
    echo "Error: HARNESS_ZIZMOR_SEVERITY must be informational, low, medium or high (got '$SEVERITY')." >&2
    exit 1
    ;;
esac

if command -v "$ZIZMOR_BIN" >/dev/null 2>&1; then
  RUNNER=native
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
else
  echo "Error: $ZIZMOR_BIN not found on PATH and Docker is not running." >&2
  echo "  Start Docker (the stage then runs ${ZIZMOR_IMAGE})" >&2
  echo "  Or install it: brew install zizmor, pipx install zizmor, uv tool install zizmor," >&2
  echo "  or cargo install --locked zizmor (see https://docs.zizmor.sh/installation/)" >&2
  echo "  Then re-run: ./.har/stages/actions-security.sh ${AGENT_ID}" >&2
  exit 1
fi

# ── Artifact directory (main repo root, not the worktree) ─────────────────────
ARTIFACT_DIR="$REPO_ROOT/.har/artifacts/actions-security"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/zizmor.log"
rm -f "$REPORT_PATH" "$SCAN_LOG"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Audit and report ──────────────────────────────────────────────────────────
# zizmor exit codes: 0 (clean), 10 to 14 (findings, by highest severity),
# 3 (no workflows or actions found), anything else is a tool error. Findings at
# or above HARNESS_ZIZMOR_SEVERITY fail; the rest stay in the report.
log "zizmor ($RUNNER, offline) on $WORK_DIR, failing at $SEVERITY"

REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" \
RUNNER="$RUNNER" SEVERITY="$SEVERITY" ZIZMOR_BIN="$ZIZMOR_BIN" ZIZMOR_IMAGE="$ZIZMOR_IMAGE" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const { spawnSync } = require('child_process');
const env = process.env;
const RANK = { unknown: 0, informational: 0, low: 1, medium: 2, high: 3 };
const start = Date.now();

// Offline, and no token reaches zizmor in either mode (Docker gets no env).
const args = ['--offline', '--format', 'json', '--no-progress', '--color', 'never', '.'];
const childEnv = { ...process.env };
for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'ZIZMOR_GITHUB_TOKEN']) delete childEnv[k];
const [cmd, cmdArgs] = env.RUNNER === 'native'
  ? [env.ZIZMOR_BIN, args]
  : ['docker', ['run', '--rm', '-v', env.WORK_DIR + ':/mnt:ro', '-w', '/mnt', env.ZIZMOR_IMAGE, ...args]];
const r = spawnSync(cmd, cmdArgs, { cwd: env.WORK_DIR, env: childEnv, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const code = r.status === null ? 127 : r.status;
fs.writeFileSync(env.SCAN_LOG, (r.stderr || '') + (r.error ? String(r.error) + '\n' : ''));

let raw = null;
let error;
let note;
if (code === 3) {
  raw = [];
  note = 'no GitHub Actions workflows or actions found, nothing to audit';
} else if (code === 0 || (code >= 10 && code <= 14)) {
  try { raw = JSON.parse(r.stdout); } catch { /* not JSON: tool error */ }
  if (!Array.isArray(raw)) { raw = null; error = 'zizmor printed no JSON report (exit ' + code + '), see .har/artifacts/actions-security/zizmor.log'; }
} else {
  const lines = (r.stderr || String(r.error || '')).split('\n').filter((l) => /^(error|fatal|\s+\d+:)/.test(l));
  error = 'zizmor failed (exit ' + code + ')' + (lines.length ? ': ' + lines.join(' ').replace(/\s+/g, ' ').trim() : '') +
    ', see .har/artifacts/actions-security/zizmor.log';
}
if (raw) fs.writeFileSync(env.REPORT_PATH, JSON.stringify(raw, null, 2) + '\n');

const findings = (raw || []).filter((f) => !f.ignored).map((f) => {
  const loc = (f.locations || []).find((l) => l.symbolic && l.symbolic.kind === 'Primary') || (f.locations || [])[0] || {};
  const key = (loc.symbolic && loc.symbolic.key) || {};
  const file = (key.Local && key.Local.verbatim_path) || '';
  const start = loc.concrete && loc.concrete.location && loc.concrete.location.start_point;
  return {
    rule: f.ident,
    severity: String(f.determinations.severity).toLowerCase(),
    confidence: String(f.determinations.confidence).toLowerCase(),
    file: file.replace(/^(\/mnt\/|\.\/)/, ''),
    line: start ? start.row + 1 : undefined,
    message: f.desc + (loc.symbolic && loc.symbolic.annotation ? ': ' + loc.symbolic.annotation : ''),
  };
});
const failing = findings.filter((f) => (RANK[f.severity] ?? 0) >= RANK[env.SEVERITY]);
const status = error ? 'error' : failing.length ? 'fail' : 'pass';
const bySeverity = {};
for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
const out = {
  status,
  stageId: 'actions-security',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Date.now() - start,
  runner: env.RUNNER,
  offline: true,
  severity: env.SEVERITY,
  findings_count: findings.length,
  failing_count: failing.length,
  by_severity: bySeverity,
  findings: failing.concat(findings.filter((f) => !failing.includes(f))).slice(0, 50),
  note,
  error,
  artifacts: [{ path: '.har/artifacts/actions-security', kind: 'directory' }],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exitCode = status === 'pass' ? 0 : 1;
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "actions-security failed, see $REPORT_PATH and $SCAN_LOG"
  tail -5 "$SCAN_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
