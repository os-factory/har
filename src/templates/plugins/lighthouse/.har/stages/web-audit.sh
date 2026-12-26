#!/usr/bin/env bash
# Lighthouse CI audit of the agent slot's running app.
# Runs `lhci collect`, `lhci assert` and `lhci upload` with the repo's own
# Lighthouse CI config (lighthouserc.*), changing only what must change on this
# machine: the URLs point at the slot's app, the server CI starts is replaced by
# that app, and reports are written to .har/artifacts/web-audit/ instead of
# being uploaded. Passes or fails on `lhci assert`.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/web-audit.sh <agent-id>
#
# Prerequisites: the slot's app up (har env launch <agent-id>), Node.js and npm
# (the stage installs @lhci/cli once into ~/.cache/har/lhci/<version>), and
# Chrome or Chromium.
# See: ./.har/stages/LIGHTHOUSE.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: web-audit.sh <agent-id>}}"
PINNED_VERSION="0.18.0"
LHCI_VERSION="${HARNESS_LHCI_VERSION:-$PINNED_VERSION}"
LHCI_VERSION="${LHCI_VERSION#v}"
CONFIG_SETTING="${HARNESS_LHCI_CONFIG:-}"
RUN_SUBDIR="${HARNESS_LHCI_DIR:-}"
URLS_SETTING="${HARNESS_LHCI_URLS:-}"
RUNS_SETTING="${HARNESS_LHCI_RUNS:-}"
PRESET_SETTING="${HARNESS_LHCI_PRESET:-}"
BUDGETS="${HARNESS_LHCI_BUDGETS:-}"
UPLOAD="${HARNESS_LHCI_UPLOAD:-filesystem}"
REPORT_ONLY="${HARNESS_LHCI_REPORT_ONLY:-0}"
CHROME_SETTING="${HARNESS_LHCI_CHROME_PATH:-}"
CHROME_FLAGS="${HARNESS_LHCI_CHROME_FLAGS:-}"
BASE_URL="${HARNESS_LHCI_BASE_URL:-}"
LHCI_BIN="${HARNESS_LHCI_BIN:-}"
CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/har/lhci"
CACHE_DIR="$CACHE_ROOT/$LHCI_VERSION"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/web-audit"
rm -rf "$ARTIFACT_DIR"
mkdir -p "$ARTIFACT_DIR"
LOG="$ARTIFACT_DIR/lhci.log"
: >"$LOG"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }
log() { echo "==> [web-audit agent-$AGENT_ID] $*" >&2; }
START=$(now_ms)

