#!/usr/bin/env bash
# Bandit Python security lint for an agent slot.
# Scans every Python file in the agent work dir (tracked and new files,
# .gitignore respected) and writes a JSON findings report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/python-sast.sh <agent-id>
#
# Prerequisite: bandit on PATH (pipx install bandit), or Docker (the stage
# installs a pinned Bandit once into ~/.cache/har/bandit and runs it in the
# official python image).
# Rules come from .bandit, bandit.yaml or [tool.bandit] in pyproject.toml; the
# failure threshold from HARNESS_BANDIT_SEVERITY and HARNESS_BANDIT_CONFIDENCE
# in .har/harness.env (default: medium and medium).
# See: ./.har/stages/BANDIT.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: python-sast.sh <agent-id>}}"
BANDIT_VERSION="1.9.4"
PYTHON_IMAGE="python:3.14-slim"
# Bandit and its dependencies, pinned, installed without resolving anything else.
BANDIT_PACKAGES="bandit==$BANDIT_VERSION PyYAML==6.0.5 stevedore==5.10.0 rich==15.0.0 markdown-it-py==4.4.0 mdurl==0.1.2 Pygments==2.21.0"
SEVERITY="${HARNESS_BANDIT_SEVERITY:-medium}"
CONFIDENCE="${HARNESS_BANDIT_CONFIDENCE:-medium}"
BANDIT_BIN="${HARNESS_BANDIT_BIN:-bandit}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/bandit"

log() { echo "==> [python-sast agent-$AGENT_ID] $*" >&2; }

# ── Preflight ─────────────────────────────────────────────────────────────────
for pair in "HARNESS_BANDIT_SEVERITY=$SEVERITY" "HARNESS_BANDIT_CONFIDENCE=$CONFIDENCE"; do
  case "${pair#*=}" in
    low|medium|high) ;;
    *)
      echo "Error: ${pair%%=*} must be low, medium or high (got '${pair#*=}')." >&2
      exit 1
      ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Artifact directory (main repo root, not the worktree) ─────────────────────
ARTIFACT_DIR="$REPO_ROOT/.har/artifacts/python-sast"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/bandit.log"
rm -f "$REPORT_PATH" "$SCAN_LOG" "$ARTIFACT_DIR"/.part-*.json

