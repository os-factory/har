#!/usr/bin/env bash
# OWASP Dependency-Check for an agent slot.
# Runs Dependency-Check the way the repo's CI runs it: the dependency-check-maven
# goal, the org.owasp.dependencycheck Gradle task, or the dependency-check CLI
# (as the Dependency-Check GitHub Action runs it), and fails when Dependency-Check
# fails on a vulnerability at or above the repo's CVSS threshold. Each
# vulnerability is reported with its dependency, ID, severity and score.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/dependency-check.sh <agent-id>
#
# Prerequisite: a JDK, plus the repo's build tool (./mvnw or mvn, ./gradlew or
# gradle) for Maven and Gradle repos. The CLI is downloaded when it is missing.
# See: ./.har/stages/DEPENDENCY-CHECK.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: dependency-check.sh <agent-id>}}"
DEFAULT_VERSION="13.1.0"
DEFAULT_DATAFEED='https://dependency-check.github.io/DependencyCheck_Builder/nvd_cache/nvdcve-{0}.json.gz'
VERSION="${HARNESS_DEPENDENCY_CHECK_VERSION:-$DEFAULT_VERSION}"
SHA256="${HARNESS_DEPENDENCY_CHECK_SHA256:-}"
DATAFEED="${HARNESS_DEPENDENCY_CHECK_DATAFEED:-$DEFAULT_DATAFEED}"