# Prints the stage result and exits. Args: audit|error [error message].
# "audit" reads the exit codes of collect and assert, the LHRs in .lighthouseci
# and assertion-results.json. Exit 1 from assert with error-level failures in
# assertion-results.json is a fail; any other non-zero exit is an error.
read -r -d '' RESULT_JS <<'JS' || true
const fs = require('fs');
const path = require('path');
const env = process.env;
const art = env.ARTIFACT_DIR;
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return undefined; } };
const plan = readJson(path.join(art, 'plan.json')) || {};
let logText = '';
try { logText = fs.readFileSync(env.LOG, 'utf8'); } catch {}
let error = env.ERROR || undefined;
const notes = [...(plan.notes || [])];
const median = (xs) => { const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b); if (!s.length) return null; const m = Math.floor((s.length - 1) / 2); return s.length % 2 ? s[m] : (s[m] + s[m + 1]) / 2; };
const round = (x) => (x === null ? null : Math.round(x * 1000) / 1000);
// lhci's own error line from the log: a runtime error, else its first Error: line.
const lhciError = (section) => {
  const part = logText.split(/^(?=### lhci )/m).find((s) => s.startsWith('### lhci ' + section)) || '';
  const m = part.match(/^Runtime error encountered: (.+)$/m) || part.match(/^(?:Error|[A-Za-z]*Error): (.+)$/m);
  return m ? m[1].trim().slice(0, 300) : '';
};
const lhrs = [];
const dir = env.LHCI_DATA;
if (dir && fs.existsSync(dir)) {
  for (const f of fs.readdirSync(dir).filter((f) => /^lhr-.*\.json$/.test(f)).sort()) {
    const lhr = readJson(path.join(dir, f));
    if (lhr && lhr.categories) lhrs.push(lhr);
  }
}
const perfAudits = new Set();
for (const lhr of lhrs) for (const ref of ((lhr.categories.performance || {}).auditRefs || [])) perfAudits.add(ref.id);
const byUrl = new Map();
for (const lhr of lhrs) { const u = lhr.requestedUrl; if (!byUrl.has(u)) byUrl.set(u, []); byUrl.get(u).push(lhr); }
const urls = (plan.urls || []).map((u) => {
  const runs = byUrl.get(u.url) || [];
  const scores = {};
  for (const id of [...new Set(runs.flatMap((r) => Object.keys(r.categories)))]) scores[id] = round(median(runs.map((r) => (r.categories[id] || {}).score)));
  return { ...u, runs: runs.length, scores: runs.length ? scores : undefined };
});
const first = lhrs[0];
const machine = first ? {
  benchmark_index: round(median(lhrs.map((l) => (l.environment || {}).benchmarkIndex))),
  throttling_method: (first.configSettings || {}).throttlingMethod,
  cpu_slowdown_multiplier: ((first.configSettings || {}).throttling || {}).cpuSlowdownMultiplier,
  form_factor: (first.configSettings || {}).formFactor,
} : undefined;
const results = readJson(path.join(art, 'assertion-results.json'));
const failed = (Array.isArray(results) ? results : []).filter((r) => !r.passed).map((r) => ({
  url: r.url,
  audit: r.auditId + (r.auditProperty ? ':' + r.auditProperty : ''),
  assertion: r.name,
  level: r.level || 'error',
  operator: r.operator,
  expected: r.expected,
  actual: r.actual,
  performance: (r.auditId === 'categories' ? r.auditProperty === 'performance' : perfAudits.has(r.auditId)) || undefined,
  title: r.auditTitle || undefined,
}));
const errors = failed.filter((f) => f.level === 'error');
const warns = failed.filter((f) => f.level === 'warn');
let status = 'error';
if (!error && env.MODE === 'audit') {
  const collectExit = Number(env.COLLECT_EXIT);
  const assertExit = env.ASSERT_EXIT === '' ? null : Number(env.ASSERT_EXIT);
  if (collectExit !== 0) {
    error = 'lhci collect failed' + (lhciError('collect') ? ': ' + lhciError('collect') : ' (exit ' + collectExit + ')') + '. See .har/artifacts/web-audit/lhci.log';
  } else if (!lhrs.length) {
    error = 'lhci collect wrote no Lighthouse results. See .har/artifacts/web-audit/lhci.log';
  } else if (assertExit === null) {
    status = 'pass';
  } else if (assertExit === 0) {
    status = 'pass';
  } else if (assertExit === 1 && errors.length) {
    status = 'fail';
  } else {
    error = 'lhci assert failed' + (lhciError('assert') ? ': ' + lhciError('assert') : ' (exit ' + assertExit + ')') + '. See .har/artifacts/web-audit/lhci.log';
  }
}
if (error) status = 'error';
if (warns.length && status !== 'error') notes.push(warns.length + ' warn-level assertion(s) failed. They do not fail the stage, as in lhci assert');
if (env.UPLOAD_NOTE) notes.push(env.UPLOAD_NOTE);
const perfFailed = failed.filter((f) => f.performance);
if (perfFailed.length && machine) {
  notes.push(perfFailed.length + ' failed assertion(s) measure performance, which depends on the machine running Chrome. This run had benchmark index ' + machine.benchmark_index +
    ' with ' + machine.throttling_method + ' throttling. Compare with the benchmarkIndex in the CI run\'s reports before treating them as regressions');
}
const outcome = error ? 'error' : errors.length ? 'failed' : 'passed';
if (status === 'fail' && env.REPORT_ONLY === '1') {
  status = 'pass';
  notes.push(errors.length + ' error-level assertion(s) failed, not failing the stage (HARNESS_LHCI_REPORT_ONLY=1)');
}
const out = {
  status: status === 'error' ? 'fail' : status,
  outcome,
  stageId: 'web-audit',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Number(env.TOTAL_MS) || 0,
  lhci_version: env.LHCI_VERSION,
  lighthouse_version: first ? first.lighthouseVersion : undefined,
  chrome: env.CHROME || undefined,
  chrome_version: env.CHROME_VERSION.trim() || undefined,
  config: plan.config === undefined ? undefined : plan.config,
  base_url: plan.base_url,
  url_source: plan.url_source,
  runs: plan.runs,
  assertions: plan.assertions,
  upload: env.UPLOAD,
  report_only: env.REPORT_ONLY === '1',
  urls: urls.length ? urls : undefined,
  machine,
  failed_assertions: failed,
  error_count: errors.length,
  warn_count: warns.length,
  notes: notes.length ? notes : undefined,
  error,
  artifacts: [
    { path: '.har/artifacts/web-audit', kind: 'directory' },
    { path: '.har/artifacts/web-audit/reports', kind: 'report' },
    { path: '.har/artifacts/web-audit/lhci.log', kind: 'log' },
  ],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exit(out.status === 'pass' ? 0 : 1);
JS
result() {
  TOTAL_MS=$(( $(now_ms) - START ))
  MODE="$1" ERROR="${2:-}" AGENT_ID="$AGENT_ID" TOTAL_MS="$TOTAL_MS" ARTIFACT_DIR="$ARTIFACT_DIR" LOG="$LOG" \
  LHCI_DATA="${LHCI_DATA:-}" COLLECT_EXIT="${COLLECT_EXIT:-}" ASSERT_EXIT="${ASSERT_EXIT:-}" LHCI_VERSION="$LHCI_VERSION" \
  CHROME="${CHROME:-}" CHROME_VERSION="${CHROME_VERSION:-}" UPLOAD="$UPLOAD" UPLOAD_NOTE="${UPLOAD_NOTE:-}" REPORT_ONLY="$REPORT_ONLY" node -e "$RESULT_JS"
  exit $?
}

# ── Settings ──────────────────────────────────────────────────────────────────
case "$LHCI_VERSION" in
  *[!0-9.]*|.*|*.|*..*|"") result error "HARNESS_LHCI_VERSION must be an @lhci/cli release such as $PINNED_VERSION (got '${HARNESS_LHCI_VERSION:-}')" ;;
esac
[ -z "$RUNS_SETTING" ] || [[ "$RUNS_SETTING" =~ ^[1-9][0-9]*$ ]] ||
  result error "HARNESS_LHCI_RUNS must be a whole number of runs per URL, 1 or more (got '$RUNS_SETTING')"
case "$PRESET_SETTING" in
  ""|none|lighthouse:recommended|lighthouse:no-pwa|lighthouse:all) ;;
  *) result error "HARNESS_LHCI_PRESET must be one of: lighthouse:recommended lighthouse:no-pwa lighthouse:all none (got '$PRESET_SETTING')" ;;
