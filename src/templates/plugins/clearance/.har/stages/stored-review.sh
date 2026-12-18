#!/usr/bin/env bash
# Clearance store check for an agent slot.
# Reads the review already stored for the slot's commit range (clearance list
# and clearance show --json) and fails when a finding at or above the gate is
# still pending, or accepted and not applied.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/stored-review.sh <agent-id>
# (or: har env run-stage stored-review)
#
# Prerequisite: the clearance command from Clearance for macOS, on PATH.
# The stage reads the local review store. It does not start a review.
#
# Config (.har/harness.env, all optional):
#   HARNESS_CLEARANCE_GATE=must-fix|should-fix|nit   lowest blocking severity (default must-fix)
#   HARNESS_CLEARANCE_TIMEOUT_MS=                    time limit for the clearance commands (default 60s)
#   HARNESS_CLEARANCE_BIN=                           CLI to run (default clearance on PATH)
#
# Files: <work dir>/.har/artifacts/stored-review/ (see ./.har/stages/CLEARANCE.md)
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STAGES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: stored-review.sh <agent-id>}}"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node not found. The stored-review stage needs Node.js >= 18." >&2
  exit 1
fi

WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

START=$(now_ms)
set +e
OUTPUT="$(AGENT_ID="$AGENT_ID" WORK_DIR="$WORK_DIR" HAR_HARNESS_DIR="$HARNESS_DIR" \
  HARNESS_CLEARANCE_GATE="${HARNESS_CLEARANCE_GATE:-}" \
  HARNESS_CLEARANCE_TIMEOUT_MS="${HARNESS_CLEARANCE_TIMEOUT_MS:-}" \
  HARNESS_CLEARANCE_BIN="${HARNESS_CLEARANCE_BIN:-}" \
  node "$STAGES_DIR/stored-review.cjs" run)"
EXIT=$?
set -e
END=$(now_ms)

printf '%s' "$OUTPUT" | AGENT_ID="$AGENT_ID" DURATION_MS="$(( END - START ))" node -e "
let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  let out;
  try {
    out = JSON.parse(s);
  } catch {
    out = { status: 'fail', stageId: 'stored-review', kind: 'test', error: 'stored-review.cjs crashed, see stderr' };
  }
  out.agent_id = Number(process.env.AGENT_ID);
  out.durationMs = Math.max(0, Number(process.env.DURATION_MS));
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
});
"
exit "$EXIT"