log() { echo "==> [dependency-check agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_DEPENDENCY_CHECK_VERSION must be a release number such as $DEFAULT_VERSION (got '$VERSION')."
[ -z "$SHA256" ] || [[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] ||
  die "HARNESS_DEPENDENCY_CHECK_SHA256 must be the 64-character SHA-256 of dependency-check-$VERSION-release.zip (got '$SHA256')."
# Options are split like a shell would, quotes included; xargs refuses an unmatched quote.
ARGS_LINES=""
if [ -n "${HARNESS_DEPENDENCY_CHECK_ARGS:-}" ]; then
  ARGS_LINES="$(printf '%s' "$HARNESS_DEPENDENCY_CHECK_ARGS" | xargs printf '%s\n' 2>/dev/null)" ||
    die "HARNESS_DEPENDENCY_CHECK_ARGS has an unmatched quote (got '$HARNESS_DEPENDENCY_CHECK_ARGS')."
fi

# Which Dependency-Check the repo uses: the Maven plugin, the Gradle plugin, or the CLI.
gradle_files() { ls "$WORK_DIR"/build.gradle "$WORK_DIR"/build.gradle.kts "$WORK_DIR"/settings.gradle "$WORK_DIR"/settings.gradle.kts "$WORK_DIR"/gradle/libs.versions.toml 2>/dev/null || true; }
MODE="cli"
if [ -f "$WORK_DIR/pom.xml" ] && grep -q 'dependency-check-maven' "$WORK_DIR/pom.xml"; then
  MODE="maven"
elif [ -n "$(gradle_files)" ] && grep -qE 'org\.owasp\.dependencycheck|dependency-check-gradle' $(gradle_files); then
  MODE="gradle"
fi
COMMAND="${HARNESS_DEPENDENCY_CHECK_COMMAND:-}"
if [ -z "$COMMAND" ]; then
  case "$MODE" in
    maven)
      if [ -x "$WORK_DIR/mvnw" ]; then MVN="./mvnw"; else MVN="mvn"; fi
      # A pom that binds the check goal runs it in verify, with the execution's
      # own settings. Otherwise run the goal directly, as CI jobs usually do.
      if tr -d '\n' < "$WORK_DIR/pom.xml" | grep -Eq '<artifactId>dependency-check-maven</artifactId>.*<goal>(check|aggregate)</goal>'; then
        COMMAND="$MVN -B -ntp verify -DskipTests"
      else
        COMMAND="$MVN -B -ntp dependency-check:check"
      fi ;;
    gradle)
      if [ -x "$WORK_DIR/gradlew" ]; then GRADLE="./gradlew"; else GRADLE="gradle"; fi
      COMMAND="$GRADLE --console=plain dependencyCheckAnalyze" ;;
  esac
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/dependency-check"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/dependency-check.log"
rm -rf "$REPORT_PATH" "$RUN_LOG" "$ARTIFACT_DIR/cli"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/dependency-check/$VERSION"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" ARTIFACT_DIR="$ARTIFACT_DIR" \
COMMAND="$COMMAND" COMMAND_SET="${HARNESS_DEPENDENCY_CHECK_COMMAND:-}" MODE="$MODE" ARGS_LINES="$ARGS_LINES" \
SCAN_SET="${HARNESS_DEPENDENCY_CHECK_SCAN:-}" BUILD="${HARNESS_DEPENDENCY_CHECK_BUILD:-}" VERSION="$VERSION" VERSION_SET="${HARNESS_DEPENDENCY_CHECK_VERSION:-}" \
SHA256="$SHA256" DC_BIN="${HARNESS_DEPENDENCY_CHECK_BIN:-}" DATAFEED="$DATAFEED" CACHE_DIR="$CACHE_DIR" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const env = process.env;
const log = (m) => process.stderr.write(`==> [dependency-check agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const key = process.env.NVD_API_KEY || '';
const feed = env.DATAFEED === 'none' || key ? '' : env.DATAFEED;
const scope = { mode: env.MODE, command_from: env.COMMAND_SET ? 'HARNESS_DEPENDENCY_CHECK_COMMAND' : 'default', nvd_data: key ? 'NVD API (NVD_API_KEY)' : feed ? `data feed ${feed}` : 'NVD API' };
const notes = [];
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'dependency-check', kind: 'test', agent_id: Number(env.AGENT_ID), ...scope, ...o,
    note: notes.length ? notes.join('; ') : undefined,
    artifacts: [{ path: '.har/artifacts/dependency-check', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (error) => { fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ ...scope, status: 'error', error }, null, 2) + '\n'); summary({ status: 'error', error }); process.exit(); };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...opts });

// ── The command ──────────────────────────────────────────────────────────────
let command = env.COMMAND;
const tool = (command.trim().split(/\s+/)[0] || '').split('/').pop();
const extra = [];
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
if (env.MODE === 'cli' && !command) {
  // The CLI at HARNESS_DEPENDENCY_CHECK_VERSION: HARNESS_DEPENDENCY_CHECK_BIN, PATH, or the release download.
  const jdk = run('java', ['-version']);
  if (jdk.error || jdk.status !== 0) fail('the Dependency-Check CLI needs a JDK (java on PATH). Install one, or set HARNESS_DEPENDENCY_CHECK_BIN, see .har/stages/DEPENDENCY-CHECK.md');
  const versionOf = (bin) => {
    const r = run(bin, ['--version']);
    return r.error ? null : ((r.stdout + r.stderr).match(/version (\d+\.\d+\.\d+)/) || [])[1] || '?';
  };
  let bin = null;
  for (const c of env.DC_BIN ? [env.DC_BIN] : ['dependency-check', 'dependency-check.sh']) {
    const v = versionOf(c);
    if (v === env.VERSION) { bin = c; scope.cli_from = env.DC_BIN ? 'HARNESS_DEPENDENCY_CHECK_BIN' : 'PATH'; break; }
    if (v) log(`skipping ${c}: it reports ${v}, not ${env.VERSION}`);
    else if (env.DC_BIN) fail(`HARNESS_DEPENDENCY_CHECK_BIN=${env.DC_BIN} does not run`);
  }
  if (!bin) {
    const home = path.join(env.CACHE_DIR, 'dependency-check');
    bin = path.join(home, 'bin', 'dependency-check.sh');
    if (!fs.existsSync(bin)) {
      const name = `dependency-check-${env.VERSION}-release.zip`;
      const url = `https://github.com/dependency-check/DependencyCheck/releases/download/v${env.VERSION}/${name}`;
      let want = env.SHA256;
      if (!want) {
        const r = run('curl', ['-fsSL', `https://repo1.maven.org/maven2/org/owasp/dependency-check-cli/${env.VERSION}/dependency-check-cli-${env.VERSION}-release.zip.sha256`]);
        want = ((r.stdout || '').match(/^[0-9a-f]{64}/) || [])[0];
        if (!want) fail(`could not read the SHA-256 of Dependency-Check ${env.VERSION} from Maven Central (is it a release, and is the network up?). Or install the CLI at ${env.VERSION} and set HARNESS_DEPENDENCY_CHECK_BIN`);
      }
      fs.mkdirSync(env.CACHE_DIR, { recursive: true });
      const zip = path.join(env.CACHE_DIR, name);
      log(`downloading ${url}`);
      if (run('curl', ['-fsSL', '-o', zip, url]).status !== 0) fail(`could not download ${url}`);
      const got = run('shasum', ['-a', '256', zip]).stdout || run('sha256sum', [zip]).stdout || '';
      if (!got.startsWith(want)) { fs.rmSync(zip, { force: true }); fail(`${name} does not match its SHA-256 (${want}${env.SHA256 ? ', from HARNESS_DEPENDENCY_CHECK_SHA256' : ', from Maven Central'}), refusing to run it`); }
      const u = run('unzip', ['-q', '-o', zip, '-d', env.CACHE_DIR]);
      fs.rmSync(zip, { force: true });
      if (u.error || u.status !== 0) fail(`could not unpack ${name}${u.error ? ' (unzip is not installed)' : ''}`);
    }
    scope.cli_from = 'download';
  }
  scope.cli = bin;
  // The repo's CI options, without the ones the stage sets itself.
  const args = env.ARGS_LINES ? env.ARGS_LINES.split('\n') : [];
  const keep = [];
  const dropped = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (['-o', '--out'].includes(a)) { dropped.push(`${a} ${args[i + 1] || ''}`.trim()); i++; continue; }
    if (/^--out=/.test(a) || ['-n', '--noupdate'].includes(a)) { dropped.push(a); continue; }
    keep.push(a);
  }
  if (dropped.length) notes.push(`ignored ${dropped.join(', ')} from HARNESS_DEPENDENCY_CHECK_ARGS: the stage writes the reports and updates the data`);
  const scans = env.SCAN_SET ? env.SCAN_SET.split(/\s+/).filter(Boolean) : ['.'];
  const out = path.join(env.ARTIFACT_DIR, 'cli');
  const cli = [bin, ...(keep.some((a) => a === '--project' || a.startsWith('--project=')) ? [] : ['--project', path.basename(env.WORK_DIR)]),
    ...scans.flatMap((s) => ['--scan', s]), '--format', 'JSON', '--format', 'HTML', '--out', out,
    '--exclude', '**/.git/**', '--exclude', '**/.har/**', ...keep];
  if (feed) cli.push('--nvdDatafeed', feed);
  if (key) {
    // The key goes in a properties file, not on the command line.
    const props = path.join(env.ARTIFACT_DIR, '.nvd.properties');
    fs.writeFileSync(props, `nvd.api.key=${key}\n`, { mode: 0o600 });
    cli.push('--propertyfile', props);
  }
  command = cli.map(quote).join(' ');
  // The build step CI runs before the scan (mvn install, npm ci), so the CLI sees the built dependencies.
  if (env.BUILD) { command = `${env.BUILD} && ${command}`; scope.build = env.BUILD; }
  scope.scan = scans;
  scope.options = keep.length ? keep : undefined;
} else if (['mvn', 'mvnw'].includes(tool)) {
  extra.push('-Dformats=HTML,JSON');
  if (feed) extra.push(`-DnvdDatafeedUrl=${feed}`);
  if (key) extra.push('-DnvdApiKeyEnvironmentVariable=NVD_API_KEY');
} else if (['gradle', 'gradlew'].includes(tool)) {
  // The Gradle plugin reads no -D properties, so an init script sets the feed and the JSON report.
  const init = path.join(env.ARTIFACT_DIR, 'har-dependency-check.init.gradle');
  fs.writeFileSync(init, `// Written by the HAR dependency-check stage.
def val = { p -> p instanceof org.gradle.api.provider.Provider ? p.getOrNull() : p }
allprojects {
  plugins.withId('org.owasp.dependencycheck') {
    afterEvaluate {
      def dc = project.extensions.getByName('dependencyCheck')
      def key = System.getenv('NVD_API_KEY')
      def feed = System.getenv('HAR_DEPENDENCY_CHECK_FEED')
      if (key && !val(dc.nvd.apiKey)) dc.nvd.apiKey = key
      if (feed && !val(dc.nvd.apiKey) && !val(dc.nvd.datafeedUrl)) dc.nvd.datafeedUrl = feed
      def f = (val(dc.formats) ?: []) as List
      if (!f*.toString()*.toUpperCase().any { it in ['JSON', 'ALL'] }) dc.formats = f + (f ? [] : [val(dc.format) ?: 'HTML']) + ['JSON']
    }
  }
}
`);
  extra.push('--init-script', init);
} else if (command) {
  notes.push(`the command does not start with mvn or gradle, so the stage adds no data feed or JSON report to it`);
}
if (extra.length) command = `${command} ${extra.map(quote).join(' ')}`;
scope.command = command.replace(key || '\0', '***');