esac
case "$UPLOAD" in
  filesystem|temporary-public-storage|lhci) ;;
  *) result error "HARNESS_LHCI_UPLOAD must be one of: filesystem temporary-public-storage lhci (got '$UPLOAD')" ;;
esac
case "$REPORT_ONLY" in 0|1) ;; *) result error "HARNESS_LHCI_REPORT_ONLY must be 0 or 1 (got '$REPORT_ONLY')" ;; esac
# Lighthouse only audits the slot's app, never a shared environment.
is_local() { printf '%s' "$1" | grep -Eq '^https?://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$)'; }
if [ -n "$BASE_URL" ] && ! is_local "$BASE_URL"; then
  result error "HARNESS_LHCI_BASE_URL ${BASE_URL} is not on this machine. The web-audit stage only audits the slot's app (http://localhost:<port>)"
fi

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
RUN_DIR="$WORK_DIR${RUN_SUBDIR:+/$RUN_SUBDIR}"
[ -d "$RUN_DIR" ] || result error "HARNESS_LHCI_DIR $RUN_SUBDIR is not a folder in the work dir"
abs() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$2" "$1" ;; esac; }
if [ -n "$BUDGETS" ]; then
  BUDGETS="$(abs "$BUDGETS" "$RUN_DIR")"
  [ -f "$BUDGETS" ] || result error "HARNESS_LHCI_BUDGETS $BUDGETS does not exist"
fi

# ── Resolve lhci ──────────────────────────────────────────────────────────────
# HARNESS_LHCI_BIN or lhci on PATH at the pinned version, else the copy in the
# user cache, else npm installs @lhci/cli@<version> there once. The target
# repo's node_modules is never touched.
cli_version() { "$1" --version 2>/dev/null | sed -n 's/^\([0-9][0-9.]*[0-9]\).*/\1/p' | head -1; }
LHCI=""
if [ -n "$LHCI_BIN" ]; then
  LHCI_BIN="$(abs "$LHCI_BIN" "$WORK_DIR")"
  [ -x "$LHCI_BIN" ] || result error "HARNESS_LHCI_BIN $LHCI_BIN is not an executable file"
  found="$(cli_version "$LHCI_BIN")"
  [ "$found" = "$LHCI_VERSION" ] || result error "HARNESS_LHCI_BIN is lhci ${found:-of unknown version}, not $LHCI_VERSION (HARNESS_LHCI_VERSION)"
  LHCI="$LHCI_BIN"
