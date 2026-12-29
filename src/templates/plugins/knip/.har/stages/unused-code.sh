#!/usr/bin/env bash
# Knip unused code check of an agent slot.
# Runs Knip (https://knip.dev) on the JavaScript/TypeScript project in the
# agent work dir with the options the repo's CI passes, and fails when Knip
# reports unused files, exports or dependencies, unlisted or unresolved
# imports, or any other issue type CI checks.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/unused-code.sh <agent-id>
#
# Knip reads the installed packages, so the project's dependencies must be
# installed (har env launch does that). The Knip it runs: the repo's own
# (node_modules/.bin/knip, the version CI runs), else knip@HARNESS_KNIP_VERSION
# installed once into ~/.cache/har/knip without touching the repo.
# See: ./.har/stages/KNIP.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: unused-code.sh <agent-id>}}"
PINNED_VERSION="6.57.0"
VERSION_SET="${HARNESS_KNIP_VERSION:-}"
KNIP_VERSION="${VERSION_SET:-$PINNED_VERSION}"
KNIP_VERSION="${KNIP_VERSION#v}"
KNIP_DIR_SETTING="${HARNESS_KNIP_DIR:-.}"
KNIP_ARGS="${HARNESS_KNIP_ARGS:-}"
REPORT_ONLY="${HARNESS_KNIP_REPORT_ONLY:-0}"
read -ra EXTRA_ARGS <<<"$KNIP_ARGS"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/knip/$KNIP_VERSION"
case "$CACHE_DIR" in /*) ;; *) CACHE_DIR="$PWD/$CACHE_DIR" ;; esac

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/unused-code"
mkdir -p "$ARTIFACT_DIR"
REPORT="$ARTIFACT_DIR/report.json"
LOG="$ARTIFACT_DIR/knip.log"
rm -f "$REPORT" "$LOG"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }
log() { echo "==> [unused-code agent-$AGENT_ID] $*" >&2; }

# Prints the stage result and exits. Args: scan|error [error message].
# "scan" reads Knip's exit code (0 no issues or within --max-issues, 1 issues
# or hints treated as errors, 2 a config or input error) and its JSON report.
result() {
  MODE="$1" ERROR="${2:-}" AGENT_ID="$AGENT_ID" TOTAL_MS="${TOTAL_MS:-0}" EXIT_CODE="${EXIT_CODE:-}" \
  REPORT="$REPORT" LOG="$LOG" KNIP_VERSION="${FOUND_VERSION:-$VERSION_SET}" KNIP_SOURCE="${KNIP_SOURCE:-}" \
  KNIP_DIR="${KNIP_DIR:-}" DIR_SETTING="$KNIP_DIR_SETTING" KNIP_ARGS="$KNIP_ARGS" REPORT_ONLY="$REPORT_ONLY" \
  NODE_VERSION="$(node --version 2>/dev/null || true)" node -e "
const fs = require('fs');
const path = require('path');
const env = process.env;
let error = env.ERROR || undefined;
let status = 'error';
let note;
let report;
try { report = JSON.parse(fs.readFileSync(env.REPORT, 'utf8')); } catch {}
let logText = '';
try { logText = fs.readFileSync(env.LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, ''); } catch {}
const args = env.KNIP_ARGS.split(/\s+/).filter(Boolean);

// Knip 6 lists every issue under its file ({issues: [{file, files: [...], exports: [...]}]}).
// Knip 5 lists unused files apart ({files: [...]}) and keys enum and class members by parent.
const issues = [];
const counts = {};
// HAR's own .har/ files (the PM2 template) are absent from the repo CI checks out: left out.
const harFiles = new Set();
const add = (type, file, item) => {
  if (/^\.har\//.test(file || '')) { harFiles.add(file); return; }
  counts[type] = (counts[type] || 0) + 1;
  const group = Array.isArray(item) ? item : null;
  const first = group ? group[0] || {} : item || {};
  const symbol = group ? group.map((x) => x.name).join(' -> ') : [first.namespace || first.parent, first.name].filter(Boolean).join('.');
  issues.push({ type, file, symbol: symbol || undefined, line: first.line, col: first.col });
};
if (report) {
  for (const f of report.files || []) add('files', f, { name: f });
  for (const entry of report.issues || []) {
    for (const [type, value] of Object.entries(entry)) {
      if (type === 'file' || type === 'owners') continue;
      if (Array.isArray(value)) for (const item of value) add(type, entry.file, item);
      else if (value && typeof value === 'object') {
        for (const [parent, items] of Object.entries(value)) for (const item of items || []) add(type, entry.file, { parent, ...item });
      }
    }
  }
}
const total = issues.length;
const suppressed = report && Array.isArray(report.suppressed) ? report.suppressed.length : undefined;
// Knip's reason when it stops: ERROR lines, or the option it did not know.
const knipError = () => {
  const lines = logText.split('\n').map((l) => l.trim()).filter(Boolean);
  const own = lines.filter((l) => /^(ERROR:|Error:|Reason:|Unknown option|TypeError|SyntaxError|ReferenceError)/.test(l));
  return (own.length ? own : lines).slice(0, 3).join(' ').slice(0, 400);
};
// The hints the symbols reporter printed (Knip 6), for hints treated as errors.
const hints = [];
let inHints = false;
for (const line of logText.split('\n')) {
  if (/^(Configuration|Tag) hints \(\d+\)/.test(line)) { inHints = true; continue; }
  if (inHints && line.trim() && !/^\S.*\(\d+\)$/.test(line)) hints.push(line.trim().replace(/\s+/g, ' '));
  else inHints = false;
}

if (env.MODE === 'scan') {
  const exit = Number(env.EXIT_CODE);
  if (exit !== 0 && exit !== 1) {
    error = 'Knip exited ' + exit + ': ' + (knipError() || 'no message') + '. See .har/artifacts/unused-code/knip.log';
  } else if (!report) {
    error = 'Knip exited ' + exit + ' without a JSON report' + (knipError() ? ': ' + knipError() : '') + '. See .har/artifacts/unused-code/knip.log';
  } else if (exit === 1 && !total && harFiles.size && !hints.length) {
    status = 'pass';
    note = 'Knip reported only HAR files under .har/ (' + [...harFiles].join(', ') + '), which CI does not check out';
  } else if (exit === 1) {
    status = 'fail';
    if (!total) {
      note = hints.length
        ? 'Knip found no issues and failed on ' + hints.length + ' hint(s) treated as errors: ' + hints.slice(0, 5).join('; ')
        : 'Knip found no issues and exited 1, which it does for configuration or tag hints treated as errors (--treat-config-hints-as-errors, --treat-tag-hints-as-errors). Run knip without the JSON reporter to see them';
    }
    if (env.REPORT_ONLY === '1') {
      status = 'pass';
      note = (note ? note + '. ' : 'Knip found ' + total + ' issue(s). ') + 'Not failing the stage (HARNESS_KNIP_REPORT_ONLY=1)';
    }
  } else {
    status = 'pass';
    if (total) note = 'Knip found ' + total + ' issue(s) and exited 0, so they are within --max-issues or left out by a preprocessor';
  }
}
if (error) status = 'error';
// outcome tells issues found from a run that broke; report-only keeps it.
const outcome = error ? 'error' : Number(env.EXIT_CODE) === 1 && (total || !harFiles.size || hints.length) ? 'failed' : 'passed';

// The config Knip reads: -c/--config, else the first default file, else package.json#knip.
let config;
const ci = args.findIndex((a) => a === '-c' || a === '--config');
const eq = args.find((a) => a.startsWith('--config='));
if (ci >= 0 && args[ci + 1]) config = args[ci + 1];
else if (eq) config = eq.slice('--config='.length);
else if (env.KNIP_DIR) {
  const names = ['knip.json', 'knip.jsonc', '.knip.json', '.knip.jsonc', 'knip.ts', 'knip.js', 'knip.config.ts', 'knip.config.js', 'knip.mts', 'knip.cjs', 'knip.config.mts', 'knip.config.cjs'];
  config = names.find((n) => fs.existsSync(path.join(env.KNIP_DIR, n)));
  if (!config) {
    try { if (JSON.parse(fs.readFileSync(path.join(env.KNIP_DIR, 'package.json'), 'utf8')).knip) config = 'package.json#knip'; } catch {}
  }
}

const out = {
  status: status === 'error' ? 'fail' : status,
  outcome,
  stageId: 'unused-code',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Number(env.TOTAL_MS) || 0,
  knip_version: env.KNIP_VERSION || undefined,
  knip_source: env.KNIP_SOURCE || undefined,
  node_version: env.NODE_VERSION || undefined,
  dir: env.DIR_SETTING,
  args,
  config: config || (env.KNIP_DIR ? 'none' : undefined),
  report_only: env.REPORT_ONLY === '1',
  exit_code: env.EXIT_CODE === '' ? undefined : Number(env.EXIT_CODE),
  issues_count: report ? total : undefined,
  counts: report ? counts : undefined,
  suppressed,
  issues: report ? issues.slice(0, 50) : undefined,
  hints: hints.length ? hints.slice(0, 20) : undefined,
  note,
  error,
  artifacts: [
    { path: '.har/artifacts/unused-code', kind: 'directory' },
    { path: '.har/artifacts/unused-code/report.json', kind: 'report' },
    { path: '.har/artifacts/unused-code/knip.log', kind: 'log' }
  ]
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exit(out.status === 'pass' ? 0 : 1);
"
  exit $?
}

# ── Settings ──────────────────────────────────────────────────────────────────
[[ "$KNIP_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] ||
  result error "HARNESS_KNIP_VERSION must be a Knip release such as $PINNED_VERSION (got '$KNIP_VERSION')"
case "$REPORT_ONLY" in 0|1) ;; *) result error "HARNESS_KNIP_REPORT_ONLY must be 0 or 1 (got '$REPORT_ONLY')" ;; esac
case "$KNIP_DIR_SETTING" in /*|..|../*|*/..|*/../*) result error "HARNESS_KNIP_DIR must be a folder inside the repo, relative to its root (got '$KNIP_DIR_SETTING')" ;; esac
case "$KNIP_ARGS" in *\"*|*\'*) result error "HARNESS_KNIP_ARGS is passed to Knip word by word, so write it without quotes, such as --workspace packages/* (got: $KNIP_ARGS)" ;; esac
# Knip takes --name, --name=value and -x forms.
for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "${a%%=*}" in
    --no-exit-code)
      result error "HARNESS_KNIP_ARGS cannot set $a: use HARNESS_KNIP_REPORT_ONLY=1, so the stage still reads Knip's exit code" ;;
    -D|--directory)
      result error "HARNESS_KNIP_ARGS cannot set $a: use HARNESS_KNIP_DIR, so the stage runs the Knip installed in that folder" ;;
    --reporter|--reporter-options|--output-file|-h|--help|-V|--version|-d|--debug|-u|--duration|--trace|--trace-*|--memory|--memory-*|--performance|--performance-*)
      result error "HARNESS_KNIP_ARGS cannot set $a: the stage sets Knip's reporter and output itself" ;;
    -f|--fix|--fix-type|--allow-remove-files|-F|--format|-w|--watch|--suppress-all|--prune-suppressions)
      result error "HARNESS_KNIP_ARGS cannot set $a: the stage only reports, it never changes files or watches" ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
KNIP_DIR="$WORK_DIR/${KNIP_DIR_SETTING#./}"
KNIP_DIR="${KNIP_DIR%/.}"
[ -d "$KNIP_DIR" ] || result error "HARNESS_KNIP_DIR folder '$KNIP_DIR_SETTING' not found in the work dir"
[ -f "$KNIP_DIR/package.json" ] || result error "No package.json in '$KNIP_DIR_SETTING': Knip runs where the project's package.json is. Set HARNESS_KNIP_DIR to the folder CI runs knip in"

# ── Dependencies ──────────────────────────────────────────────────────────────
# Knip loads the configs of the tools it knows (Vite, Vitest, ESLint, ...) and
# tsconfig "extends" from node_modules. Without them it reports used files and
# binaries as unused or stops on a config it can't load, so refuse to run.
# Prints: "<declares dependencies 0|1> <declares knip 0|1>" for package.json files.
declared() {
  node -e '
const fs = require("fs");
let deps = 0, knip = 0;
for (const f of process.argv.slice(1)) {
  let p; try { p = JSON.parse(fs.readFileSync(f, "utf8")); } catch { continue; }
  for (const s of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (p[s] && Object.keys(p[s]).length) deps = 1;
    if (p[s] && p[s].knip) knip = 1;
  }
}
console.log(deps, knip);' "$@"
}
read -r HAS_DEPS DECLARES_KNIP <<<"$(declared "$KNIP_DIR/package.json" "$WORK_DIR/package.json")"
if [ "$HAS_DEPS" = 1 ] && [ ! -d "$KNIP_DIR/node_modules" ] && [ ! -d "$WORK_DIR/node_modules" ]; then
  result error "The project's dependencies are not installed (no node_modules in '$KNIP_DIR_SETTING' or the repo root). Knip reads the installed packages and the tool configs that import them, so its result would be wrong. Run har env launch $AGENT_ID again (it installs them), or set HARNESS_INSTALL_CMD to the install CI runs, such as npm ci or pnpm install --frozen-lockfile"
fi

# ── Resolve Knip ──────────────────────────────────────────────────────────────
# The repo's own Knip is what CI runs. Without one, knip@HARNESS_KNIP_VERSION
# is installed once into the user cache.
KNIP=""
for bin in "$KNIP_DIR/node_modules/.bin/knip" "$WORK_DIR/node_modules/.bin/knip"; do
  if [ -x "$bin" ]; then KNIP="$bin"; break; fi
done
if [ -n "$KNIP" ]; then
  KNIP_SOURCE=repo
  FOUND_VERSION="$("$KNIP" --version 2>/dev/null </dev/null | tail -1 | tr -d '[:space:]' || true)"
  [ -n "$FOUND_VERSION" ] || result error "The repo's Knip at ${KNIP#"$WORK_DIR"/} did not print its version. Reinstall the dependencies with har env launch $AGENT_ID"
  if [ -n "$VERSION_SET" ] && [ "$FOUND_VERSION" != "$KNIP_VERSION" ]; then
    result error "HARNESS_KNIP_VERSION is $KNIP_VERSION but the repo installs Knip $FOUND_VERSION, which is what its CI runs. Remove HARNESS_KNIP_VERSION to use the repo's Knip, or change the repo's knip devDependency"
  fi
elif [ "$DECLARES_KNIP" = 1 ]; then
  result error "Knip is in package.json but not installed in node_modules. Run har env launch $AGENT_ID again so it installs the dependencies, or set HARNESS_INSTALL_CMD to the install CI runs"
else
  KNIP_SOURCE=cache
  FOUND_VERSION="$KNIP_VERSION"
  KNIP="$CACHE_DIR/node_modules/.bin/knip"
  if [ ! -x "$KNIP" ]; then
    command -v npm >/dev/null 2>&1 || result error "The repo has no Knip of its own and npm was not found to install knip@$KNIP_VERSION. Install Node.js with npm, or add knip to the repo's devDependencies"
    log "Installing knip@$KNIP_VERSION once into $CACHE_DIR"
    mkdir -p "$(dirname "$CACHE_DIR")"
    tmp="$(mktemp -d "$CACHE_DIR.XXXXXX")"
    set +e
    (npm install --prefix "$tmp" --no-audit --no-fund --ignore-scripts --loglevel=error "knip@$KNIP_VERSION") </dev/null >>"$LOG" 2>&1
    code=$?
    set -e
    if [ "$code" != 0 ] || [ ! -x "$tmp/node_modules/.bin/knip" ]; then
      rm -rf "$tmp"
      result error "Could not install knip@$KNIP_VERSION with npm (exit $code): $(grep -E 'npm (ERR!?|error) ' "$LOG" | grep -vE 'npm (ERR!?|error) (code|errno|syscall) ' | head -1 | sed -E 's/^npm (ERR!|error) *//' | cut -c1-200). Check the network, the npm registry and HARNESS_KNIP_VERSION. See .har/artifacts/unused-code/knip.log"
    fi
    rm -rf "$CACHE_DIR"
    mv "$tmp" "$CACHE_DIR"
  fi