# ── Find Python files ─────────────────────────────────────────────────────────
# Files git sees (tracked and new, .gitignore respected) ending in .py or .pyw.
# HAR's own .har/ folder is skipped. Paths start with ./ like a bandit -r run,
# so exclude patterns from .bandit and exclude_dirs match the same way.
LIST="$ARTIFACT_DIR/.files"
: >"$LIST"
COUNT=0
while IFS= read -r -d '' file; do
  case "$file" in .har/*) continue ;; *.py|*.pyw) ;; *) continue ;; esac
  [ -f "$WORK_DIR/$file" ] || continue
  printf './%s\0' "$file" >>"$LIST"
  COUNT=$((COUNT + 1))
done < <(git -C "$WORK_DIR" ls-files -z -co --exclude-standard)

if [ "$COUNT" -eq 0 ]; then
  rm -f "$LIST"
  log "No Python files in $WORK_DIR, nothing to scan"
  printf '{"results":[],"errors":[]}\n' >"$REPORT_PATH"
  cat <<EOF
{
  "status": "pass",
  "stageId": "python-sast",
  "kind": "test",
  "agent_id": $AGENT_ID,
  "files_checked": 0,
  "findings_count": 0,
  "failing_count": 0,
  "findings": [],
  "artifacts": [{ "path": ".har/artifacts/python-sast", "kind": "directory" }]
}
EOF
  exit 0
fi

# ── Pick the runner ───────────────────────────────────────────────────────────
if command -v "$BANDIT_BIN" >/dev/null 2>&1; then
  RUNNER=native
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
else
  rm -f "$LIST"
  echo "Error: $BANDIT_BIN not found on PATH and Docker is not running." >&2
  echo "  Start Docker (the stage then runs Bandit ${BANDIT_VERSION} in ${PYTHON_IMAGE})" >&2
  echo "  Or install it: pipx install bandit, uv tool install bandit, or pip install bandit in the project's virtualenv" >&2
  echo "  and set HARNESS_BANDIT_BIN in .har/harness.env when it is not on PATH" >&2
  echo "  Then re-run: ./.har/stages/python-sast.sh ${AGENT_ID}" >&2
  exit 1
fi

# Docker: install the pinned Bandit once into the HAR cache (pip --target, no
# venv, so the folder can be renamed into place), then mount it read-only.
LIB_DIR="$CACHE_DIR/$BANDIT_VERSION-${PYTHON_IMAGE#python:}"
if [ "$RUNNER" = docker ] && [ ! -f "$LIB_DIR/.complete" ]; then
  mkdir -p "$CACHE_DIR"
  TMP_LIB="$(mktemp -d "$CACHE_DIR/.install.XXXXXX")"
  log "Installing Bandit $BANDIT_VERSION into $LIB_DIR (once, about 20 MB)"
  # shellcheck disable=SC2086 # BANDIT_PACKAGES is a word list
  if ! docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e PIP_DISABLE_PIP_VERSION_CHECK=1 \
      -v "$TMP_LIB:/target" "$PYTHON_IMAGE" \
      pip install --quiet --no-cache-dir --no-deps --only-binary :all: --target /target $BANDIT_PACKAGES \
      </dev/null >"$SCAN_LOG" 2>&1; then
    rm -rf "$TMP_LIB" "$LIST"
    echo "Error: could not install Bandit $BANDIT_VERSION (pip needs network access to pypi.org), see $SCAN_LOG" >&2
    tail -5 "$SCAN_LOG" | sed 's/^/    /' >&2 || true
    exit 1
  fi
  touch "$TMP_LIB/.complete"
  # Two slots installing at once: the first rename wins, the other copy is dropped.
  [ -e "$LIB_DIR" ] || mv "$TMP_LIB" "$LIB_DIR"
  rm -rf "$TMP_LIB"
fi

# ── Bandit config ─────────────────────────────────────────────────────────────
# Bandit finds .bandit on its own only with -r, and a YAML or TOML config only
# with -c, so the stage passes what the repo root has.
CONFIG_ARGS=""
[ -f "$WORK_DIR/.bandit" ] && CONFIG_ARGS="--ini .bandit"
for cfg in bandit.yaml bandit.yml pyproject.toml; do
  [ -f "$WORK_DIR/$cfg" ] || continue
  if [ "$cfg" = pyproject.toml ] && ! grep -q '^\[tool\.bandit' "$WORK_DIR/$cfg"; then continue; fi
  CONFIG_ARGS="$CONFIG_ARGS -c $cfg"
  break
done

log "bandit ($RUNNER) on $COUNT file(s) in $WORK_DIR, failing at severity $SEVERITY and confidence $CONFIDENCE${CONFIG_ARGS:+, config:$CONFIG_ARGS}"

LIST="$LIST" REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" ARTIFACT_DIR="$ARTIFACT_DIR" WORK_DIR="$WORK_DIR" \
AGENT_ID="$AGENT_ID" RUNNER="$RUNNER" SEVERITY="$SEVERITY" CONFIDENCE="$CONFIDENCE" BANDIT_BIN="$BANDIT_BIN" \
PYTHON_IMAGE="$PYTHON_IMAGE" LIB_DIR="$LIB_DIR" CONFIG_ARGS="$CONFIG_ARGS" node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const env = process.env;
const RANK = { LOW: 1, MEDIUM: 2, HIGH: 3 };
const files = fs.readFileSync(env.LIST, 'utf8').split('\0').filter(Boolean);
fs.rmSync(env.LIST, { force: true });
const configArgs = env.CONFIG_ARGS.split(' ').filter(Boolean);
// Bandit runs from the work dir, so config paths and report paths are
// repo-relative in both modes. Batches keep the command line short.
const BATCH = 500;
const command = (batch, out) => {
  const args = ['-q', '-f', 'json', ...configArgs];
  if (env.RUNNER === 'native') return [env.BANDIT_BIN, [...args, '-o', out, ...batch]];
  const uid = process.getuid ? process.getuid() + ':' + process.getgid() : '0:0';
  return ['docker', ['run', '--rm', '--network', 'none', '--user', uid,
    '-e', 'HOME=/tmp', '-e', 'PYTHONPATH=/opt/bandit', '-e', 'PYTHONDONTWRITEBYTECODE=1',
    '-v', env.LIB_DIR + ':/opt/bandit:ro', '-v', env.WORK_DIR + ':/src:ro', '-v', env.ARTIFACT_DIR + ':/out',
    '-w', '/src', env.PYTHON_IMAGE, 'python', '-m', 'bandit', ...args, '-o', '/out/' + path.basename(out), ...batch]];
};

// Bandit reports ./ paths as ././ (it prefixes ./ again).
const rel = (f) => String(f).replace(/^(\.\/)+/, '');
const start = Date.now();
const report = { results: [], errors: [], metrics: { _totals: {} } };
let log = '';
let failure = '';
for (let i = 0; i < files.length && !failure; i += BATCH) {
  const out = path.join(env.ARTIFACT_DIR, '.part-' + i + '.json');
  const [cmd, args] = command(files.slice(i, i + BATCH), out);
  // stdin closed: nothing may wait on a terminal.
  const r = spawnSync(cmd, args, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 << 20 });
  log += (r.stdout || '') + (r.stderr || '') + (r.error ? String(r.error) + '\n' : '');
  let part = null;
  try { part = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* no report: tool error */ }
  fs.rmSync(out, { force: true });
  // Exit codes: 0 (no findings), 1 (findings), 2 (bad config or options).
  if (r.status > 1 || r.status === null || !part || !Array.isArray(part.results)) {
    failure = 'bandit exited ' + (r.status ?? r.error ?? r.signal) + ', see .har/artifacts/python-sast/bandit.log';
    break;
  }
  for (const r of part.results) report.results.push({ ...r, filename: rel(r.filename) });
  for (const e of part.errors || []) report.errors.push({ ...e, filename: rel(e.filename) });
  for (const [name, m] of Object.entries(part.metrics || {})) {
    if (name !== '_totals') { report.metrics[rel(name)] = m; continue; }
    for (const [k, v] of Object.entries(m)) report.metrics._totals[k] = (report.metrics._totals[k] || 0) + v;
  }
}
fs.writeFileSync(env.REPORT_PATH, JSON.stringify(report, null, 2) + '\n');
fs.writeFileSync(env.SCAN_LOG, log);