elif command -v lhci >/dev/null 2>&1 && [ "$(cli_version lhci)" = "$LHCI_VERSION" ]; then
  LHCI="$(command -v lhci)"
else
  command -v lhci >/dev/null 2>&1 && log "lhci on PATH is $(cli_version lhci || true), not $LHCI_VERSION: using @lhci/cli@$LHCI_VERSION from $CACHE_DIR"
  LHCI="$CACHE_DIR/node_modules/.bin/lhci"
  if [ ! -x "$LHCI" ]; then
    command -v npm >/dev/null 2>&1 || result error "npm not found. The web-audit stage installs @lhci/cli@$LHCI_VERSION with npm. Install Node.js and npm"
    log "Installing @lhci/cli@$LHCI_VERSION (about 85 to 130 MB) into $CACHE_DIR"
    mkdir -p "$CACHE_ROOT"
    tmp="$(mktemp -d "$CACHE_ROOT/.install.XXXXXX")"
    echo "### npm install @lhci/cli@$LHCI_VERSION" >>"$LOG"
    if ! npm install --prefix "$tmp" --no-save --no-package-lock --no-audit --no-fund --ignore-scripts \
      "@lhci/cli@$LHCI_VERSION" </dev/null >>"$LOG" 2>&1 || [ ! -x "$tmp/node_modules/.bin/lhci" ]; then
      rm -rf "$tmp"
      result error "Could not install @lhci/cli@$LHCI_VERSION with npm. Check the network, the npm registry and HARNESS_LHCI_VERSION. See .har/artifacts/web-audit/lhci.log"
    fi
    if [ -d "$CACHE_DIR" ]; then rm -rf "$tmp"; else mv "$tmp" "$CACHE_DIR"; fi
  fi
  found="$(cli_version "$LHCI")"
  [ "$found" = "$LHCI_VERSION" ] || result error "lhci in $CACHE_DIR is ${found:-of unknown version}, not $LHCI_VERSION. Delete that folder and re-run"
fi
# lhci needs the Node.js its package.json asks for (>=22.19.0 for 0.18.0).
engines="$(node -e 'try{const p=require(process.argv[1]);process.stdout.write((p.engines&&p.engines.node)||"")}catch{}' \
  "$(dirname "$(node -e 'process.stdout.write(require("fs").realpathSync(process.argv[1]))' "$LHCI")")/../package.json" 2>/dev/null || true)"
case "$engines" in
  ">="[0-9]*)
    node -e 'const w=process.argv[1].slice(2).split(".").map(Number),h=process.versions.node.split(".").map(Number);for(let i=0;i<3;i++){if((h[i]||0)!==(w[i]||0))process.exit((h[i]||0)>(w[i]||0)?0:1)}' "$engines" ||
      result error "lhci $LHCI_VERSION needs Node.js $engines; this is Node.js $(node -v). Switch Node.js (nvm use 22) and re-run" ;;
esac

# ── Resolve Chrome ────────────────────────────────────────────────────────────
# HARNESS_LHCI_CHROME_PATH, else CHROME_PATH, else an installed Chrome or
# Chromium, else Chrome for Testing from Playwright's or puppeteer's cache.
# lhci silently falls back to another Chrome when a chromePath does not exist,
# so the stage checks the path itself.
CHROME=""
if [ -n "$CHROME_SETTING" ]; then
  CHROME="$(abs "$CHROME_SETTING" "$WORK_DIR")"
  [ -x "$CHROME" ] && [ -f "$CHROME" ] || result error "HARNESS_LHCI_CHROME_PATH $CHROME is not an executable file"
elif [ -n "${CHROME_PATH:-}" ]; then
  CHROME="$CHROME_PATH"
  [ -x "$CHROME" ] && [ -f "$CHROME" ] || result error "CHROME_PATH $CHROME is not an executable file. Fix it, or unset it to use an installed Chrome"
