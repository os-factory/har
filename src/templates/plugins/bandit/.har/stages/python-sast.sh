#!/usr/bin/env bash
# Bandit Python security lint for an agent slot.
# Scans the Python files in the agent work dir (tracked and new files,
# .gitignore respected), under the folders in HARNESS_BANDIT_PATHS, and writes
# a JSON findings report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/python-sast.sh <agent-id>
#
# Prerequisite: bandit on PATH at HARNESS_BANDIT_VERSION (pipx install bandit),
# or Docker (the stage installs that Bandit once into ~/.cache/har/bandit and
# runs it in the official python image).
# Rules come from .bandit, bandit.yaml or [tool.bandit] in pyproject.toml (or
# HARNESS_BANDIT_CONFIG); the failure threshold from HARNESS_BANDIT_SEVERITY
# and HARNESS_BANDIT_CONFIDENCE in .har/harness.env (default: medium and medium).
# See: ./.har/stages/BANDIT.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: python-sast.sh <agent-id>}}"
DEFAULT_VERSION="1.9.4"
DEFAULT_PYTHON="3.14"
BANDIT_VERSION="${HARNESS_BANDIT_VERSION:-$DEFAULT_VERSION}"
PYTHON_VERSION="${HARNESS_BANDIT_PYTHON:-$DEFAULT_PYTHON}"
PYTHON_IMAGE="python:${PYTHON_VERSION}-slim"
# The default Bandit and its dependencies, pinned, installed without resolving
# anything else. Another version or Python resolves bandit==VERSION from PyPI.
PINNED_PACKAGES="bandit==$DEFAULT_VERSION PyYAML==6.0.5 stevedore==5.10.0 rich==15.0.0 markdown-it-py==4.4.0 mdurl==0.1.2 Pygments==2.21.0"
SEVERITY="${HARNESS_BANDIT_SEVERITY:-medium}"
CONFIDENCE="${HARNESS_BANDIT_CONFIDENCE:-medium}"
BANDIT_BIN="${HARNESS_BANDIT_BIN:-bandit}"
CONFIG="${HARNESS_BANDIT_CONFIG:-}"
REPORT_ONLY="${HARNESS_BANDIT_REPORT_ONLY:-0}"
MEMORY_MB="${HARNESS_BANDIT_MEMORY_MB:-2048}"
PATHS="${HARNESS_BANDIT_PATHS:-.}"
read -ra EXTRA_ARGS <<<"${HARNESS_BANDIT_ARGS:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/bandit"

log() { echo "==> [python-sast agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
for pair in "HARNESS_BANDIT_SEVERITY=$SEVERITY" "HARNESS_BANDIT_CONFIDENCE=$CONFIDENCE"; do
  case "${pair#*=}" in
    low|medium|high) ;;
    *) die "${pair%%=*} must be low, medium or high (got '${pair#*=}')." ;;
  esac
done
[[ "$BANDIT_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_BANDIT_VERSION must be a release number such as $DEFAULT_VERSION (got '$BANDIT_VERSION')."
[[ "$PYTHON_VERSION" =~ ^3\.[0-9]+$ ]] ||
  die "HARNESS_BANDIT_PYTHON must be a Python version such as $DEFAULT_PYTHON (got '$PYTHON_VERSION')."
{ [[ "$MEMORY_MB" =~ ^[0-9]+$ ]] && [ "$MEMORY_MB" -ge 256 ]; } ||
  die "HARNESS_BANDIT_MEMORY_MB must be a number of megabytes, 256 or more (got '$MEMORY_MB')."
case "$REPORT_ONLY" in
  0|1) ;;
  *) die "HARNESS_BANDIT_REPORT_ONLY must be 0 or 1 (got '$REPORT_ONLY')." ;;
