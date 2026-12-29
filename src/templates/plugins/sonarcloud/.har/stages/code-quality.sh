#!/usr/bin/env bash
# SonarQube Cloud or SonarQube Server analysis + quality gate for an agent slot.
# Runs the SonarScanner over the session worktree, waits for the quality gate,
# then saves the gate status and the open issues on new code as JSON.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/code-quality.sh <agent-id>
#
# Needs SONAR_TOKEN in the environment (never in harness.env — it is committed).
# Project settings come from sonar-project.properties in the worktree; these
# optional harness.env knobs override it:
#   HARNESS_SONAR_ORGANIZATION  sonar.organization
#   HARNESS_SONAR_PROJECT_KEY   sonar.projectKey
#   HARNESS_SONAR_HOST_URL      server URL (default: SonarQube Cloud). Set it to
#                               use a SonarQube Server instance instead.
#   HARNESS_SONAR_REGION        sonar.region (empty = EU, "us" = US instance)
#   HARNESS_SONAR_BRANCH        "auto" (default: the slot's git branch), "off"
#                               (no branch parameter: analyzes as the main
#                               branch), or a literal branch name
#   HARNESS_SONAR_QG_TIMEOUT    seconds to wait for the quality gate (default 300)
#   HARNESS_SONAR_SCANNER       scanner command (default: the build's own
#                               Maven or Gradle Sonar task when the build
#                               carries the Sonar settings; otherwise
#                               sonar-scanner on PATH, else npx @sonar/scan)
#
# Prerequisite: har env launch <agent-id>
# See: ./.har/stages/SONARCLOUD.md for the full adaptation guide.
set -euo pipefail

# 1.0 stage surface: the runner exports WORK_DIR, ENV_FILE, AGENT_ID and
# HAR_HARNESS_DIR, with harness.env and the slot env file already sourced —
# agent-slot.sh is retired (1.0 migration).
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: code-quality.sh <agent-id>}}"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }

log() { echo "==> [code-quality agent-$AGENT_ID] $*" >&2; }

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID} — run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID} — run har env launch ${AGENT_ID} first}"

# ── Preflight ─────────────────────────────────────────────────────────────────
if [ -z "${SONAR_TOKEN:-}" ]; then
  echo "Error: SONAR_TOKEN is not set." >&2
  echo "  Create a token in SonarQube Cloud or your SonarQube Server (My Account →" >&2
  echo "  Security, or a scoped token) with Execute Analysis on the project, then export it" >&2
  echo "  in the shell that runs har:  export SONAR_TOKEN=<token>" >&2
  echo "  Do not put it in .har/harness.env — that file is committed." >&2
  exit 1
fi

# A Maven or Gradle build that carries the Sonar settings runs the analysis
# with its own Sonar task, as its CI does. So does a Maven project with no
# sonar-project.properties (the scanner then keys it by groupId:artifactId).
BUILD_TOOL=""
if [ -z "${HARNESS_SONAR_SCANNER:-}" ]; then
  if grep -Eqs 'sonar-maven-plugin|<sonar\.(projectKey|host\.url|organization)>' "$WORK_DIR/pom.xml"; then
    BUILD_TOOL=maven
  elif grep -qs "org.sonarqube" "$WORK_DIR/build.gradle" "$WORK_DIR/build.gradle.kts"; then
    BUILD_TOOL=gradle
  elif [ ! -f "$WORK_DIR/sonar-project.properties" ] && [ -f "$WORK_DIR/pom.xml" ]; then
    BUILD_TOOL=maven
  fi
fi

if [ -n "${HARNESS_SONAR_SCANNER:-}" ]; then
  # Intentionally word-split: the knob may hold a command plus arguments.
  # shellcheck disable=SC2206
  SCANNER=(${HARNESS_SONAR_SCANNER})
elif [ "$BUILD_TOOL" = maven ]; then
  if [ -x "$WORK_DIR/mvnw" ]; then SCANNER=(./mvnw); else SCANNER=(mvn); fi
  # Compiled classes are analysis input for Java (sonar.java.binaries).
  SCANNER+=(-B -ntp test-compile org.sonarsource.scanner.maven:sonar-maven-plugin:sonar)