else
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/Applications/Chromium.app/Contents/MacOS/Chromium" \
    $(command -v google-chrome-stable google-chrome chromium chromium-browser 2>/dev/null || true); do
    [ -x "$c" ] && { CHROME="$c"; break; }
  done
  if [ -z "$CHROME" ]; then
    for c in "${PLAYWRIGHT_BROWSERS_PATH:-$HOME/Library/Caches/ms-playwright}"/chromium-*/chrome-mac*/"Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
      "${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"/chromium-*/chrome-linux*/chrome \
      "$HOME"/.cache/puppeteer/chrome/*/chrome-mac*/"Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
      "$HOME"/.cache/puppeteer/chrome/*/chrome-linux*/chrome; do
      [ -x "$c" ] && CHROME="$c"
    done
  fi
  [ -n "$CHROME" ] || result error "No Chrome or Chromium found. Install Google Chrome, or run npx @puppeteer/browsers install chrome@stable, or set HARNESS_LHCI_CHROME_PATH"
fi

# ── Target: HARNESS_LHCI_BASE_URL, else the first slot port that answers ─────
answers() { curl -s -o /dev/null --max-time 5 "$1"; }
if [ -n "$BASE_URL" ]; then
  answers "$BASE_URL" || result error "HARNESS_LHCI_BASE_URL ${BASE_URL} does not answer. Start the app or fix HARNESS_LHCI_BASE_URL in .har/harness.env"
else
  for port in "${FE_PORT:-}" "${API_PORT:-}"; do
    [ -n "$port" ] && answers "http://localhost:${port}/" && { BASE_URL="http://localhost:${port}"; break; }
  done
  [ -n "$BASE_URL" ] || result error "No app answers on the slot's ports (FE_PORT=${FE_PORT:-unset}, API_PORT=${API_PORT:-unset}). Start it with har env launch ${AGENT_ID}, or set HARNESS_LHCI_BASE_URL in .har/harness.env"
fi

# ── Config ────────────────────────────────────────────────────────────────────
# The rc file lhci finds in the folder CI runs it in, or HARNESS_LHCI_CONFIG
# (none: no rc file, as with --no-lighthouserc).
CONFIG=""
case "$CONFIG_SETTING" in
  none) ;;
  "")
    for f in .lighthouserc.cjs lighthouserc.cjs .lighthouserc.mjs lighthouserc.mjs .lighthouserc.js lighthouserc.js \
      .lighthouserc.json lighthouserc.json .lighthouserc.yml lighthouserc.yml .lighthouserc.yaml lighthouserc.yaml; do
      [ -f "$RUN_DIR/$f" ] && { CONFIG="$RUN_DIR/$f"; break; }
    done ;;
  *)
    CONFIG="$(abs "$CONFIG_SETTING" "$RUN_DIR")"
    [ -f "$CONFIG" ] || result error "HARNESS_LHCI_CONFIG $CONFIG does not exist" ;;
esac

# Reads the config the way lhci does and plans the run: the URLs mapped onto the
# slot's app, the number of runs, and where assertions come from (as lhci autorun
# decides). Writes plan.json and prints one "<command>\t<arg>" line per argument.
read -r -d '' PLAN_JS <<'JS' || true
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const env = process.env;
const notes = [];
const fail = (msg) => { process.stderr.write(msg + '\n'); process.exit(3); };
const list = (s) => (s ? s.split(/[\s,]+/).filter(Boolean) : []);
const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);

