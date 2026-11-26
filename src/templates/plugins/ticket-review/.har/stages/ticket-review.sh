#!/usr/bin/env bash
# Ticket review for an agent slot.
# Pulls the bound ticket's acceptance criteria, then checks the agent's
# per-criterion assessment (result + evidence) against the session diff.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/ticket-review.sh <agent-id> [--refresh]
#   --refresh  re-pull criteria from the ticket (overwrites criteria.json)
#
# Inputs (all optional — with none, the stage skips and passes):
#   HAR_WORK_URL                 exported by har at launch / work-bind (GitHub issues via gh)
#   TICKET_REVIEW_CRITERIA_FILE  manual fallback: a markdown or JSON file of criteria
#   TICKET_REVIEW_STRICT=1       fail verify on unmet / partial / unassessed criteria
#
# Files (per slot, under the work dir; mirrored to the main checkout's
# .har/artifacts/ticket-review/ for har env artifacts):
#   .har/artifacts/ticket-review/criteria.json    pulled criteria (edit to correct)
#   .har/artifacts/ticket-review/assessment.json  filled by the coding agent
#   .har/artifacts/ticket-review/report.json|md   rendered by this stage
#
# See: ./.har/stages/TICKET-REVIEW.md
set -euo pipefail

# 1.0 stage surface: the runner exports WORK_DIR, ENV_FILE, AGENT_ID and
# HAR_HARNESS_DIR, with harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STAGES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: ticket-review.sh <agent-id> [--refresh]}}"
[ "$#" -gt 0 ] && shift

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node not found — the ticket-review stage needs Node.js >= 18." >&2
  exit 1
fi

WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID} — run har env launch ${AGENT_ID} first}"

if [ -n "${HAR_WORK_URL:-}" ] && [[ "$HAR_WORK_URL" == https://github.com/* ]] && ! command -v gh >/dev/null 2>&1; then
  echo "==> [ticket-review] gh CLI not found — install it (brew install gh) and run gh auth login to read GitHub issues." >&2
fi

START=$(now_ms)
set +e
OUTPUT="$(AGENT_ID="$AGENT_ID" WORK_DIR="$WORK_DIR" HAR_HARNESS_DIR="$HARNESS_DIR" \
  node "$STAGES_DIR/ticket-review.cjs" run "$@")"
EXIT=$?
set -e
END=$(now_ms)

# Add timing to the JSON result the node script printed.
printf '%s' "$OUTPUT" | node -e "
let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  let out;
  try {
    out = JSON.parse(s);
  } catch {
    out = { status: 'fail', stageId: 'ticket-review', kind: 'custom', error: 'ticket-review.cjs crashed — see stderr' };
  }
  out.agent_id = Number('$AGENT_ID');
  out.durationMs = Math.max(0, $END - $START);
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
});
"
exit "$EXIT"
