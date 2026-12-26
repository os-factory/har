#!/usr/bin/env bash
# Qodo local review for an agent slot.
# Reviews the slot's local diff with the Qodo CLI and writes the findings.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/local-review.sh <agent-id>
#
# The Qodo CLI sends the diff to Qodo's review engine. Set HARNESS_QODO_SKIP=1
# to pass without sending it. See .har/stages/QODO.md.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"
CJS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/local-review.cjs"

AGENT_ID="${1:-${AGENT_ID:?Usage: local-review.sh <agent-id>}}"

# A direct run (./.har/stages/local-review.sh <id>) has no runner exports.
# The slot file from `har env launch` names the work dir; the runner path skips this.
direct_slot=0
if [ -z "${WORK_DIR:-}" ] || [ -z "${ENV_FILE:-}" ]; then
  slot_file="$HARNESS_DIR/slots/agent-${AGENT_ID}.json"
  if [ -f "$slot_file" ]; then
    resolved=$(node -e 'const fs=require("fs"); const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if (s && typeof s.workDir==="string" && s.status!=="completed") process.stdout.write(s.workDir);' "$slot_file" || true)
    if [ -n "$resolved" ]; then
      WORK_DIR="${WORK_DIR:-$resolved}"
      ENV_FILE="${ENV_FILE:-$WORK_DIR/.env.agent.${AGENT_ID}}"
      direct_slot=1
    fi
  fi
fi

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }

log() { echo "==> [local-review agent-$AGENT_ID] $*" >&2; }

install_hint() {
  echo "Error: qodo CLI not found." >&2
  echo "  Install the Qodo Agentic Toolbox (Node.js 20 or newer):" >&2
  echo "    curl -fsSL https://get.qodo.ai | sh" >&2
  echo "  Then sign in: qodo login" >&2
  echo "  Then re-run: ./.har/stages/local-review.sh ${AGENT_ID}" >&2
}

START=$(now_ms)
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/local-review"
mkdir -p "$ARTIFACT_DIR"
RAW="$ARTIFACT_DIR/review.json"
LOG="$ARTIFACT_DIR/review.log"
rm -f "$RAW" "$LOG"

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

if [ "$direct_slot" = 1 ]; then
  set -a
  # shellcheck disable=SC1090
  [ -f "$HARNESS_DIR/harness.env" ] && . "$HARNESS_DIR/harness.env"
  # shellcheck disable=SC1090
  [ -f "$ENV_FILE" ] && . "$ENV_FILE"
  set +a
fi

qodo_exit=0
BASE_SHA=""
effort="${HARNESS_QODO_EFFORT:-auto}"

emit() {
  local mode="$1"
  local end code
  end=$(now_ms)
  TOTAL_MS=$((end - START))
  set +e
  QODO_MODE="$mode" \
    QODO_RAW="$RAW" \
    QODO_EXIT="${qodo_exit:-0}" \
    QODO_BASE="${BASE_SHA:-}" \
    QODO_EFFORT="${effort:-}" \
    TOTAL_MS="$TOTAL_MS" \
    AGENT_ID="$AGENT_ID" \
    HARNESS_QODO_FAIL_ON="${HARNESS_QODO_FAIL_ON:-}" \
    node "$CJS"
  code=$?
  set -e
  exit "$code"
}

if [ "${HARNESS_QODO_SKIP:-}" = "1" ] || [ "${HARNESS_QODO_SKIP:-}" = "true" ]; then
  log "HARNESS_QODO_SKIP is set; not sending the diff"
  printf '%s\n' '{"skipped":true}' >"$RAW"
  emit skip
fi

# ── Comparison base ───────────────────────────────────────────────────────────
ancestor_cmd=merge-base
if [ -n "${HARNESS_QODO_BASE:-}" ]; then
  if ! BASE_SHA=$(git -C "$WORK_DIR" rev-parse --verify "${HARNESS_QODO_BASE}^{commit}" 2>/dev/null); then
    echo "Error: HARNESS_QODO_BASE does not resolve: ${HARNESS_QODO_BASE}" >&2
    exit 1
  fi