// lighthouserc sections, as @lhci/utils reads them (ci and lhci keys, extends).
function loadRc(file) {
  let rc;
  if (/\.(cjs|mjs|js)$/i.test(file)) {
    const mod = require(file);
    rc = mod && mod.__esModule && 'default' in mod ? mod.default : mod;
  } else if (/\.ya?ml$/i.test(file)) {
    let yaml;
    try { yaml = createRequire(fs.realpathSync(env.LHCI))('js-yaml'); } catch { fail('Reading a YAML lighthouserc needs js-yaml from the @lhci/cli install, and ' + env.LHCI + ' has none'); }
    rc = yaml.load(fs.readFileSync(file, 'utf8'));
  } else {
    rc = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  rc = rc || {};
  const ci = { ...(rc.ci || {}), ...(rc.lhci || {}) };
  if (ci.extends) {
    const base = loadRc(path.resolve(path.dirname(file), ci.extends));
    for (const k of ['collect', 'assert', 'upload']) if (base[k] || ci[k]) ci[k] = { ...(base[k] || {}), ...(ci[k] || {}) };
  }
  return ci;
}
let ci = {};
if (env.CONFIG) {
  try { ci = loadRc(env.CONFIG); } catch (e) { fail('Could not read ' + env.CONFIG + ': ' + String(e.message || e).split('\n')[0]); }
}
const collect = ci.collect || {};
const runDir = env.RUN_DIR;

// URLs: the setting, else the config's, else the HTML files lhci would find in
// staticDistDir (same depth, cap and blocklist), else the HTML files of the
// build folder lhci autorun picks (dist, build, out, _site, public), else /.
let ciUrls = list(env.URLS_SETTING);
let source = 'HARNESS_LHCI_URLS';
if (!ciUrls.length && arr(collect.url).length) { ciUrls = arr(collect.url).map(String); source = 'config'; }
let staticDir = env.STATIC_DIR_SETTING || collect.staticDistDir;
if (!ciUrls.length && !staticDir) {
  staticDir = ['dist', 'build', 'out', '_site', 'public'].find((d) => {
    try { return fs.readdirSync(path.join(runDir, d)).some((f) => f.endsWith('.html')); } catch { return false; }
  });
  if (staticDir) notes.push('No URLs or staticDistDir set, so the stage audits the HTML files in ' + staticDir + ', the folder lhci autorun picks');
}
if (!ciUrls.length && staticDir) {
  const dist = path.resolve(runDir, String(staticDir));
  if (!fs.existsSync(dist)) fail('CI audits the static build in ' + staticDir + ', which is not in the work dir. Build it as CI does, or set HARNESS_LHCI_URLS');
  const ignored = new Set(['node_modules', 'bower_components', 'jspm_packages', 'web_modules', 'tmp']);
  const find = (d, depth) => {
    const entries = fs.readdirSync(d, { withFileTypes: true });
    const out = entries.filter((e) => e.isFile() && /\.html?$/.test(e.name)).map((e) => e.name);
    if (depth === 0) return out;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.includes('.') || ignored.has(e.name)) continue;
      out.push(...find(path.join(d, e.name), depth - 1).map((f) => e.name + '/' + f));
    }
    return out;
  };
  const block = new Set(arr(collect.autodiscoverUrlBlocklist).map((u) => new URL(u, 'http://localhost').pathname));
  const max = collect.maxAutodiscoverUrls === 0 ? Infinity : collect.maxAutodiscoverUrls || 5;
  ciUrls = find(dist, Math.floor(collect.staticDirFileDiscoveryDepth || 2)).map((f) => '/' + f).filter((p) => !block.has(p)).slice(0, max);
  if (!ciUrls.length) fail('CI audits the static build in ' + staticDir + ', which has no HTML files. Build it as CI does, or set HARNESS_LHCI_URLS');
  source = 'staticDistDir';
}
if (!ciUrls.length) { ciUrls = ['/']; source = 'default'; }
const base = env.BASE_URL.replace(/\/+$/, '');
const urls = ciUrls.map((u) => {
  let p = u;
  if (/^[a-z]+:\/\//i.test(u)) { const x = new URL(u); p = x.pathname + x.search + x.hash; }
  if (!p.startsWith('/')) p = '/' + p;
  return { ci_url: u === base + p ? undefined : u, url: base + p };
});
if (source === 'staticDistDir') notes.push('CI audits the static build in ' + staticDir + ' with lhci\'s own server. The slot\'s app must serve that same build for the results to match (.har/stages/web-audit-serve.cjs serves it the same way)');
if (collect.startServerCommand) notes.push('CI starts the app with "' + collect.startServerCommand + '". The stage audits the slot\'s app instead');
if (collect.method === 'psi') notes.push('The config runs Lighthouse through PageSpeed Insights (method psi), which only reaches public URLs. The stage runs Lighthouse locally');

const runs = Number(env.RUNS_SETTING || collect.numberOfRuns || 3);
if (runs === 1) notes.push('One Lighthouse run per URL. Scores vary between runs; lhci uses 3 by default and takes the median');

// Assertions, as lhci autorun decides: the config's assert section, else a preset
// when the config has neither assert nor upload, else none.
const a = ci.assert;
const hasAssert = a && Object.keys(a).length > 0;
const assertArgs = [];
let assertions;
if (env.BUDGETS) { assertArgs.push('--budgetsFile=' + env.BUDGETS); assertions = 'budgets'; }
else if (hasAssert) {
  assertions = 'config';
  if (env.PRESET_SETTING) notes.push('HARNESS_LHCI_PRESET is ignored: the config has its own assertions');
  const levels = Object.values(a.assertions || {}).map((v) => (Array.isArray(v) ? v[0] : v));
  if (!a.preset && !a.assertMatrix && !a.budgetsFile && levels.length && !levels.includes('error')) {
    notes.push('Every assertion in the config is at warn or off, so Lighthouse CI never fails the build');
  }
} else if (env.PRESET_SETTING && env.PRESET_SETTING !== 'none') { assertArgs.push('--preset=' + env.PRESET_SETTING); assertions = 'preset ' + env.PRESET_SETTING; }
else if (!env.PRESET_SETTING && !ci.upload) { assertArgs.push('--preset=lighthouse:recommended'); assertions = 'preset lighthouse:recommended'; if (env.CONFIG) notes.push('The config has no assertions, so the stage uses lighthouse:recommended as lhci autorun does'); }
else { assertions = 'none'; notes.push(env.PRESET_SETTING === 'none' ? 'No assertions (HARNESS_LHCI_PRESET=none), so nothing can fail' : 'The config asserts nothing (it has an upload section and no assert section), so lhci autorun skips assert and nothing can fail. Set HARNESS_LHCI_PRESET to assert locally'); }

const upload = (ci.upload || {}).target;
if (upload && upload !== 'filesystem' && env.UPLOAD === 'filesystem') notes.push('CI uploads reports to ' + upload + '. The stage keeps them in .har/artifacts/web-audit/reports (HARNESS_LHCI_UPLOAD=filesystem)');

const configFlag = env.CONFIG ? '--config=' + env.CONFIG : env.NO_RC === '1' ? '--no-lighthouserc' : '';
const plan = {
  config: env.CONFIG ? path.relative(env.WORK_DIR, env.CONFIG) : null,
  base_url: base,
  url_source: source,
  urls,
  runs,
  assertions,
  notes,
};
fs.writeFileSync(path.join(env.ARTIFACT_DIR, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
const lines = [];
const add = (cmd, arg) => { if (arg) lines.push(cmd + '\t' + arg); };
add('config', configFlag);
for (const u of urls) add('collect', '--url=' + u.url);
add('collect', '--numberOfRuns=' + runs);
add('collect', '--startServerCommand=');
add('collect', '--staticDistDir=');
add('collect', '--chromePath=' + env.CHROME);
if (env.CHROME_FLAGS) add('collect', '--settings.chromeFlags=' + env.CHROME_FLAGS);
if (assertions !== 'none') { add('assert', '--run'); for (const x of assertArgs) add('assert', x); }
process.stdout.write(lines.join('\n') + '\n');
JS
set +e
PLAN="$(cd "$RUN_DIR" && CONFIG="$CONFIG" NO_RC="$([ "$CONFIG_SETTING" = none ] && echo 1)" LHCI="$LHCI" RUN_DIR="$RUN_DIR" WORK_DIR="$WORK_DIR" \
  URLS_SETTING="$URLS_SETTING" STATIC_DIR_SETTING="${HARNESS_LHCI_STATIC_DIST_DIR:-}" RUNS_SETTING="$RUNS_SETTING" PRESET_SETTING="$PRESET_SETTING" BUDGETS="$BUDGETS" \
  BASE_URL="$BASE_URL" CHROME="$CHROME" CHROME_FLAGS="$CHROME_FLAGS" UPLOAD="$UPLOAD" ARTIFACT_DIR="$ARTIFACT_DIR" \
  node -e "$PLAN_JS" 2>"$ARTIFACT_DIR/plan.err")"
code=$?
set -e
case "$code" in
  0) ;;
  3) result error "$(tail -1 "$ARTIFACT_DIR/plan.err")" ;;
  *) result error "Could not plan the lhci run: $(grep -m1 -E 'Error' "$ARTIFACT_DIR/plan.err" || tail -1 "$ARTIFACT_DIR/plan.err")" ;;