// ── Run it ───────────────────────────────────────────────────────────────────
const SKIP = new Set(['.git', 'node_modules', '.gradle', '.idea', '.har']);
function walk(dir, depth, out) {
  if (depth > 8) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(p, depth + 1, out); } else if (e.name === 'dependency-check-report.json') out.push(p);
  }
  return out;
}
// A report left from an earlier run must not stand in for this one.
for (const f of walk(env.WORK_DIR, 0, [])) fs.rmSync(f, { force: true });

log(`${scope.command} (log: .har/artifacts/dependency-check/dependency-check.log)`);
const fd = fs.openSync(env.RUN_LOG, 'w');
fs.writeSync(fd, `$ ${scope.command}\n`);
const r = spawnSync('bash', ['-c', command], { cwd: env.WORK_DIR, stdio: ['ignore', fd, fd], env: { ...process.env, HAR_DEPENDENCY_CHECK_FEED: feed } });
fs.closeSync(fd);
fs.rmSync(path.join(env.ARTIFACT_DIR, '.nvd.properties'), { force: true });
const exit = r.status === null ? 1 : r.status;
const text = fs.readFileSync(env.RUN_LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');

// ── Results ──────────────────────────────────────────────────────────────────
const reports = [...walk(env.WORK_DIR, 0, []), ...walk(path.join(env.ARTIFACT_DIR, 'cli'), 0, [])];
const vulns = [];
let dependencies = 0;
let suppressed = 0;
const rel = (f) => (f.startsWith(env.WORK_DIR) ? path.relative(env.WORK_DIR, f) : path.relative(path.dirname(path.dirname(path.dirname(env.ARTIFACT_DIR))), f));
for (const f of reports) {
  let d;
  try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
  for (const dep of d.dependencies || []) {
    dependencies++;
    suppressed += (dep.suppressedVulnerabilities || []).length;
    for (const v of dep.vulnerabilities || []) {
      const scores = [v.cvssv4 && v.cvssv4.baseScore, v.cvssv3 && v.cvssv3.baseScore, v.cvssv2 && v.cvssv2.score].filter((x) => typeof x === 'number');
      vulns.push({ dependency: dep.fileName, package: ((dep.packages || [])[0] || {}).id, id: v.name, severity: v.severity,
        score: scores.length ? Math.round(Math.max(...scores) * 10) / 10 : undefined, known_exploited: v.knownExploitedVulnerability ? true : undefined, report: rel(f) });
    }
  }
}
const seen = new Set();
const unique = vulns.filter((v) => { const k = `${v.dependency}|${v.id}`; if (seen.has(k)) return false; seen.add(k); return true; })
  .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));

