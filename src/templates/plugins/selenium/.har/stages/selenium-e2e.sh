#!/usr/bin/env bash
# Selenium browser tests for an agent slot: runs the repo's own Selenium suite
# (Maven or Gradle with JUnit or TestNG, pytest, or npm) the way its CI runs it,
# with BASE_URL and API_URL pointing at the slot's app, and fails when a test
# fails. Each failing test is reported with its class, name and message, read
# from the JUnit XML reports the run writes.
#
# Outputs JSON to stdout, progress to stderr.
#
# Usage: ./.har/stages/selenium-e2e.sh <agent-id>
# Settings (.har/harness.env): HARNESS_SELENIUM_COMMAND
# See: ./.har/stages/SELENIUM.md
set -euo pipefail

HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: selenium-e2e.sh <agent-id>}}"

log() { echo "==> [selenium-e2e agent-$AGENT_ID] $*" >&2; }

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

FE_PORT="${FE_PORT:-$(( ${HARNESS_FE_BASE_PORT:-3000} + AGENT_ID * 10 ))}"
API_PORT="${API_PORT:-$(( ${HARNESS_API_BASE_PORT:-8000} + AGENT_ID * 10 ))}"
answers() { curl -s -o /dev/null -m 3 "$1"; }
# The slot's app: the frontend port, or the API port when only that one answers
# (a single-process app runs on API_PORT).
if [ -z "${BASE_URL:-}" ]; then
  BASE_URL="http://localhost:${FE_PORT}"
  answers "$BASE_URL" || ! answers "http://localhost:${API_PORT}" || BASE_URL="http://localhost:${API_PORT}"
fi
export BASE_URL
export API_URL="${API_URL:-http://localhost:${API_PORT}}"

# The suite's build: the first of these that names Selenium.
has_selenium() { [ -f "$1" ] && grep -qiE "$2" "$1"; }
MODE=""
if has_selenium "$WORK_DIR/pom.xml" 'org\.seleniumhq\.selenium'; then
  MODE="maven"
elif has_selenium "$WORK_DIR/build.gradle" 'org\.seleniumhq\.selenium' || has_selenium "$WORK_DIR/build.gradle.kts" 'org\.seleniumhq\.selenium' ||
  has_selenium "$WORK_DIR/gradle/libs.versions.toml" 'org\.seleniumhq\.selenium'; then
  MODE="gradle"
else
  for f in pyproject.toml requirements.txt requirements-dev.txt requirements-test.txt test-requirements.txt dev-requirements.txt setup.py setup.cfg Pipfile; do
    if has_selenium "$WORK_DIR/$f" '(^|[^a-z0-9_-])selenium([^a-z0-9_-]|$)'; then MODE="pytest"; break; fi
  done
  if [ -z "$MODE" ] && has_selenium "$WORK_DIR/package.json" '"selenium-webdriver"'; then MODE="npm"; fi
fi

COMMAND="${HARNESS_SELENIUM_COMMAND:-}"
if [ -z "$COMMAND" ]; then
  case "$MODE" in
    maven) if [ -x "$WORK_DIR/mvnw" ]; then COMMAND="./mvnw -B -ntp verify"; else COMMAND="mvn -B -ntp verify"; fi ;;
    gradle) if [ -x "$WORK_DIR/gradlew" ]; then COMMAND="./gradlew --console=plain test"; else COMMAND="gradle --console=plain test"; fi ;;
    pytest)
      if [ -f "$WORK_DIR/uv.lock" ]; then COMMAND="uv run pytest"
      elif [ -f "$WORK_DIR/poetry.lock" ]; then COMMAND="poetry run pytest"
      elif [ -x "$WORK_DIR/.venv/bin/python" ]; then COMMAND=".venv/bin/python -m pytest"
      else COMMAND="python3 -m pytest"; fi ;;
    npm) COMMAND="npm test" ;;
  esac