esac
rm -f "$ARTIFACT_DIR/plan.err"

CONFIG_ARGS=()
COLLECT_ARGS=()
ASSERT_ARGS=()
RUN_ASSERT=0
while IFS="$(printf '\t')" read -r cmd arg; do
  case "$cmd" in
    config) CONFIG_ARGS+=("$arg") ;;
    collect) COLLECT_ARGS+=("$arg") ;;
    assert) if [ "$arg" = --run ]; then RUN_ASSERT=1; else ASSERT_ARGS+=("$arg"); fi ;;
  esac
done <<EOF
$PLAN
EOF

# Every URL must answer before Chrome starts: a wrong path is a mapping problem.
while IFS= read -r url; do
  [ -n "$url" ] || continue
  http="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$url" || true)"
  case "$http" in
    000) result error "The slot's app does not answer at $url" ;;
    4*|5*) result error "The slot's app returns HTTP $http at $url. Check the URL mapping (HARNESS_LHCI_URLS, HARNESS_LHCI_BASE_URL) and what the slot serves" ;;
  esac
done <<EOF
$(node -e 'for (const u of require(process.argv[1]).urls) console.log(u.url)' "$ARTIFACT_DIR/plan.json")
EOF

# ── Run lhci in the folder CI runs it in ─────────────────────────────────────
# lhci keeps its data in ./.lighthouseci. The LHRs are copied into the artifacts
# after the run, and the folder is removed from the work dir unless it was there
# before.
LHCI_DIR_DATA="$RUN_DIR/.lighthouseci"
HAD_DATA=0
[ -e "$LHCI_DIR_DATA" ] && HAD_DATA=1
lhci_run() { # <command> <args...>
  local sub="$1" shown=""
  shift
  [ "${#CONFIG_ARGS[@]}" -gt 0 ] && shown=" ${CONFIG_ARGS[0]}"
  log "lhci $sub$shown${*:+ $*}"
  echo "### lhci $sub$shown${*:+ $*}" >>"$LOG"
  set +e
  (cd "$RUN_DIR" && "$LHCI" "$sub" ${CONFIG_ARGS[@]+"${CONFIG_ARGS[@]}"} "$@") </dev/null >>"$LOG" 2>&1
  local rc=$?
  set -e
  return "$rc"
}
CHROME_VERSION="$("$CHROME" --version 2>/dev/null </dev/null | head -1 || true)"
log "lhci $LHCI_VERSION, ${CHROME_VERSION:-Chrome} ($CHROME)"
COLLECT_EXIT=0
lhci_run collect "${COLLECT_ARGS[@]}" || COLLECT_EXIT=$?
ASSERT_EXIT=""
UPLOAD_NOTE=""
if [ "$COLLECT_EXIT" = 0 ]; then
  if [ "$RUN_ASSERT" = 1 ]; then
    # collect clears old LHRs but not old assertion results.
    rm -f "$LHCI_DIR_DATA/assertion-results.json"
    ASSERT_EXIT=0
    lhci_run assert ${ASSERT_ARGS[@]+"${ASSERT_ARGS[@]}"} || ASSERT_EXIT=$?
    [ -f "$LHCI_DIR_DATA/assertion-results.json" ] && cp "$LHCI_DIR_DATA/assertion-results.json" "$ARTIFACT_DIR/"
  fi
  lhci_run upload --target=filesystem "--outputDir=$ARTIFACT_DIR/reports" ||
    UPLOAD_NOTE="lhci upload to the filesystem failed, see .har/artifacts/web-audit/lhci.log"
  if [ "$UPLOAD" != filesystem ]; then
    if lhci_run upload "--target=$UPLOAD"; then
      UPLOAD_NOTE="Reports also uploaded to $UPLOAD (HARNESS_LHCI_UPLOAD), see .har/artifacts/web-audit/lhci.log"
    else
      UPLOAD_NOTE="lhci upload to $UPLOAD failed, see .har/artifacts/web-audit/lhci.log"
    fi
  fi
fi
grep -E "^(Run #|Checking assertions|Assertion failed|All results processed|Dumping|Runtime error|Error:)" "$LOG" | tail -12 | sed 's/^/    /' >&2 || true

LHCI_DATA="$ARTIFACT_DIR/lighthouseci"
mkdir -p "$LHCI_DATA"
if [ -d "$LHCI_DIR_DATA" ]; then
  for f in "$LHCI_DIR_DATA"/lhr-*.json; do
    [ -f "$f" ] && cp "$f" "$LHCI_DATA/"
  done
  [ "$HAD_DATA" = 1 ] || rm -rf "$LHCI_DIR_DATA"
fi
result audit