const findings = report.results.map((r) => ({
  rule: r.test_id, name: r.test_name, severity: r.issue_severity.toLowerCase(), confidence: r.issue_confidence.toLowerCase(),
  file: r.filename, line: r.line_number, message: r.issue_text,
}));
const sev = RANK[env.SEVERITY.toUpperCase()];
const conf = RANK[env.CONFIDENCE.toUpperCase()];
const failing = findings.filter((f) => RANK[f.severity.toUpperCase()] >= sev && RANK[f.confidence.toUpperCase()] >= conf);
const status = failure ? 'error' : failing.length ? 'fail' : 'pass';
const bySeverity = {};
for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
const out = {
  status,
  stageId: 'python-sast',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Date.now() - start,
  runner: env.RUNNER,
  severity: env.SEVERITY,
  confidence: env.CONFIDENCE,
  files_found: files.length,
  files_checked: Object.keys(report.metrics).filter((k) => k !== '_totals').length,
  findings_count: findings.length,
  failing_count: failing.length,
  by_severity: bySeverity,
  // nosec: bare # nosec lines; skipped_tests: # nosec B324 style.
  nosec: (report.metrics._totals.nosec || 0) + (report.metrics._totals.skipped_tests || 0),
  parse_errors: report.errors.map((e) => e.filename + ': ' + e.reason).slice(0, 10),
  findings: failing.concat(findings.filter((f) => !failing.includes(f))).slice(0, 50),
  error: failure || undefined,
  artifacts: [{ path: '.har/artifacts/python-sast', kind: 'directory' }],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exitCode = status === 'pass' ? 0 : 1;
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "python-sast failed, see $REPORT_PATH and $SCAN_LOG"
  tail -5 "$SCAN_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