esac
for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "$a" in
    -l|-ll|-lll|-i|-ii|-iii|--severity-level|--severity-level=*|--confidence-level|--confidence-level=*)
      die "HARNESS_BANDIT_ARGS cannot set $a: use HARNESS_BANDIT_SEVERITY and HARNESS_BANDIT_CONFIDENCE." ;;
    -c|--configfile|--configfile=*)
      die "HARNESS_BANDIT_ARGS cannot set $a: use HARNESS_BANDIT_CONFIG." ;;
    -r|--recursive)
      die "HARNESS_BANDIT_ARGS cannot set $a: put the folders to scan in HARNESS_BANDIT_PATHS." ;;
    -f|--format|--format=*|-o|--output|--output=*|--exit-zero|-b|--baseline|--baseline=*|-n|--number|--number=*|-a|--aggregate|--aggregate=*|--msg-template|--msg-template=*|-q|--quiet|--silent|-v|--verbose|-d|--debug|-h|--help|--version)
      die "HARNESS_BANDIT_ARGS cannot set $a: the stage sets the output, report and exit code itself." ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

if [ -n "$CONFIG" ] && [ "$CONFIG" != none ] && [ ! -f "$WORK_DIR/$CONFIG" ]; then
  die "HARNESS_BANDIT_CONFIG file '$CONFIG' not found in $WORK_DIR (use a path relative to the repo root, or none)."
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/python-sast"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/bandit.log"
rm -f "$REPORT_PATH" "$SCAN_LOG" "$ARTIFACT_DIR"/.part-*.json
GIT_FILES="$ARTIFACT_DIR/.git-files"
git -C "$WORK_DIR" ls-files -z -co --exclude-standard >"$GIT_FILES"

# ── Pick the runner ───────────────────────────────────────────────────────────
# The installed Bandit is used only at the version set (and the Python set,
# when HARNESS_BANDIT_PYTHON is); otherwise Docker.
RUNNER=""
NATIVE_PYTHON=""
if command -v "$BANDIT_BIN" >/dev/null 2>&1; then
  NATIVE_INFO="$("$BANDIT_BIN" --version 2>/dev/null </dev/null || true)"
  NATIVE_VERSION="$(printf '%s\n' "$NATIVE_INFO" | awk 'NR==1{print $2}')"
  NATIVE_PYTHON="$(printf '%s\n' "$NATIVE_INFO" | sed -n 's/.*python version = \([0-9]*\.[0-9]*\).*/\1/p' | head -1)"
  if [ "$NATIVE_VERSION" != "$BANDIT_VERSION" ]; then
    log "installed $BANDIT_BIN is ${NATIVE_VERSION:-unknown}, not $BANDIT_VERSION: using Docker"
  elif [ -n "${HARNESS_BANDIT_PYTHON:-}" ] && [ "$NATIVE_PYTHON" != "$PYTHON_VERSION" ]; then
    log "installed $BANDIT_BIN runs on Python ${NATIVE_PYTHON:-unknown}, not $PYTHON_VERSION: using Docker"
  else
    RUNNER=native
  fi
fi
if [ -z "$RUNNER" ] && command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
fi

# ── Bandit config ─────────────────────────────────────────────────────────────
# Bandit reads a YAML or TOML config only with -c, and in file mode a .bandit
# only with --ini, so the stage passes what the repo has.
CONFIG_ARGS=()
has_arg() { local a; for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do case "$a" in "$1"|"$1"=*) return 0 ;; esac; done; return 1; }
if [ "$CONFIG" = none ]; then
  :
elif [ -n "$CONFIG" ]; then
  if grep -q '^\[bandit\]' "$WORK_DIR/$CONFIG"; then CONFIG_ARGS=(--ini "$CONFIG"); else CONFIG_ARGS=(-c "$CONFIG"); fi
fi
if [ "$CONFIG" != none ] && [ "${CONFIG_ARGS[0]:-}" != --ini ] && [ -f "$WORK_DIR/.bandit" ] && ! has_arg --ini; then
  CONFIG_ARGS+=(--ini .bandit)
