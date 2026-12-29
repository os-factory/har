#!/usr/bin/env bash
# JaCoCo coverage check for an agent slot.
# Runs the repo's build with its JaCoCo coverage rules (Maven: the check goal
# the pom binds, run by `verify`; Gradle: jacocoTestCoverageVerification), the
# way the repo's CI runs it, and fails when a rule is violated. Each violated
# rule is reported with its element, counter, value and limit.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/coverage.sh <agent-id>
#
# Prerequisite: the repo's build tool (./mvnw or mvn, ./gradlew or gradle) and
# a JDK. JaCoCo itself comes from the repo's build.
# See: ./.har/stages/JACOCO.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: coverage.sh <agent-id>}}"
COMMAND="${HARNESS_JACOCO_COMMAND:-}"
MIN="${HARNESS_JACOCO_MIN_COVERAGE:-}"

log() { echo "==> [coverage agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
if [ -n "$MIN" ]; then
  [[ "$MIN" =~ ^[0-9]+(\.[0-9]+)?$ ]] && awk -v m="$MIN" 'BEGIN { exit !(m <= 100) }' ||
    die "HARNESS_JACOCO_MIN_COVERAGE must be a line coverage percentage from 0 to 100, such as 80 (got '$MIN')."
fi
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

BUILD_TOOL=""
if [ -f "$WORK_DIR/pom.xml" ]; then
  BUILD_TOOL="maven"
elif [ -f "$WORK_DIR/build.gradle" ] || [ -f "$WORK_DIR/build.gradle.kts" ] ||
     [ -f "$WORK_DIR/settings.gradle" ] || [ -f "$WORK_DIR/settings.gradle.kts" ]; then
  BUILD_TOOL="gradle"
fi
if [ -z "$COMMAND" ]; then
  case "$BUILD_TOOL" in
    maven)
      if [ -x "$WORK_DIR/mvnw" ]; then MVN="./mvnw"; else MVN="mvn"; fi
      COMMAND="$MVN -B -ntp verify" ;;
    gradle)
      if [ -x "$WORK_DIR/gradlew" ]; then GRADLE="./gradlew"; else GRADLE="gradle"; fi
      COMMAND="$GRADLE --console=plain test jacocoTestCoverageVerification" ;;
    *)
      die "no pom.xml or Gradle build at the top of the work dir. Set HARNESS_JACOCO_COMMAND to the build command the repo's CI runs, see .har/stages/JACOCO.md." ;;
  esac
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/coverage"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/build.log"
rm -f "$REPORT_PATH" "$RUN_LOG"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" \
COMMAND="$COMMAND" COMMAND_SET="${HARNESS_JACOCO_COMMAND:-}" BUILD_TOOL="$BUILD_TOOL" MIN="$MIN" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const env = process.env;
const log = (m) => process.stderr.write(`==> [coverage agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const min = env.MIN === '' ? null : Number(env.MIN);
const scope = { build_tool: env.BUILD_TOOL || 'custom', command: env.COMMAND, command_from: env.COMMAND_SET ? 'HARNESS_JACOCO_COMMAND' : 'default' };
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'coverage', kind: 'test', agent_id: Number(env.AGENT_ID), ...scope, ...o,
    artifacts: [{ path: '.har/artifacts/coverage', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};

// Build outputs only: JaCoCo XML reports, and Gradle build files that set rules.
const SKIP = new Set(['.git', 'node_modules', '.gradle', '.idea', '.har']);
function walk(dir, depth, out) {
  if (depth > 8) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(p, depth + 1, out); } else out.push(path.relative(env.WORK_DIR, p));
  }
  return out;
}
const isReport = (f) => /(^|\/)target\/site\/jacoco[^/]*\/jacoco\.xml$/.test(f) || /(^|\/)build\/reports\/jacoco\/[^/]+\/[^/]+\.xml$/.test(f);
const isGradleBuild = (f) => /\.gradle(\.kts)?$/.test(f) && !/(^|\/)build\//.test(f);

// A report left from an earlier build must not stand in for this one.
for (const f of walk(env.WORK_DIR, 0, []).filter(isReport)) fs.rmSync(path.join(env.WORK_DIR, f), { force: true });

log(`${env.COMMAND} (log: .har/artifacts/coverage/build.log)`);
const fd = fs.openSync(env.RUN_LOG, 'w');
fs.writeSync(fd, `$ ${env.COMMAND}\n`);
const r = spawnSync('bash', ['-c', env.COMMAND], { cwd: env.WORK_DIR, stdio: ['ignore', fd, fd] });
fs.closeSync(fd);
const buildExit = r.status === null ? 1 : r.status;
const text = fs.readFileSync(env.RUN_LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');

// JaCoCo's own message: "Rule violated for bundle demo: lines covered ratio is 0.33, but expected minimum is 0.80".
const violations = [];
const seen = new Set();
const re = /Rule violated for (\w+) (.+?): (\w+) (covered ratio|missed ratio|covered count|missed count) is ([\d.]+), but expected (minimum|maximum) is ([\d.]+)/g;
for (const m of text.matchAll(re)) {
  if (seen.has(m[0])) continue;
  seen.add(m[0]);
  violations.push({ element: m[1], name: m[2], counter: m[3], value: m[4], actual: Number(m[5]), limit: m[6], expected: Number(m[7]), message: m[0] });
}

// Did a coverage rule run? Maven prints the check goal; Gradle runs the task even with no rules.
const files = walk(env.WORK_DIR, 0, []);
const gradleRules = files.filter(isGradleBuild).some((f) => {
  try { return /violationRules/.test(fs.readFileSync(path.join(env.WORK_DIR, f), 'utf8')); } catch { return false; }
});
const mavenCheck = /--- jacoco(-maven-plugin)?:[^:\s]+:check\b/.test(text);
const gradleCheck = gradleRules && /> Task \S*:jacocoTestCoverageVerification(?! (SKIPPED|NO-SOURCE))/.test(text);
const checked = mavenCheck || gradleCheck;

// Line coverage from this run's XML reports, summed (the report-level LINE counter is the last one).
const reports = files.filter(isReport);
let missed = 0, covered = 0;
for (const f of reports) {
  const xml = fs.readFileSync(path.join(env.WORK_DIR, f), 'utf8');
  const all = [...xml.matchAll(/<counter type="LINE" missed="(\d+)" covered="(\d+)"\/>/g)];
  const last = all[all.length - 1];
  if (last) { missed += Number(last[1]); covered += Number(last[2]); }
}
const lineCoverage = missed + covered ? Math.round((covered / (missed + covered)) * 1000) / 10 : null;
const result = { checked, rules_from: mavenCheck ? 'jacoco:check' : gradleCheck ? 'jacocoTestCoverageVerification' : null,
  line_coverage: lineCoverage, min_coverage: min ?? undefined, reports };
const done = (o) => {
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ ...scope, ...result, violations, ...o }, null, 2) + '\n');
  summary({ ...o, ...result, total_ms: Date.now() - start, violations_count: violations.length, violations: violations.length ? violations.slice(0, 50) : undefined });
};

if (violations.length) {
  const n = violations.length;
  done({ status: 'fail', reason: `${n} JaCoCo coverage rule${n === 1 ? '' : 's'} violated: ${violations.slice(0, 3).map((v) => v.message.replace(/^Rule violated for /, '')).join('; ')}${n > 3 ? '; ...' : ''}` });
} else if (buildExit === 127) {
  done({ status: 'error', error: `the build command was not found: ${env.COMMAND}. Install the build tool, or set HARNESS_JACOCO_COMMAND, see .har/artifacts/coverage/build.log` });
} else if (buildExit !== 0) {
  // The build's own error lines, without Maven's and Gradle's standard advice.
  const noise = /To see the full stack trace|Re-run Maven|For more information about the errors|^\[ERROR\] (\[Help 1\].*|-> \[Help 1\]|-+)?$|^> (Run with|Get more help|Configure project)|^> Task (?!.*FAILED$)/;
  const why = text.split('\n').map((l) => l.trim()).filter((l) => /^\[ERROR\] \S|^\* What went wrong|^> |FAILED$/.test(l) && !noise.test(l)).slice(0, 6).join(' | ');
  done({ status: 'error', error: `the build failed (exit ${buildExit}) before JaCoCo could check coverage: ${(why || 'see the log').slice(0, 600)}. See .har/artifacts/coverage/build.log` });
} else if (min !== null && lineCoverage === null) {
  done({ status: 'error', error: `HARNESS_JACOCO_MIN_COVERAGE is set but the build wrote no JaCoCo XML report (target/site/jacoco*/jacoco.xml or build/reports/jacoco/*/*.xml). Bind the report goal or enable the XML report, see .har/stages/JACOCO.md` });
} else if (min !== null && lineCoverage < min) {
  done({ status: 'fail', reason: `line coverage ${lineCoverage}% is below HARNESS_JACOCO_MIN_COVERAGE ${min}%` });
} else if (!checked && min === null) {
  done({ status: 'error', error: `the build ran no JaCoCo coverage rule: no jacoco:check goal ran (Maven) and no violationRules in a Gradle build file. Add the repo's coverage rules, or set HARNESS_JACOCO_MIN_COVERAGE, see .har/stages/JACOCO.md` });
} else {
  done({ status: 'pass', reason: checked ? `all JaCoCo coverage rules are met${lineCoverage === null ? '' : ` (line coverage ${lineCoverage}%)`}` : `line coverage ${lineCoverage}% meets HARNESS_JACOCO_MIN_COVERAGE ${min}%` });
}
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "coverage failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