elif [ "$BUILD_TOOL" = gradle ]; then
  if [ -x "$WORK_DIR/gradlew" ]; then SCANNER=(./gradlew); else SCANNER=(gradle); fi
  # testClasses compiles main and test code first; a build with no Java
  # classes task (Android) runs sonar alone, see the retry below.
  SCANNER+=(--console=plain testClasses sonar)
elif command -v sonar-scanner >/dev/null 2>&1; then
  SCANNER=(sonar-scanner)
elif command -v npx >/dev/null 2>&1; then
  # @sonar/scan downloads the scanner engine and a JRE on first use (cached in ~/.sonar)
  SCANNER=(npx --yes @sonar/scan@5)
else
  echo "Error: no SonarScanner found." >&2
  echo "  Install one of:" >&2
  echo "    SonarScanner CLI: https://docs.sonarsource.com/sonarqube-cloud/advanced-setup/ci-based-analysis/sonarscanner-cli/" >&2
  echo "    Node.js (the stage then runs: npx @sonar/scan)" >&2
  echo "  Then re-run: ./.har/stages/code-quality.sh ${AGENT_ID}" >&2
  exit 1
fi

# SonarQube Server has no organizations: only SonarQube Cloud needs one.
if [ "${SCANNER[0]}" = mvn ] || [ "${SCANNER[0]}" = gradle ]; then
  if ! command -v "${SCANNER[0]}" >/dev/null 2>&1; then
    echo "Error: this $BUILD_TOOL project has no ${SCANNER[0]} on PATH and no wrapper." >&2
    echo "  Install ${SCANNER[0]}, or set HARNESS_SONAR_SCANNER in .har/harness.env." >&2
    exit 1
  fi
fi

if [ -z "$BUILD_TOOL" ] && [ ! -f "$WORK_DIR/sonar-project.properties" ] &&
   { [ -z "${HARNESS_SONAR_PROJECT_KEY:-}" ] ||
     { [ -z "${HARNESS_SONAR_HOST_URL:-}" ] && [ -z "${HARNESS_SONAR_ORGANIZATION:-}" ]; }; }; then
  echo "Error: no sonar-project.properties in the worktree, and the project is not set in" >&2
  echo "  .har/harness.env. Set HARNESS_SONAR_PROJECT_KEY, plus HARNESS_SONAR_ORGANIZATION" >&2
  echo "  for SonarQube Cloud or HARNESS_SONAR_HOST_URL for SonarQube Server, or put the" >&2
  echo "  same values in sonar-project.properties (see .har/stages/SONARCLOUD.md)." >&2
  exit 1
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/code-quality"
mkdir -p "$ARTIFACT_DIR"
SCAN_LOG="$ARTIFACT_DIR/scan.log"
GATE_JSON="$ARTIFACT_DIR/quality-gate.json"
ISSUES_JSON="$ARTIFACT_DIR/issues.json"
# The scanner wipes its working directory before each run; keeping it under the
# artifacts dir leaves the worktree clean and keeps report-task.txt readable.
SCANNER_WORK_DIR="$ARTIFACT_DIR/scannerwork"
# A scan that fails early leaves the previous report-task.txt behind: drop it so
# a failed run never reads the last run's gate.
rm -f "$GATE_JSON" "$ISSUES_JSON" "$SCANNER_WORK_DIR/report-task.txt" \
  "$WORK_DIR/target/sonar/report-task.txt" "$WORK_DIR/build/sonar/report-task.txt"

# ── Analysis parameters ───────────────────────────────────────────────────────
BRANCH_MODE="${HARNESS_SONAR_BRANCH:-auto}"
BRANCH_NAME=""
case "$BRANCH_MODE" in
  off) BRANCH_NAME="" ;;
  auto) BRANCH_NAME="$(git -C "$WORK_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
        [ "$BRANCH_NAME" = "HEAD" ] && BRANCH_NAME="" ;;
  *) BRANCH_NAME="$BRANCH_MODE" ;;
esac