// "...vulnerabilities that have a CVSS score greater than or equal to '7.0':" (Maven, CLI) or "greater than '7.0'" (Gradle 13).
const threshold = (text.match(/identified with vulnerabilities that have a CVSS score greater than (?:or equal to )?'([\d.]+)'/) || [])[1];
const defaultCli = env.MODE === 'cli' && !env.COMMAND;
// Exit 14: some analyzers failed, the CLI still wrote its reports but skipped the --failOnCVSS check.
const argv = env.ARGS_LINES ? env.ARGS_LINES.split('\n') : [];
const failOn = argv.map((a, i) => (a === '--failOnCVSS' ? argv[i + 1] : (a.match(/^--failOnCVSS=(.+)$/) || [])[1])).find((x) => x !== undefined);
const cliThreshold = defaultCli && exit === 14 && reports.length && failOn !== undefined && !Number.isNaN(Number(failOn)) ? Number(failOn) : undefined;
const analyzerHints = [
  /\.NET Assembly Analyzer could not be initialized/.test(text) && 'the .NET assembly analyzer needs dotnet 8 or newer on PATH (or --disableAssembly in HARNESS_DEPENDENCY_CHECK_ARGS when the repo\'s CI passes it)',
  /Could not connect to Central search/.test(text) && 'the Maven Central search timed out, so the Central analyzer was skipped (re-run, or --disableCentral when the repo\'s CI passes it)',
].filter(Boolean);
const failedOnScore = Boolean(threshold) || (defaultCli && exit === 15)
  || (cliThreshold !== undefined && unique.some((v) => v.score !== undefined && v.score >= cliThreshold));
