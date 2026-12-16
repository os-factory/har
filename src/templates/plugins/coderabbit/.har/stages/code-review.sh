#!/usr/bin/env bash
# CodeRabbit code review check for an agent slot.
# The coding agent runs `coderabbit review --agent` and saves its output; this
# stage checks that the saved review covers the session as it is now, finished,
# and has no finding at or above the gate left unfixed or undeclined.
# HAR never calls a model: this stage never runs CodeRabbit.
# Outputs JSON to stdout, human-readable progress and actions to stderr.
#
# Usage: ./.har/stages/code-review.sh <agent-id>
#   (or: har env run-stage <agent-id> code-review)
#
# Config (.har/harness.env, optional):
#   CODE_REVIEW_GATE=critical|major|minor|trivial|info   lowest blocking severity (default major)
#
# Files: <work dir>/.har/artifacts/code-review/ (see ./.har/stages/CODERABBIT.md)
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STAGES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: code-review.sh <agent-id>}}"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node not found. The code-review stage needs Node.js >= 18." >&2
  exit 1
fi

WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

START=$(now_ms)
set +e
OUTPUT="$(AGENT_ID="$AGENT_ID" WORK_DIR="$WORK_DIR" HAR_HARNESS_DIR="$HARNESS_DIR" \
  CODE_REVIEW_GATE="${CODE_REVIEW_GATE:-}" node "$STAGES_DIR/code-review.cjs" run)"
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
    out = { status: 'fail', stageId: 'code-review', kind: 'custom', error: 'code-review.cjs crashed, see stderr' };
  }
  out.agent_id = Number(process.env.AGENT_ID);
  out.durationMs = Math.max(0, Number(process.env.DURATION_MS));
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
});
"
exit "$EXIT"