ARGS=(
  "-Dsonar.qualitygate.wait=true"
  "-Dsonar.qualitygate.timeout=${HARNESS_SONAR_QG_TIMEOUT:-300}"
)
# Maven and Gradle know their own base and working directories (per module).
[ -z "$BUILD_TOOL" ] && ARGS+=("-Dsonar.projectBaseDir=$WORK_DIR" "-Dsonar.working.directory=$SCANNER_WORK_DIR")
[ -n "${HARNESS_SONAR_ORGANIZATION:-}" ] && ARGS+=("-Dsonar.organization=$HARNESS_SONAR_ORGANIZATION")
[ -n "${HARNESS_SONAR_PROJECT_KEY:-}" ] && ARGS+=("-Dsonar.projectKey=$HARNESS_SONAR_PROJECT_KEY")
[ -n "${HARNESS_SONAR_HOST_URL:-}" ] && ARGS+=("-Dsonar.host.url=$HARNESS_SONAR_HOST_URL")
[ -n "${HARNESS_SONAR_REGION:-}" ] && ARGS+=("-Dsonar.region=$HARNESS_SONAR_REGION")
[ -n "$BRANCH_NAME" ] && ARGS+=("-Dsonar.branch.name=$BRANCH_NAME")

# ── Run the scanner ───────────────────────────────────────────────────────────
log "Analyzing $WORK_DIR with ${SCANNER[*]} (branch: ${BRANCH_NAME:-<main>})..."
START=$(now_ms)

set +e
( cd "$WORK_DIR" && "${SCANNER[@]}" "${ARGS[@]}" ) >"$SCAN_LOG" 2>&1
SCANNER_EXIT=$?
if [ "$BUILD_TOOL" = gradle ] && [ "$SCANNER_EXIT" != 0 ] && grep -q "Task 'testClasses' not found" "$SCAN_LOG"; then
  WITHOUT=(); for word in "${SCANNER[@]}"; do [ "$word" = testClasses ] || WITHOUT+=("$word"); done
  SCANNER=("${WITHOUT[@]}")
  log "No testClasses task in this build: running ${SCANNER[*]}"
  ( cd "$WORK_DIR" && "${SCANNER[@]}" "${ARGS[@]}" ) >"$SCAN_LOG" 2>&1
  SCANNER_EXIT=$?
fi
set -e

# Surface the scan tail so failures are diagnosable without opening the log
tail -15 "$SCAN_LOG" | sed 's/^/    /' >&2

# ── Fetch the quality gate and new-code issues (best effort) ─────────────────
REPORT_TASK="$SCANNER_WORK_DIR/report-task.txt"
for candidate in "$WORK_DIR/target/sonar/report-task.txt" "$WORK_DIR/build/sonar/report-task.txt"; do
  [ -n "$BUILD_TOOL" ] && [ -f "$candidate" ] && REPORT_TASK="$candidate"
done
if [ -f "$REPORT_TASK" ]; then
  REPORT_TASK="$REPORT_TASK" GATE_JSON="$GATE_JSON" ISSUES_JSON="$ISSUES_JSON" \
  SONAR_BRANCH="$BRANCH_NAME" node -e '
const fs = require("fs");
const task = {};
for (const line of fs.readFileSync(process.env.REPORT_TASK, "utf8").split("\n")) {
  const i = line.indexOf("=");
  if (i > 0) task[line.slice(0, i)] = line.slice(i + 1);
}
const server = (task.serverUrl || "").replace(/\/$/, "");
const project = task.projectKey;
const branch = process.env.SONAR_BRANCH;
const headers = { Authorization: "Bearer " + process.env.SONAR_TOKEN };
const q = (params) => new URLSearchParams({ ...params, ...(branch ? { branch } : {}) }).toString();
async function get(path) {
  const res = await fetch(server + path, { headers });
  if (!res.ok) throw new Error(path.split("?")[0] + " → HTTP " + res.status);
  return res.json();
}
(async () => {
  if (!server || !project) return;
  try {
    const gate = await get("/api/qualitygates/project_status?" + q({ projectKey: project }));
    fs.writeFileSync(process.env.GATE_JSON, JSON.stringify({ ...gate, dashboardUrl: task.dashboardUrl }, null, 2) + "\n");
  } catch (e) { console.error("    could not read the quality gate: " + e.message); }
  try {
    const issues = await get("/api/issues/search?" + q({ componentKeys: project, resolved: "false", inNewCodePeriod: "true", ps: "100" }));
    fs.writeFileSync(process.env.ISSUES_JSON, JSON.stringify(issues, null, 2) + "\n");
  } catch (e) { console.error("    could not read issues: " + e.message); }
})();
' || true
fi