const ran = reports.length > 0 || /dependency-check(-maven)?:[^:\s]+:(check|aggregate)\b|> Task \S*:dependencyCheck(Analyze|Aggregate)\b|Dependency-Check is an open source tool/.test(text);
const setsThreshold = env.COMMAND_SET || env.MODE === 'cli'
  ? /failOnCVSS|failBuildOnCVSS/.test(`${env.ARGS_LINES} ${command}`)
  : [path.join(env.WORK_DIR, 'pom.xml'), ...['build.gradle', 'build.gradle.kts'].map((f) => path.join(env.WORK_DIR, f))]
      .some((f) => { try { return /failBuildOnCVSS/.test(fs.readFileSync(f, 'utf8')); } catch { return false; } }) || /failBuildOnCVSS/.test(command);
const result = { reports: reports.map(rel), dependencies_scanned: reports.length ? dependencies : undefined, threshold: threshold ? Number(threshold) : cliThreshold, suppressed: suppressed || undefined };
const done = (o) => {
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ ...scope, ...result, ...o, vulnerabilities: unique }, null, 2) + '\n');
  summary({ ...o, ...result, total_ms: Date.now() - start, vulnerabilities_count: unique.length, vulnerabilities: unique.length ? unique.slice(0, 50) : undefined });
};
const fmt = (v) => `${v.dependency}: ${v.id}${v.score !== undefined ? ` (${v.score})` : ''}${v.known_exploited ? ' known exploited' : ''}`;