fi
if [ -z "$CONFIG" ]; then
  for cfg in .bandit.yml .bandit.yaml bandit.yaml bandit.yml bandit.toml pyproject.toml; do
    [ -f "$WORK_DIR/$cfg" ] || continue
    if [ "$cfg" = pyproject.toml ] && ! grep -q '^\[tool\.bandit' "$WORK_DIR/$cfg"; then continue; fi
    CONFIG_ARGS+=(-c "$cfg")
    break
  done
fi

LIB_DIR="$CACHE_DIR/$BANDIT_VERSION-$PYTHON_VERSION-slim"
DEFAULT_PACKAGES=0
[ "$BANDIT_VERSION-$PYTHON_VERSION" = "$DEFAULT_VERSION-$DEFAULT_PYTHON" ] && DEFAULT_PACKAGES=1
GIT_FILES="$GIT_FILES" REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" ARTIFACT_DIR="$ARTIFACT_DIR" WORK_DIR="$WORK_DIR" \
AGENT_ID="$AGENT_ID" RUNNER="$RUNNER" SEVERITY="$SEVERITY" CONFIDENCE="$CONFIDENCE" BANDIT_BIN="$BANDIT_BIN" \
PYTHON_IMAGE="$PYTHON_IMAGE" LIB_DIR="$LIB_DIR" BANDIT_VERSION="$BANDIT_VERSION" PYTHON_VERSION="$PYTHON_VERSION" \
NATIVE_PYTHON="$NATIVE_PYTHON" PATHS="$PATHS" REPORT_ONLY="$REPORT_ONLY" MEMORY_MB="$MEMORY_MB" \
CONFIG_ARGS="$(printf '%s\n' ${CONFIG_ARGS[@]+"${CONFIG_ARGS[@]}"})" \
EXTRA_ARGS="$(printf '%s\n' ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"})" \
PINNED_PACKAGES="$PINNED_PACKAGES" DEFAULT_PACKAGES="$DEFAULT_PACKAGES" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const env = process.env;
const RANK = { LOW: 1, MEDIUM: 2, HIGH: 3 };
const lines = (s) => (s || '').split('\n').filter(Boolean);
const configArgs = lines(env.CONFIG_ARGS);
const extraArgs = lines(env.EXTRA_ARGS);
const log = (m) => process.stderr.write(`==> [python-sast agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'python-sast', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/python-sast', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, ...extra }); process.exit(1); };

// ── Files, named the way Bandit names them in the CI run being copied ───────
// bandit -r . reports ./app/x.py, bandit -r app reports app/x.py, and a
// pre-commit hook passes app/x.py. Bandit's excludes match those strings, so
// each HARNESS_BANDIT_PATHS entry keeps its spelling: '.' gives ./app/x.py,
// 'app' gives app/x.py, '*' (like bandit -r *) gives every file as app/x.py.
const gitFiles = fs.readFileSync(env.GIT_FILES, 'utf8').split('\0').filter(Boolean);
fs.rmSync(env.GIT_FILES, { force: true });
const python = gitFiles.filter((f) => /\.pyw?$/.test(f) && !f.startsWith('.har/') && fs.existsSync(path.join(env.WORK_DIR, f)));
const targets = env.PATHS.split(/\s+/).filter(Boolean);
const files = [];
const seen = new Set();
for (const t of targets) {
  const norm = t.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (t !== '*' && !fs.existsSync(path.join(env.WORK_DIR, norm || '.'))) {
    fail(`HARNESS_BANDIT_PATHS entry '${t}' not found in the work dir`);
  }
  const prefix = t.endsWith('/') ? t : t + '/';
  for (const f of python) {
    let name = null;
    if (t === '*') name = f === '-' ? './-' : f;
    else if (norm === '' || norm === '.') name = prefix + f;
    else if (f === norm) name = t;
    else if (f.startsWith(norm + '/')) name = prefix + f.slice(norm.length + 1);
    if (name === null || seen.has(f)) continue;
    seen.add(f);
    files.push(name);
  }
}

const base = { runner: env.RUNNER || 'none', version: env.BANDIT_VERSION, severity: env.SEVERITY, confidence: env.CONFIDENCE, paths: targets };
if (files.length === 0) {
  log(`No Python files under ${targets.join(' ')} in ${env.WORK_DIR}, nothing to scan`);
  fs.writeFileSync(env.REPORT_PATH, '{"results":[],"errors":[]}\n');
  summary({ status: 'pass', ...base, files_checked: 0, findings_count: 0, failing_count: 0, findings: [] });
  process.exit(0);
}
if (!env.RUNNER) {
  process.stderr.write(`Error: bandit ${env.BANDIT_VERSION} not found on PATH and Docker is not running.
  Start Docker (the stage then runs Bandit ${env.BANDIT_VERSION} in ${env.PYTHON_IMAGE})
  Or install it: pipx install bandit==${env.BANDIT_VERSION}, uv tool install bandit@${env.BANDIT_VERSION}, or pip install bandit==${env.BANDIT_VERSION} in the project's virtualenv
  and set HARNESS_BANDIT_BIN in .har/harness.env when it is not on PATH
  Then re-run: ./.har/stages/python-sast.sh ${env.AGENT_ID}\n`);
  process.exit(1);
}

// Docker: install Bandit once into the HAR cache (pip --target, no venv, so
// the folder can be renamed into place), then mount it read-only.
const uid = process.getuid ? process.getuid() + ':' + process.getgid() : '0:0';
const mount = (src, dst, ro) => ['--mount', `type=bind,src=${src},dst=${dst}${ro ? ',readonly' : ''}`];
if (env.RUNNER === 'docker' && !fs.existsSync(path.join(env.LIB_DIR, '.complete'))) {
  fs.mkdirSync(path.dirname(env.LIB_DIR), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(path.dirname(env.LIB_DIR), '.install.'));
  const pkgs = env.DEFAULT_PACKAGES === '1'
    ? env.PINNED_PACKAGES.split(' ').concat('--no-deps')
    : [`bandit[toml]==${env.BANDIT_VERSION}`];
  log(`Installing Bandit ${env.BANDIT_VERSION} for Python ${env.PYTHON_VERSION} into ${env.LIB_DIR} (once, about 20 MB)`);
  const r = spawnSync('docker', ['run', '--rm', '--user', uid, '-e', 'HOME=/tmp', '-e', 'PIP_DISABLE_PIP_VERSION_CHECK=1',
    '--memory', '1024m', '--memory-swap', '1024m', ...mount(tmp, '/target'), env.PYTHON_IMAGE,
    'pip', 'install', '--quiet', '--no-cache-dir', '--only-binary', ':all:', '--target', '/target', ...pkgs],
  { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  if (r.status !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.writeFileSync(env.SCAN_LOG, (r.stdout || '') + (r.stderr || '') + (r.error ? String(r.error) : ''));
    fail(`could not install Bandit ${env.BANDIT_VERSION} for Python ${env.PYTHON_VERSION} (pip needs network access to pypi.org), see .har/artifacts/python-sast/bandit.log`);
  }
  fs.writeFileSync(path.join(tmp, '.complete'), '');
  // Two slots installing at once: the first rename wins, the other copy is dropped.
  try { fs.renameSync(tmp, env.LIB_DIR); } catch { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// Bandit's built-in excludes (.git, CVS, .tox, __pycache__ and others) match
// any path containing the text, and in a git worktree .git is a file, so they
// drop .github/ and files like CVSExport.py. The file list comes from git, so
// they are switched off unless the repo sets its own (-x, or exclude in the
// .bandit file in use), which replaces them as it does in Bandit.
const iniIdx = extraArgs.findIndex((a) => a === '--ini' || a.startsWith('--ini='));
const iniPath = iniIdx >= 0
  ? (extraArgs[iniIdx].includes('=') ? extraArgs[iniIdx].split('=')[1] : extraArgs[iniIdx + 1])
  : configArgs[configArgs.indexOf('--ini') + 1];
let iniExclude = false;
if (iniPath && (iniIdx >= 0 || configArgs.includes('--ini'))) {
  let section = '';
  for (const l of (fs.existsSync(path.join(env.WORK_DIR, iniPath)) ? fs.readFileSync(path.join(env.WORK_DIR, iniPath), 'utf8') : '').split('\n')) {
    const s = l.match(/^\s*\[(.+)\]\s*$/);
    if (s) { section = s[1].trim(); continue; }
    if (section === 'bandit' && /^\s*exclude\s*[:=]\s*\S/.test(l)) iniExclude = true;
  }
}
const ownExclude = extraArgs.some((a) => a === '-x' || a === '--exclude' || a.startsWith('--exclude='));
const excludeArgs = ownExclude || iniExclude ? [] : ['-x', ''];

// Bandit runs from the work dir, so config paths and report paths are
// repo-relative in both modes. Batches keep the command line short.
const BATCH = 500;
const command = (batch, out) => {
  const args = ['-q', '-f', 'json', ...configArgs, ...excludeArgs, ...extraArgs];
  if (env.RUNNER === 'native') return [env.BANDIT_BIN, [...args, '-o', out, '--', ...batch]];
  return ['docker', ['run', '--rm', '--network', 'none', '--user', uid,
    '--memory', env.MEMORY_MB + 'm', '--memory-swap', env.MEMORY_MB + 'm', '--cpus', '2',
    '-e', 'HOME=/tmp', '-e', 'PYTHONPATH=/opt/bandit', '-e', 'PYTHONDONTWRITEBYTECODE=1',
    ...mount(env.LIB_DIR, '/opt/bandit', true), ...mount(env.WORK_DIR, '/src', true), ...mount(env.ARTIFACT_DIR, '/out'),
    '-w', '/src', env.PYTHON_IMAGE, 'python', '-m', 'bandit', ...args, '-o', '/out/' + path.basename(out), '--', ...batch]];
};

log(`bandit ${env.BANDIT_VERSION} (${env.RUNNER}${env.RUNNER === 'docker' ? ', Python ' + env.PYTHON_VERSION : env.NATIVE_PYTHON ? ', Python ' + env.NATIVE_PYTHON : ''}) on ${files.length} file(s) under ${targets.join(' ')}, failing at severity ${env.SEVERITY} and confidence ${env.CONFIDENCE}${configArgs.length ? ', config: ' + configArgs.join(' ') : ''}${extraArgs.length ? ', args: ' + extraArgs.join(' ') : ''}`);

// Bandit reports names as ./ + the name it was given.
const rel = (f) => String(f).replace(/^(\.\/)+/, '');
const results = [];
const errors = [];
const metricFiles = new Set();
const totals = {};
let scanLog = '';
let failure = '';
for (let i = 0; i < files.length && !failure; i += BATCH) {
  // A new name each run: Docker Desktop on macOS can refuse to create a file
  // whose name a container created and the host deleted a few seconds before.
  const out = path.join(env.ARTIFACT_DIR, '.part-' + process.pid + '-' + i + '.json');
  const [cmd, args] = command(files.slice(i, i + BATCH), out);
  // stdin closed: nothing may wait on a terminal.
  const r = spawnSync(cmd, args, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 << 20 });
  scanLog += (r.stdout || '') + (r.stderr || '') + (r.error ? String(r.error) + '\n' : '');
  let part = null;
  try { part = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* no report: tool error */ }
  fs.rmSync(out, { force: true });
  if (r.status === 137) {
    failure = `bandit ran out of memory (HARNESS_BANDIT_MEMORY_MB=${env.MEMORY_MB}): raise it in .har/harness.env`;
    break;
  }
  // Exit codes: 0 (no findings), 1 (findings), 2 (bad config or options).
  if (r.status > 1 || r.status === null || !part || !Array.isArray(part.results)) {
    failure = 'bandit exited ' + (r.status ?? r.error ?? r.signal) + ', see .har/artifacts/python-sast/bandit.log';
    break;
  }
  for (const x of part.results) results.push({ ...x, filename: rel(x.filename) });
  for (const e of part.errors || []) errors.push({ ...e, filename: rel(e.filename) });
  for (const [name, m] of Object.entries(part.metrics || {})) {
    if (name !== '_totals') { metricFiles.add(rel(name)); continue; }
    for (const [k, v] of Object.entries(m)) totals[k] = (totals[k] || 0) + v;
  }
}
fs.writeFileSync(env.SCAN_LOG, scanLog);

const findings = results.map((r) => ({
  rule: r.test_id, name: r.test_name, severity: r.issue_severity.toLowerCase(), confidence: r.issue_confidence.toLowerCase(),
  file: r.filename, line: r.line_number, message: r.issue_text,
}));
const sev = RANK[env.SEVERITY.toUpperCase()];
const conf = RANK[env.CONFIDENCE.toUpperCase()];
const atThreshold = (r) => RANK[r.issue_severity] >= sev && RANK[r.issue_confidence] >= conf;
const failing = findings.filter((f, i) => atThreshold(results[i]));
const bySeverity = {};
for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;

// The stored report keeps the findings at or above the thresholds; the ones
// below are counted (by_severity, below_threshold) but not kept, so a repo
// with thousands of asserts in tests does not write a huge file.
const kept = results.filter(atThreshold);
fs.writeFileSync(env.REPORT_PATH, JSON.stringify({
  results: kept, errors, below_threshold: results.length - kept.length, metrics: { _totals: totals },
}, null, 2) + '\n');

// A file Bandit could not parse or scan is not checked, and Bandit still exits 0.
const errored = new Set(errors.map((e) => e.filename));
if (!failure && errored.size) {
  const named = errors.slice(0, 10).map((e) => `${e.filename} (${e.reason})`);
  failure = `Bandit could not check ${errored.size} file(s): ${named.join(', ')}${errored.size > 10 ? ', ...' : ''}. ` +
    `Set HARNESS_BANDIT_PYTHON to the project's Python version (one this Bandit version supports), or exclude the files (see .har/stages/BANDIT.md)`;
}
const reportOnly = env.REPORT_ONLY === '1';
const status = failure ? 'error' : failing.length && !reportOnly ? 'fail' : 'pass';
summary({
  status,
  ...base,
  python: env.RUNNER === 'docker' ? env.PYTHON_VERSION : env.NATIVE_PYTHON || undefined,
  total_ms: Date.now() - start,
  config: configArgs.join(' ') || undefined,
  extra_args: extraArgs.length ? extraArgs : undefined,
  report_only: reportOnly || undefined,
  files_found: files.length,
  files_checked: [...metricFiles].filter((f) => !errored.has(f)).length,
  findings_count: findings.length,
  failing_count: failing.length,
  below_threshold: findings.length - failing.length,
  by_severity: bySeverity,
  // nosec: bare # nosec lines; skipped_tests: # nosec B324 style.
  nosec: (totals.nosec || 0) + (totals.skipped_tests || 0),
  parse_errors: errors.map((e) => e.filename + ': ' + e.reason).slice(0, 10),
  findings: failing.concat(findings.filter((f) => !failing.includes(f))).slice(0, 50),
  note: reportOnly && failing.length ? `report only (HARNESS_BANDIT_REPORT_ONLY=1): ${failing.length} finding(s) at the thresholds do not fail the stage` : undefined,
  error: failure || undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "python-sast failed, see $REPORT_PATH and $SCAN_LOG"
  tail -5 "$SCAN_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