fi

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/selenium-e2e"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/selenium.log"
rm -f "$REPORT_PATH" "$RUN_LOG" "$ARTIFACT_DIR/junit.xml"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" ARTIFACT_DIR="$ARTIFACT_DIR" \
COMMAND="$COMMAND" COMMAND_SET="${HARNESS_SELENIUM_COMMAND:-}" MODE="$MODE" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const env = process.env;
const log = (m) => process.stderr.write(`==> [selenium-e2e agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const notes = [];
const scope = { mode: env.MODE || undefined, command_from: env.COMMAND_SET ? 'HARNESS_SELENIUM_COMMAND' : 'default', base_url: env.BASE_URL, api_url: env.API_URL };
const summary = (o) => {
  process.stdout.write(JSON.stringify({ stageId: 'selenium-e2e', kind: 'test', agent_id: Number(env.AGENT_ID), ...scope, ...o,
    note: notes.length ? notes.join('; ') : undefined,
    artifacts: [{ path: '.har/artifacts/selenium-e2e', kind: 'directory' }, { path: '.har/artifacts/selenium-e2e/report.json', kind: 'report' }] }, null, 2) + '\n');
};
const fail = (error) => {
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ status: 'error', error, ...scope }, null, 2) + '\n');
  summary({ status: 'error', error, total_ms: Date.now() - start });
  process.exit(1);
};

if (!env.COMMAND) fail('found no Selenium suite: no pom.xml, build.gradle(.kts), Python requirements or package.json that names Selenium. Set HARNESS_SELENIUM_COMMAND to the command the repo\'s CI runs its browser tests with, see .har/stages/SELENIUM.md');

// pytest writes no JUnit XML unless asked: ask, into the artifact folder.
let command = env.COMMAND;
const junit = path.join(env.ARTIFACT_DIR, 'junit.xml');
const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
if (/(^|[\s/])(py\.test|pytest)(\s|$)/.test(command) && !/--junit-?xml/.test(command)) command += ` --junitxml=${quote(junit)}`;
scope.command = command;

// JUnit XML from an earlier run would be read as this run's: only files this run creates or changes count.
const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '.tox', '.nox', '.har', '.gradle', '.idea', '__pycache__', '.mypy_cache', '.pytest_cache']);
const walk = (dir, depth, out) => {
  if (depth > 10) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(p, depth + 1, out); }
    else if (e.isFile() && e.name.endsWith('.xml')) out.push(p);
  }
  return out;
};
const sig = (f) => { try { const st = fs.statSync(f); return `${st.mtimeMs}:${st.size}`; } catch { return ''; } };
const before = new Map(walk(env.WORK_DIR, 0, []).map((f) => [f, sig(f)]));
fs.rmSync(junit, { force: true });

log(`${command} (BASE_URL=${env.BASE_URL}, log: .har/artifacts/selenium-e2e/selenium.log)`);
const fd = fs.openSync(env.RUN_LOG, 'w');
fs.writeSync(fd, `$ ${command}\n`);
const r = spawnSync('bash', ['-c', command], { cwd: env.WORK_DIR, stdio: ['ignore', fd, fd] });
fs.closeSync(fd);
const exit = r.status === null ? 1 : r.status;
const text = fs.readFileSync(env.RUN_LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');

// ── Results: every JUnit XML report this run wrote ──────────────────────────
const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16))).replace(/&amp;/g, '&');
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`)); return m ? decode(decode(m[1])) : undefined; };
const firstLine = (s) => (s || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
const rel = (f) => path.relative(f.startsWith(env.WORK_DIR) ? env.WORK_DIR : path.dirname(env.ARTIFACT_DIR), f);
const reports = [...new Set([...walk(env.WORK_DIR, 0, []), ...(fs.existsSync(junit) ? [junit] : [])])].filter((f) => {
  try { return before.get(f) !== sig(f) && /<(testsuites?|testcase)[\s>]/.test(fs.readFileSync(f, 'utf8').slice(0, 4000)); } catch { return false; }
});
const tests = new Map();
for (const f of reports) {
  const xml = fs.readFileSync(f, 'utf8');
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const [, attrs, , body = ''] = m;
    const t = { class: attr(attrs, 'classname'), name: attr(attrs, 'name') || '?', outcome: 'passed', report: rel(f) };
    const bad = body.match(/<(failure|error)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/);
    if (bad) {
      t.outcome = bad[1] === 'failure' ? 'failed' : 'error';
      const detail = decode(decode((bad[4] || '').replace(/<!\[CDATA\[|\]\]>/g, '')));
      let msg = attr(bad[2], 'message') || '';
      // A failed setup hook says only that: its cause is in the body.
      if (!msg || /^failed running \w+ hook$/i.test(msg)) msg = [msg, ((detail.match(/^\s*cause: (.+)$/m) || [])[1] || firstLine(detail.replace(/^\[Error[^\n]*\n?/, '')))].filter(Boolean).join(': ');
      t.message = msg.split(/\s*(Host info:|Build info:|System info:|Driver info:)/)[0].replace(/\s+/g, ' ').slice(0, 300);
      t.detail = detail.slice(0, 2000);
      t.type = attr(bad[2], 'type');
    } else if (/<skipped\b/.test(body)) {
      t.outcome = 'skipped';
      const sk = body.match(/<skipped\b([^>]*?)(\/>|>([\s\S]*?)<\/skipped>)/);
      t.message = ((sk && (attr(sk[1], 'message') || firstLine(decode(sk[3] || '')))) || '').replace(/\s+/g, ' ').slice(0, 300) || undefined;
    }
    // Surefire reruns and duplicate reports: one entry per test, the last outcome wins.
    tests.set(`${t.class}|${t.name}`, t);
  }
}
const all = [...tests.values()];
const failing = all.filter((t) => t.outcome === 'failed' || t.outcome === 'error');
const counts = { tests: all.length, passed: all.filter((t) => t.outcome === 'passed').length, failed: failing.length, skipped: all.filter((t) => t.outcome === 'skipped').length };

// Failures that come from the machine, not from the app or the tests.
const ENV_PATTERNS = [
  [/SessionNotCreated|session not created|Could not start a new session|cannot find (Chrome|Firefox) binary|Chrome failed to start|DevToolsActivePort file doesn't exist|binary is not a Firefox executable/i,
    'the browser could not start. Check the browser is installed and its driver matches it (Selenium 4.6 and later fetch the driver through Selenium Manager), and that the suite runs it headless when there is no display'],
  [/Unable to obtain (browser )?driver|Unable to locate or obtain driver|NoSuchDriverException|Selenium Manager (failed|exited)|chromedriver.*(not found|executable needs to be in PATH)|geckodriver.*(not found|executable needs to be in PATH)/i,
    'Selenium found no browser driver. Selenium 4.6 and later download it through Selenium Manager (this needs the network), or put the driver on PATH'],
  [/:4444\b[\s\S]{0,200}(refused|ECONNREFUSED|UnknownHost|timed out)|(refused|ECONNREFUSED)[\s\S]{0,200}:4444\b|SELENIUM_REMOTE_URL[\s\S]{0,200}(refused|ECONNREFUSED)/i,
    'the tests use a Selenium Grid or remote server that does not answer. Start it, or run the browser locally'],
];
const appDown = new RegExp(`ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ECONNREFUSED[^\\n]*(localhost|127\\.0\\.0\\.1)|This site can.t be reached|This page isn.t working|about:neterror|Problem loading page|Unable to connect|${env.BASE_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\n]*(refused|unreachable)`, 'i');
const baseAnswers = () => spawnSync('curl', ['-s', '-o', '/dev/null', '-m', '5', env.BASE_URL]).status === 0;
const envHint = (s) => (ENV_PATTERNS.find(([re]) => re.test(s)) || [])[1]
  || (appDown.test(s) ? `the browser could not reach the app (connection refused). Start the slot's app with har env launch ${env.AGENT_ID} (the tests get BASE_URL=${env.BASE_URL}), or point the suite at the URL it serves on` : undefined);

const result = { exit_code: exit, reports: reports.map(rel), ...counts };
const done = (o) => {
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ ...scope, ...result, ...o, tests: all }, null, 2) + '\n');
  summary({ ...o, ...result, total_ms: Date.now() - start, failing: failing.length ? failing.slice(0, 50).map(({ detail, ...t }) => t) : undefined });
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fmt = (t) => `${t.class ? `${t.class}.` : ''}${t.name}${t.message ? `: ${t.message.replace(/\.+$/, '')}` : ''}`;
const errorLines = () => {
  const lines = text.split('\n').map((l) => l.trim());
  const wrong = lines.indexOf('* What went wrong:');
  const gradle = wrong >= 0 ? lines.slice(wrong + 1, wrong + 4).filter(Boolean) : [];
  const maven = lines.filter((l) => /^\[ERROR\] \S/.test(l) && !/To see the full stack trace|Re-run Maven|For more information|\[Help 1\]|^\[ERROR\] -+$|Tests run:|There are test failures|Please refer to/.test(l));
  const py = lines.filter((l) => /^(E\s+|ERROR:?\s+|error:\s+)\S|^(ImportError|ModuleNotFoundError)\b/.test(l));
  return [...gradle, ...maven, ...py].slice(0, 5).join(' | ').slice(0, 600);
};

