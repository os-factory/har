#!/usr/bin/env bash
# Hadolint Dockerfile lint for an agent slot.
# Lints every Dockerfile / Containerfile in the agent work dir (tracked and new
# files, .gitignore respected) and writes a JSON findings report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/dockerfile-lint.sh <agent-id>
#
# Prerequisite: Docker (the stage runs the official hadolint/hadolint image), or
# hadolint on PATH (a release binary from github.com/hadolint/hadolint/releases).
# Rules and the failure threshold come from .hadolint.yaml in the work dir.
# See: ./.har/stages/HADOLINT.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: dockerfile-lint.sh <agent-id>}}"
HADOLINT_IMAGE="hadolint/hadolint:v2.16.1"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }

log() { echo "==> [dockerfile-lint agent-$AGENT_ID] $*" >&2; }

# ── Preflight ─────────────────────────────────────────────────────────────────
if command -v hadolint >/dev/null 2>&1; then
  RUNNER=native
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
else
  echo "Error: hadolint not found on PATH and Docker is not running." >&2
  echo "  Start Docker (the stage then runs ${HADOLINT_IMAGE})" >&2
  echo "  Or put a release binary on PATH as hadolint: https://github.com/hadolint/hadolint/releases" >&2
  echo "  Or brew install hadolint (Homebrew may compile it from source, which takes a while)" >&2
  echo "  Then re-run: ./.har/stages/dockerfile-lint.sh ${AGENT_ID}" >&2
  exit 1
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/dockerfile-lint"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
LINT_LOG="$ARTIFACT_DIR/hadolint.log"
rm -f "$REPORT_PATH" "$LINT_LOG"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Find Dockerfiles ──────────────────────────────────────────────────────────
# Dockerfile, Dockerfile.*, Dockerfile-*, *.Dockerfile, *.dockerfile, Containerfile*
FILES=()
while IFS= read -r file; do
  [ -f "$WORK_DIR/$file" ] && FILES+=("$file")
done < <(git -C "$WORK_DIR" ls-files -co --exclude-standard \
  | grep -E '(^|/)(Dockerfile|Containerfile)([.-][^/]*)?$|\.[Dd]ockerfile$' || true)

START=$(now_ms)
LINT_EXIT=0

if [ "${#FILES[@]}" -eq 0 ]; then
  log "No Dockerfiles in $WORK_DIR, nothing to lint"
  echo '[]' >"$REPORT_PATH"
else
  log "hadolint ($RUNNER) on ${#FILES[@]} file(s) in $WORK_DIR"
  # Run from the work dir with relative paths so .hadolint.yaml is picked up
  # and report paths are repo-relative in both modes.
  set +e
  if [ "$RUNNER" = native ]; then
    (cd "$WORK_DIR" && hadolint --no-color -f json "${FILES[@]}") >"$REPORT_PATH" 2>"$LINT_LOG"
  else
    docker run --rm -v "$WORK_DIR:/work:ro" -w /work "$HADOLINT_IMAGE" \
      hadolint --no-color -f json "${FILES[@]}" >"$REPORT_PATH" 2>"$LINT_LOG"
  fi
  LINT_EXIT=$?
  set -e
fi

END=$(now_ms)
TOTAL_MS=$(( END - START ))

# ── Output ────────────────────────────────────────────────────────────────────
# hadolint exits 1 both for findings at/above the failure threshold and for
# tool errors; a report that is not a JSON array means the tool failed.
FILES_CHECKED="${#FILES[@]}" REPORT_PATH="$REPORT_PATH" LINT_LOG="$LINT_LOG" \
LINT_EXIT="$LINT_EXIT" TOTAL_MS="$TOTAL_MS" AGENT_ID="$AGENT_ID" RUNNER="$RUNNER" node -e "
const fs = require('fs');
const lintExit = Number(process.env.LINT_EXIT);
let findings = null;
try {
  const parsed = JSON.parse(fs.readFileSync(process.env.REPORT_PATH, 'utf8'));
  if (Array.isArray(parsed)) findings = parsed;
} catch { /* not JSON: tool error */ }
let log = '';
try { log = fs.readFileSync(process.env.LINT_LOG, 'utf8'); } catch {}
const toolError = findings === null;
const status = !toolError && lintExit === 0 ? 'pass' : (toolError ? 'error' : 'fail');
const byLevel = {};
for (const f of findings || []) byLevel[f.level] = (byLevel[f.level] || 0) + 1;
const warnings = [];
if (/Error parsing your config file/.test(log)) {
  warnings.push('.hadolint.yaml could not be parsed, so hadolint used its defaults. See .har/artifacts/dockerfile-lint/hadolint.log');
}
const out = {
  status,
  stageId: 'dockerfile-lint',
  kind: 'test',
  agent_id: Number(process.env.AGENT_ID),
  total_ms: Number(process.env.TOTAL_MS),
  runner: process.env.RUNNER,
  files_checked: Number(process.env.FILES_CHECKED),
  findings_count: findings ? findings.length : 0,
  by_level: byLevel,
  findings: (findings || []).slice(0, 50).map((f) => ({
    rule: f.code, level: f.level, file: f.file, line: f.line, message: f.message,
  })),
  warnings: warnings.length ? warnings : undefined,
  error: toolError ? 'hadolint exited ' + lintExit + ' without a report, see .har/artifacts/dockerfile-lint/hadolint.log' : undefined,
  artifacts: [{ path: '.har/artifacts/dockerfile-lint', kind: 'directory' }],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
"

if [ "$LINT_EXIT" != "0" ]; then
  log "hadolint exit $LINT_EXIT, see $REPORT_PATH and $LINT_LOG"
  tail -5 "$LINT_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done in ${TOTAL_MS}ms"
exit 0