else
  upstream=$(git -C "$WORK_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || true)
  candidate="$upstream"
  if [ -z "$candidate" ]; then
    for ref in origin/main origin/master main master; do
      if git -C "$WORK_DIR" rev-parse --verify --quiet "$ref" >/dev/null 2>&1; then
        candidate=$ref
        break
      fi
    done
  fi
  if [ -n "$candidate" ]; then
    BASE_SHA=$(git -C "$WORK_DIR" "$ancestor_cmd" HEAD "$candidate" 2>/dev/null || true)
  fi
  if [ -z "$BASE_SHA" ]; then
    BASE_SHA=$(git -C "$WORK_DIR" rev-parse --verify HEAD)
    log "No upstream base; comparing against HEAD. Qodo's engine needs that commit on the remote."
  fi
fi

if [ -n "${HARNESS_QODO_PATHS:-}" ]; then
  # shellcheck disable=SC2206
  PATHSPECS=(${HARNESS_QODO_PATHS})
else
  PATHSPECS=(. ':(exclude).har' ':(exclude).qodo')
fi

if ! diff_names=$(git -C "$WORK_DIR" diff --name-only "$BASE_SHA" -- "${PATHSPECS[@]}"); then
  echo "Error: git diff failed against ${BASE_SHA}" >&2
  exit 1
fi
if ! untracked_names=$(git -C "$WORK_DIR" ls-files --others --exclude-standard -- "${PATHSPECS[@]}"); then
  echo "Error: git ls-files failed" >&2
  exit 1
fi
change_names=$(printf '%s\n%s\n' "$diff_names" "$untracked_names" | sed '/^$/d')
if [ -z "$change_names" ]; then
  log "Nothing to review against ${BASE_SHA:0:12}"
  printf '%s\n' '{"findings":[],"reason":"nothing to review"}' >"$RAW"
  emit empty
fi

change_count=$(printf '%s\n' "$change_names" | wc -l | tr -d ' ')
log "Reviewing ${change_count} path(s) against ${BASE_SHA:0:12} (effort: ${effort})"

# ── Qodo CLI ──────────────────────────────────────────────────────────────────
QODO=""
if [ -n "${HARNESS_QODO_BIN:-}" ]; then
  case "$HARNESS_QODO_BIN" in
    /*) QODO=$HARNESS_QODO_BIN ;;
    */*) QODO=$WORK_DIR/$HARNESS_QODO_BIN ;;
    *) QODO=$(command -v "$HARNESS_QODO_BIN" 2>/dev/null || true) ;;
  esac
  if [ -z "$QODO" ] || [ ! -x "$QODO" ]; then
    echo "Error: HARNESS_QODO_BIN is not executable: ${HARNESS_QODO_BIN}" >&2
    exit 1
  fi
elif command -v qodo >/dev/null 2>&1; then
  QODO=$(command -v qodo)
else
  home_bin="${QODO_HOME:-$HOME/.qodo}/bin/qodo"
  if [ -x "$home_bin" ]; then
    QODO=$home_bin
  else
    install_hint
    exit 1
  fi
fi

version_line=$("$QODO" --version 2>&1 | head -1 || true)
major=$(printf '%s\n' "$version_line" | sed -n 's/[^0-9]*\([0-9][0-9]*\)\.[0-9][0-9]*.*/\1/p')
if [ -z "$major" ]; then
  echo "Error: could not read a Qodo CLI version from: ${version_line:-<no output>}" >&2
  echo "  Qodo CLI 2.0.0 or newer is required." >&2
  exit 1
fi
if [ "$major" -lt 2 ]; then
  echo "Error: Qodo CLI 2.0.0 or newer is required (found: ${version_line})." >&2
  echo "  Update with: qodo update" >&2
  exit 1
fi

case "$effort" in
  auto | fast | deep) ;;
  *)
    echo "Error: HARNESS_QODO_EFFORT must be auto, fast or deep (got: ${effort})." >&2
    exit 1
    ;;
esac

CONTEXT=""
if [ -n "${HARNESS_QODO_CONTEXT:-}" ]; then
  case "$HARNESS_QODO_CONTEXT" in
    /*) CONTEXT=$HARNESS_QODO_CONTEXT ;;
    *) CONTEXT=$WORK_DIR/$HARNESS_QODO_CONTEXT ;;
  esac
  if [ ! -f "$CONTEXT" ]; then
    echo "Error: context file not found: ${CONTEXT}" >&2
    exit 1
  fi
elif [ -f "$WORK_DIR/.qodo/session-context.json" ]; then
  CONTEXT=$WORK_DIR/.qodo/session-context.json
fi

args=(review --json --base "$BASE_SHA")
case "$effort" in
  fast) args+=(--fast) ;;
  deep) args+=(--deep) ;;
esac
if [ -n "$CONTEXT" ]; then
  args+=(--context-file "$CONTEXT")
fi
if [ -n "${HAR_WORK_URL:-}" ]; then
  args+=(--ticket "$HAR_WORK_URL")
fi
args+=(-- "${PATHSPECS[@]}")

log "Running ${QODO} review --json"
set +e
(cd "$WORK_DIR" && "$QODO" "${args[@]}") >"$RAW" 2>"$LOG"
qodo_exit=$?
set -e

if node "$CJS" receipt "$RAW"; then
  op=$(node -e 'const r=require(process.argv[1]).readReport(process.argv[2]); process.stdout.write(r && r.operation_id ? r.operation_id : "")' "$CJS" "$RAW")
  log "Qodo accepted review ${op}; waiting for findings"
  n=0
  while [ "$n" -lt 40 ]; do
    interval=$(node "$CJS" interval "$RAW")
    sleep "$interval"
    set +e
    "$QODO" review status "$op" --json >"$RAW" 2>>"$LOG"
    qodo_exit=$?
    set -e
    if [ "$qodo_exit" -eq 2 ]; then
      n=$((n + 1))
      continue
    fi
    break
  done
fi

if [ "$qodo_exit" -ne 0 ]; then
  log "qodo exited ${qodo_exit}; see ${LOG}"
  tail -20 "$LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
fi

emit review
