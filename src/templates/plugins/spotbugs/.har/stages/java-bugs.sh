#!/usr/bin/env bash
# SpotBugs check for an agent slot.
# Runs the repo's build with its SpotBugs check (Maven: the spotbugs:check goal
# of spotbugs-maven-plugin; Gradle: the spotbugsMain task of the
# com.github.spotbugs plugin), the way the repo's CI runs it, and fails when the
# build fails on the bugs SpotBugs reports. Each bug is reported with its
# priority, type, message, file and line.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/java-bugs.sh <agent-id>
#
# Prerequisite: the repo's build tool (./mvnw or mvn, ./gradlew or gradle) and
# a JDK. SpotBugs itself comes from the repo's build.
# See: ./.har/stages/SPOTBUGS.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: java-bugs.sh <agent-id>}}"
COMMAND="${HARNESS_SPOTBUGS_COMMAND:-}"

log() { echo "==> [java-bugs agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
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
      # A pom that binds the check goal runs it in verify, with the execution's
      # own settings. Otherwise run the goal directly, as CI jobs usually do.
      if tr -d '\n' < "$WORK_DIR/pom.xml" | grep -Eq '<artifactId>spotbugs-maven-plugin</artifactId>.*<goal>check</goal>'; then
        COMMAND="$MVN -B -ntp verify -DskipTests"
      else
        COMMAND="$MVN -B -ntp compile spotbugs:check"
      fi ;;
    gradle)
      if [ -x "$WORK_DIR/gradlew" ]; then GRADLE="./gradlew"; else GRADLE="gradle"; fi
      COMMAND="$GRADLE --console=plain spotbugsMain" ;;
    *)
      die "no pom.xml or Gradle build at the top of the work dir. Set HARNESS_SPOTBUGS_COMMAND to the build command the repo's CI runs, see .har/stages/SPOTBUGS.md." ;;
  esac
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/java-bugs"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/build.log"
rm -f "$REPORT_PATH" "$RUN_LOG"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" \
COMMAND="$COMMAND" COMMAND_SET="${HARNESS_SPOTBUGS_COMMAND:-}" BUILD_TOOL="$BUILD_TOOL" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const env = process.env;
const log = (m) => process.stderr.write(`==> [java-bugs agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const scope = { build_tool: env.BUILD_TOOL || 'custom', command: env.COMMAND, command_from: env.COMMAND_SET ? 'HARNESS_SPOTBUGS_COMMAND' : 'default' };
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'java-bugs', kind: 'test', agent_id: Number(env.AGENT_ID), ...scope, ...o,
    artifacts: [{ path: '.har/artifacts/java-bugs', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};

// SpotBugs XML reports: Maven's target/spotbugsXml.xml, Gradle's build/reports/spotbugs/*.xml.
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
const isReport = (f) => /(^|\/)target\/spotbugsXml\.xml$/.test(f) || /(^|\/)build\/reports\/spotbugs\/[^/]+\.xml$/.test(f);

// A report left from an earlier build must not stand in for this one.
for (const f of walk(env.WORK_DIR, 0, []).filter(isReport)) fs.rmSync(path.join(env.WORK_DIR, f), { force: true });

log(`${env.COMMAND} (log: .har/artifacts/java-bugs/build.log)`);
const fd = fs.openSync(env.RUN_LOG, 'w');
fs.writeSync(fd, `$ ${env.COMMAND}\n`);
const r = spawnSync('bash', ['-c', env.COMMAND], { cwd: env.WORK_DIR, stdio: ['ignore', fd, fd] });
fs.closeSync(fd);
const buildExit = r.status === null ? 1 : r.status;
const text = fs.readFileSync(env.RUN_LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');

// Bugs from this run's XML reports, or from the Gradle plugin's console lines
// ("H C NP: Null pointer dereference of name in demo.Names.length(String)  Dereferenced at Names.java:[line 8]").
const PRIORITY = { 1: 'High', 2: 'Medium', 3: 'Low', H: 'High', M: 'Medium', L: 'Low' };
const attr = (tag, name) => (tag.match(new RegExp(`\\b${name}=(?:'([^']*)'|"([^"]*)")`)) || []).slice(1).find((v) => v !== undefined);
const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const reports = walk(env.WORK_DIR, 0, []).filter(isReport);
const bugs = [];
let classes = null;
for (const f of reports) {
  const xml = fs.readFileSync(path.join(env.WORK_DIR, f), 'utf8');
  const total = attr((xml.match(/<FindBugsSummary\b[^>]*>/) || [''])[0], 'total_classes');
  if (total !== undefined) classes = (classes || 0) + Number(total);
  for (const m of xml.matchAll(/<BugInstance\b([^>]*)>([\s\S]*?)<\/BugInstance>/g)) {
    const lines = [...m[2].matchAll(/<SourceLine\b[^>]*>/g)].map((x) => x[0]);
    const at = lines.find((l) => /primary=['"]true['"]/.test(l)) || lines[lines.length - 1] || '';
    const sp = attr(at, 'sourcepath');
    bugs.push({ priority: PRIORITY[attr(m[1], 'priority')] || attr(m[1], 'priority'), category: attr(m[1], 'category'), type: attr(m[1], 'type'),
      message: unxml((m[2].match(/<LongMessage>([^<]*)<\/LongMessage>/) || [])[1] || ''),
      file: sp || attr(at, 'sourcefile'), line: attr(at, 'start') ? Number(attr(at, 'start')) : undefined, report: f });
  }
}
if (!reports.length) {
  for (const m of text.matchAll(/^([HML]) ([A-Z]) ([A-Z0-9_]+): (.+?)(?:\s{2,}(.*))?$/gm)) {
    const loc = (m[5] || '').match(/(\S+):\[lines? (\d+)/);
    bugs.push({ priority: PRIORITY[m[1]], category: m[2], type: m[3], message: m[4].trim(), file: loc ? loc[1] : undefined, line: loc ? Number(loc[2]) : undefined });
  }
}
const rank = { High: 0, Medium: 1, Low: 2 };
bugs.sort((a, b) => (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3));

// Did the check run, and did the build fail on it?
const mavenCheck = /--- spotbugs(-maven-plugin)?:[^:\s]+:check\b/.test(text);
const gradleTask = /> Task \S*:spotbugs\w+(?! (SKIPPED|NO-SOURCE))/.test(text);
const mavenFail = text.match(/spotbugs-maven-plugin:[^:\s]+:check\b[^\n]*failed with (\d+) bugs? and (\d+) errors?/);
// With ignoreFailures the plugin prints the exit code without "Verification failed".
const gradleExit = text.match(/Verification failed: SpotBugs ended with exit code (\d+)/);
const failedOnBugs = mavenFail ? Number(mavenFail[1]) > 0 : gradleExit ? (Number(gradleExit[1]) & 1) === 1 : false;
const analysisErrors = mavenFail ? Number(mavenFail[2]) > 0 : gradleExit ? (Number(gradleExit[1]) & 6) !== 0 : false;
const checked = mavenCheck || gradleTask;

const where = (b) => (b.file ? ` (${b.file}${b.line ? `:${b.line}` : ''})` : '');
const result = { checked, check_from: mavenCheck ? 'spotbugs:check' : gradleTask ? 'spotbugs gradle task' : null, reports, classes_analysed: classes ?? undefined };
const done = (o) => {
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ ...scope, ...result, bugs, ...o }, null, 2) + '\n');
  summary({ ...o, ...result, total_ms: Date.now() - start, bugs_count: bugs.length, bugs: bugs.length ? bugs.slice(0, 50) : undefined });
};