if (failedOnScore) {
  const limit = threshold ? Number(threshold) : cliThreshold;
  if (!threshold && cliThreshold !== undefined) notes.push(`some analyzers failed (exit 14), so the CLI skipped its CVSS check and the verdict comes from its report: ${analyzerHints.join('; ') || 'see the log'}`);
  const over = limit !== undefined ? unique.filter((v) => v.score !== undefined && v.score >= limit) : unique;
  const list = (over.length ? over : unique).slice(0, 4).map(fmt).join('; ');
  const n = over.length || unique.length;
  done({ status: 'fail', reason: `Dependency-Check found ${n ? `${n} vulnerabilit${n === 1 ? 'y' : 'ies'}` : 'vulnerabilities'}${threshold ? ` at or above CVSS ${threshold}` : limit !== undefined ? ` at or above CVSS ${limit}` : ''}, the repo's threshold${list ? `: ${list}${n > 4 ? '; ...' : ''}` : ', see .har/artifacts/dependency-check/dependency-check.log'}` });
} else if (exit === 127) {
  done({ status: 'error', error: `the command was not found: ${scope.command}. Install the build tool, or set HARNESS_DEPENDENCY_CHECK_COMMAND, see .har/artifacts/dependency-check/dependency-check.log` });
} else if (defaultCli && exit === 14) {
  done({ status: 'error', error: `some Dependency-Check analyzers failed (exit 14), so the CLI skipped its CVSS check: ${analyzerHints.join('; ') || 'see the log'}${cliThreshold !== undefined ? `. No vulnerability in its report reaches the threshold of ${cliThreshold}` : ''}. See .har/artifacts/dependency-check/dependency-check.log` });
} else if (exit !== 0) {
  const lines = text.split('\n').map((l) => l.trim());
  const wrong = lines.indexOf('* What went wrong:');
  const gradleWhy = wrong >= 0 ? lines.slice(wrong + 1, lines.indexOf('* Try:', wrong) > 0 ? lines.indexOf('* Try:', wrong) : wrong + 4).filter(Boolean) : [];
  const noise = /To see the full stack trace|Re-run Maven|For more information about the errors|See the dependency-check report|^\[ERROR\] (\[Help 1\].*|-> \[Help 1\]|-+)?$|Ignored it\.$|^\[ERROR\] A \.NET 8\.0 or newer runtime/;
  const errs = lines.filter((l) => /^\[ERROR\] \S/.test(l) && !noise.test(l));
  // Data update and database failures, which Gradle hides behind "Analysis failed".
  const data = [...new Set(lines.filter((l) => /NVD Returned Status Code|Error updating|DatabaseException|Unable to (download|connect)|UpdateException/.test(l)).map((l) => l.replace(/^\S*(Exception|Error): /, '').slice(0, 200)))].slice(0, 2);
  const why = [...gradleWhy, ...errs, ...data].slice(0, 6).join(' | ');
  const hint = /Status Code: (403|429)/.test(text) ? '. The NVD API refused the download: set NVD_API_KEY, or leave HARNESS_DEPENDENCY_CHECK_DATAFEED at its default'
    : /Value too long|DatabaseException/.test(text) ? '. An old Dependency-Check can fail on current NVD data: the repo\'s CI likely fails the same way, tell the person to upgrade it'
    : analyzerHints.length ? `. Some analyzers failed: ${analyzerHints.join('; ')}` : '';
  done({ status: 'error', error: `Dependency-Check did not finish (exit ${exit}): ${(why || 'see the log').replace(/\.+$/, '').slice(0, 600)}${hint}. See .har/artifacts/dependency-check/dependency-check.log` });
} else if (!ran) {
  done({ status: 'error', error: `the command ran no Dependency-Check (no dependency-check goal or task ran, and it wrote no dependency-check-report.json). Set HARNESS_DEPENDENCY_CHECK_COMMAND to the command the repo's CI runs, see .har/stages/DEPENDENCY-CHECK.md` });
} else {
  if (!setsThreshold) notes.push('the repo sets no CVSS threshold (failBuildOnCVSS or --failOnCVSS), so Dependency-Check never fails the build: tell the person');
  if (!reports.length) notes.push('Dependency-Check wrote no JSON report, so its findings are only in the log');
  done({ status: 'pass', reason: unique.length
    ? `Dependency-Check reported ${unique.length} vulnerabilit${unique.length === 1 ? 'y' : 'ies'}, below the repo's threshold or with no threshold set: ${unique.slice(0, 3).map(fmt).join('; ')}${unique.length > 3 ? '; ...' : ''}`
    : `Dependency-Check found no vulnerabilities${dependencies ? ` in ${dependencies} dependenc${dependencies === 1 ? 'y' : 'ies'}` : ''}` });
}
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "dependency-check failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