if (failing.length) {
  const textOf = (t) => `${t.message || ''} ${t.type || ''} ${t.detail || ''}`;
  const hints = [...new Set(failing.map((t) => envHint(textOf(t))).filter(Boolean))];
  const allEnv = failing.every((t) => envHint(textOf(t)));
  // A browser error page or a refused connection, and the slot's app not answering: the app is down, not broken.
  const down = failing.some((t) => appDown.test(textOf(t)) && !ENV_PATTERNS.some(([re]) => re.test(textOf(t)))) && !baseAnswers();
  if (exit === 0) {
    notes.push(`${failing.length} test${failing.length === 1 ? '' : 's'} failed but the command passed, so the build ignores test failures (such as maven.test.failure.ignore): tell the person`);
    done({ status: 'pass', reason: `Selenium suite passed with ${counts.passed} passing and ${failing.length} ignored failure${failing.length === 1 ? '' : 's'}: ${failing.slice(0, 3).map(fmt).join('; ')}` });
  } else if (down) {
    done({ status: 'error', error: `the slot's app does not answer at BASE_URL=${env.BASE_URL}, so ${failing.length} test${failing.length === 1 ? '' : 's'} failed on the browser's error page. Start it with har env launch ${env.AGENT_ID}, or point the suite at the URL the app serves on, see .har/stages/SELENIUM.md. First: ${fmt(failing[0])}` });
  } else if (allEnv) {
    done({ status: 'error', error: `every failing test (${failing.length} of ${counts.tests}${counts.passed ? `, ${counts.passed} passed` : ''}) failed before reaching the app: ${hints.join('; ')}. First: ${fmt(failing[0])}. See .har/artifacts/selenium-e2e/selenium.log` });
  } else {
    if (hints.length) notes.push(`some failures look environmental: ${hints.join('; ')}`);
    done({ status: 'fail', reason: `${failing.length} of ${counts.tests} Selenium test${counts.tests === 1 ? '' : 's'} failed: ${failing.slice(0, 4).map(fmt).join('; ')}${failing.length > 4 ? '; ...' : ''}` });
  }
} else if (exit === 127) {
  done({ status: 'error', error: `the command was not found: ${command}. Install the build tool, or set HARNESS_SELENIUM_COMMAND, see .har/artifacts/selenium-e2e/selenium.log` });
} else if (exit !== 0) {
  const why = errorLines();
  const hint = envHint(text);
  const noTests = /no tests ran|collected 0 items|No tests found|No tests to run|exit code 5\b/i.test(text) || (/pytest/.test(command) && exit === 5);
  done({ status: 'error', error: noTests
    ? `no tests ran (the command found or selected no tests). Check the command matches the one the repo's CI runs, see .har/artifacts/selenium-e2e/selenium.log`
    : `the command failed (exit ${exit}) without a failing test in a JUnit XML report: ${why || 'see the log'}${hint ? `. ${hint}` : ''}. See .har/artifacts/selenium-e2e/selenium.log` });
} else if (reports.length && !counts.tests) {
  done({ status: 'error', error: 'no tests ran: the JUnit XML reports list no test. Check the command selects the Selenium tests the repo\'s CI runs, see .har/artifacts/selenium-e2e/selenium.log' });
} else {
  if (!reports.length) notes.push('the run wrote no JUnit XML report, so the verdict comes from the exit code alone and failing tests are only in the log. A JUnit reporter (such as mocha-junit-reporter or node --test --test-reporter=junit) lists them in the result');
  if (counts.tests && counts.skipped === counts.tests) notes.push('every test was skipped: check the suite runs in this environment');
  else if (counts.skipped) {
    const why = new Map();
    for (const t of all) if (t.outcome === 'skipped' && t.message) why.set(t.message, (why.get(t.message) || 0) + 1);
    const top = [...why].sort((a, b) => b[1] - a[1])[0];
    if (top) notes.push(`${counts.skipped} test${counts.skipped === 1 ? '' : 's'} skipped, ${top[1]} of them with: ${top[0].slice(0, 200)}`);
  }
  done({ status: 'pass', reason: counts.tests
    ? `${counts.passed} Selenium test${counts.passed === 1 ? '' : 's'} passed${counts.skipped ? `, ${counts.skipped} skipped` : ''}`
    : 'the Selenium command passed' });
}
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "selenium-e2e failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