fi

# ── Run ───────────────────────────────────────────────────────────────────────
# Knip 6 writes the JSON report to a file and its usual text report (with the
# configuration hints) to the log. Knip 5 has no --output-file: JSON on stdout.
ARGS=(--no-progress)
if "$KNIP" --help 2>/dev/null </dev/null | grep -q -- '--output-file'; then
  ARGS+=(--reporter symbols --reporter json --output-file "json=$REPORT")
  JSON_ON_STDOUT=0
else
  ARGS+=(--reporter json)
  JSON_ON_STDOUT=1
fi
ARGS+=(${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"})

log "Knip $FOUND_VERSION ($KNIP_SOURCE) in ${KNIP_DIR_SETTING}: knip ${KNIP_ARGS:-(no options)}"
START=$(now_ms)
set +e
if [ "$JSON_ON_STDOUT" = 1 ]; then
  (cd "$KNIP_DIR" && "$KNIP" "${ARGS[@]}") </dev/null >"$REPORT" 2>>"$LOG"
else
  (cd "$KNIP_DIR" && "$KNIP" "${ARGS[@]}") </dev/null >>"$LOG" 2>&1
fi
EXIT_CODE=$?
set -e
TOTAL_MS=$(( $(now_ms) - START ))
# Knip 5 prints errors on stdout too: keep a report that is not JSON in the log.
if [ "$JSON_ON_STDOUT" = 1 ] && ! node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$REPORT" 2>/dev/null; then
  cat "$REPORT" >>"$LOG" 2>/dev/null || true
  rm -f "$REPORT"
fi
tail -15 "$LOG" | sed 's/^/    /' >&2 || true

result scan
