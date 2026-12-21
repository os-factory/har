#!/usr/bin/env bash
# CodeRabbit code review for an agent slot.
# Runs `coderabbit review --agent` on the slot's diff (everything since the slot's
# base commit, uncommitted and untracked files included), saves the findings, and
# fails when the review is incomplete or reports a finding at or above the gate
# that is not declined with a reason.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/code-review.sh <agent-id>
#   (or: har env run-stage <agent-id> code-review)
#
# Prerequisite: the CodeRabbit CLI, signed in (coderabbit auth login).
# The CLI uploads the diff to CodeRabbit, where a model reviews it.
#
# Config (.har/harness.env, all optional):
#   HARNESS_CODERABBIT_GATE=critical|major|minor|trivial|info   lowest blocking severity (default major)
#   HARNESS_CODERABBIT_TIMEOUT_MS=<ms>                          review time limit (default 25 minutes)
#   HARNESS_CODERABBIT_BIN=<path>                                CLI to run (default coderabbit on PATH)
#   HARNESS_CODERABBIT_REGION=us|eu                              region for CODERABBIT_API_KEY (default us)
#
# Environment (shell or CI secret, never .har/harness.env):
#   CODERABBIT_API_KEY=<key>   review with this Agentic API key instead of a saved sign-in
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
  HARNESS_CODERABBIT_GATE="${HARNESS_CODERABBIT_GATE:-}" HARNESS_CODERABBIT_TIMEOUT_MS="${HARNESS_CODERABBIT_TIMEOUT_MS:-}" \
  HARNESS_CODERABBIT_BIN="${HARNESS_CODERABBIT_BIN:-}" HARNESS_CODERABBIT_REGION="${HARNESS_CODERABBIT_REGION:-}" node "$STAGES_DIR/code-review.cjs" run)"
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
    out = { status: 'fail', stageId: 'code-review', kind: 'test', error: 'code-review.cjs crashed, see stderr' };
  }
  out.agent_id = Number(process.env.AGENT_ID);
  out.durationMs = Math.max(0, Number(process.env.DURATION_MS));
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
});
"
exit "$EXIT"