if (failedOnBugs) {
  const n = mavenFail ? Number(mavenFail[1]) : bugs.length;
  const list = bugs.slice(0, 3).map((b) => `${b.priority} ${b.type}: ${b.message}${where(b)}`).join('; ');
  // A build that writes only an HTML report leaves the bug list there.
  const html = walk(env.WORK_DIR, 0, []).filter((f) => /(^|\/)(build\/reports\/spotbugs\/[^/]+|target\/spotbugs)\.html$/.test(f));
  const elsewhere = `The build writes no XML report or console list, so the bugs are in ${html.length ? html.join(', ') : 'the build\'s SpotBugs report'}. See .har/artifacts/java-bugs/build.log`;
  done({ status: 'fail', reason: n || bugs.length
    ? `SpotBugs found ${n || bugs.length} bug${(n || bugs.length) === 1 ? '' : 's'} the build fails on${list ? `: ${list}${bugs.length > 3 ? '; ...' : ''}` : `. ${elsewhere}`}`
    : `SpotBugs found bugs the build fails on. ${elsewhere}`, html_reports: html.length ? html : undefined });
} else if (buildExit === 127) {
  done({ status: 'error', error: `the build command was not found: ${env.COMMAND}. Install the build tool, or set HARNESS_SPOTBUGS_COMMAND, see .har/artifacts/java-bugs/build.log` });
} else if (analysisErrors) {
  done({ status: 'error', error: `SpotBugs could not analyse every class (analysis errors or missing classes), see .har/artifacts/java-bugs/build.log` });
} else if (buildExit !== 0) {
  // The build's own error lines, without Maven's and Gradle's standard advice.
  const lines = text.split('\n').map((l) => l.trim());
  const wrong = lines.indexOf('* What went wrong:');
  const gradleWhy = wrong >= 0 ? lines.slice(wrong + 1, lines.indexOf('* Try:', wrong) > 0 ? lines.indexOf('* Try:', wrong) : wrong + 4).filter(Boolean) : [];
  const noise = /To see the full stack trace|Re-run Maven|For more information about the errors|^\[ERROR\] (\[Help 1\].*|-> \[Help 1\]|-+)?$/;
  const mavenWhy = lines.filter((l) => /^\[ERROR\] \S/.test(l) && !noise.test(l));
  const why = [...gradleWhy, ...mavenWhy].slice(0, 6).join(' | ');
  done({ status: 'error', error: `the build failed (exit ${buildExit}) before SpotBugs could check it: ${(why || 'see the log').replace(/\.+$/, '').slice(0, 600)}. See .har/artifacts/java-bugs/build.log` });
} else if (!checked) {
  done({ status: 'error', error: `the build ran no SpotBugs check: no spotbugs:check goal ran (Maven) and no spotbugs task ran (Gradle). Add SpotBugs to the build, or set HARNESS_SPOTBUGS_COMMAND to the command the repo's CI runs, see .har/stages/SPOTBUGS.md` });
} else if (bugs.length) {
  done({ status: 'pass', reason: `SpotBugs reported ${bugs.length} bug${bugs.length === 1 ? '' : 's'}, and the repo's SpotBugs settings let the build pass (failOnError or ignoreFailures)` });
} else {
  done({ status: 'pass', reason: `SpotBugs found no bugs${classes === null ? '' : ` in ${classes} class${classes === 1 ? '' : 'es'}`}` });
}
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "java-bugs failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