END=$(now_ms)
TOTAL_MS=$(( END - START ))

# ── Output ────────────────────────────────────────────────────────────────────
set +e
REPORT_TASK="$REPORT_TASK" GATE_JSON="$GATE_JSON" ISSUES_JSON="$ISSUES_JSON" \
SCANNER_EXIT="$SCANNER_EXIT" TOTAL_MS="$TOTAL_MS" AGENT_ID="$AGENT_ID" \
SONAR_BRANCH="$BRANCH_NAME" node -e '
const fs = require("fs");
const read = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
let dashboardUrl = null;
try {
  const m = fs.readFileSync(process.env.REPORT_TASK, "utf8").match(/^dashboardUrl=(.*)$/m);
  if (m) dashboardUrl = m[1];
} catch { /* the scan failed before uploading */ }
const gate = read(process.env.GATE_JSON);
const issues = read(process.env.ISSUES_JSON);
const gateStatus = gate && gate.projectStatus ? gate.projectStatus.status : null;
const failedConditions = gate && gate.projectStatus
  ? (gate.projectStatus.conditions || []).filter((c) => c.status === "ERROR")
      .map((c) => ({ metric: c.metricKey, actual: c.actualValue, threshold: c.errorThreshold, comparator: c.comparator }))
  : [];
const scannerExit = Number(process.env.SCANNER_EXIT);
const pass = scannerExit === 0 && gateStatus !== "ERROR";
const out = {
  status: pass ? "pass" : "fail",
  stageId: "code-quality",
  kind: "test",
  agent_id: Number(process.env.AGENT_ID),
  total_ms: Number(process.env.TOTAL_MS),
  exit_code: scannerExit,
  branch: process.env.SONAR_BRANCH || null,
  quality_gate: gateStatus,
  failed_conditions: failedConditions,
  new_issues: issues ? issues.total ?? (issues.issues || []).length : null,
  issues: issues ? (issues.issues || []).slice(0, 50).map((i) => ({
    rule: i.rule, severity: i.severity, type: i.type,
    file: (i.component || "").replace(/^[^:]*:/, ""), line: i.line ?? null,
    message: (i.message || "").slice(0, 160),
  })) : [],
  dashboard_url: dashboardUrl,
  artifacts: [
    { path: ".har/artifacts/code-quality", kind: "directory" },
    { path: ".har/artifacts/code-quality/quality-gate.json", kind: "report" },
    { path: ".har/artifacts/code-quality/issues.json", kind: "report" },
  ],
};
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
process.exit(pass ? 0 : 1);
'
RESULT=$?
set -e

if [ "$RESULT" = "0" ]; then
  log "✓ Quality gate passed (${TOTAL_MS}ms)"
  exit 0
fi
if [ "$SCANNER_EXIT" != "0" ] && [ ! -f "$GATE_JSON" ]; then
  log "✗ Scanner failed with exit code $SCANNER_EXIT (${TOTAL_MS}ms) — see $SCAN_LOG"
  if [ -n "$BRANCH_NAME" ] && grep -q "sonar.branch.name" "$SCAN_LOG"; then
    log "  This plan or edition has no branch analysis. Set HARNESS_SONAR_BRANCH in"
    log "  .har/harness.env — see 'Branches' in .har/stages/SONARCLOUD.md."
  fi
  exit "$SCANNER_EXIT"
fi
log "✗ Quality gate failed (${TOTAL_MS}ms) — see $GATE_JSON and $ISSUES_JSON"
exit 1
