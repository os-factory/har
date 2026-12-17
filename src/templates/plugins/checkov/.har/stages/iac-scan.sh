#!/usr/bin/env bash
# Checkov infrastructure-as-code misconfiguration scan for an agent slot.
# Scans the agent work dir offline (Terraform, CloudFormation, Kubernetes, Helm,
# Dockerfile, GitHub Actions) and writes a JSON findings report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/iac-scan.sh <agent-id>
#
# Prerequisite: checkov on PATH (pipx/pip/brew install checkov), or Docker (the
# stage runs the official bridgecrew/checkov image with no network).
# Every failed check fails the stage; accept known findings with
# "#checkov:skip=<id>:<reason>" comments or in .checkov.yaml (skip-check,
# soft-fail-on, skip-path, baseline). No Prisma Cloud / Bridgecrew API key is
# used and update checks are off.
# See: ./.har/stages/CHECKOV.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: iac-scan.sh <agent-id>}}"
CHECKOV_IMAGE="bridgecrew/checkov:3.4.15"
CHECKOV_BIN="${HARNESS_CHECKOV_BIN:-checkov}"

log() { echo "==> [iac-scan agent-$AGENT_ID] $*" >&2; }

# ── Preflight ─────────────────────────────────────────────────────────────────
if command -v "$CHECKOV_BIN" >/dev/null 2>&1; then
  RUNNER=native
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
else
  echo "Error: $CHECKOV_BIN not found on PATH and Docker is not running." >&2
  echo "  Start Docker (the stage then runs ${CHECKOV_IMAGE})" >&2
  echo "  Or install it: pipx install checkov, pip install checkov or brew install checkov" >&2
  echo "  (see https://www.checkov.io/2.Basics/Installing%20Checkov.html)" >&2
  echo "  Then re-run: ./.har/stages/iac-scan.sh ${AGENT_ID}" >&2
  exit 1
fi

# ── Artifact directory (main repo root, not the worktree) ─────────────────────
ARTIFACT_DIR="$REPO_ROOT/.har/artifacts/iac-scan"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/checkov.log"
CHECKOV_HOME="$ARTIFACT_DIR/home"
rm -rf "$REPORT_PATH" "$SCAN_LOG" "$CHECKOV_HOME"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# A native checkov gets a HOME of its own, so ~/.checkov.yaml and a saved
# Bridgecrew key in ~/.bridgecrew never change the result. A pip --user install
# still needs its packages from the real HOME, so keep its user base.
USER_BASE=""
if [ "$RUNNER" = native ]; then
  mkdir -p "$CHECKOV_HOME"
  PY="$(sed -n '1s/^#![[:space:]]*//p' "$(command -v "$CHECKOV_BIN")" 2>/dev/null || true)"
  case "$PY" in
    *python*)
      # shellcheck disable=SC2086 # the shebang may be "/usr/bin/env python3"
      USER_BASE="$($PY -c 'import site; print(site.getuserbase())' </dev/null 2>/dev/null || true)"
      ;;
  esac
fi

# ── Scan and report ───────────────────────────────────────────────────────────
# checkov exit codes: 0 (no failed checks, or all soft-failed), 1 (failed
# checks), 2 (crash or bad arguments, such as a broken .checkov.yaml).
log "checkov ($RUNNER, offline) on $WORK_DIR"

REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" \
RUNNER="$RUNNER" CHECKOV_BIN="$CHECKOV_BIN" CHECKOV_IMAGE="$CHECKOV_IMAGE" \
CHECKOV_HOME="$CHECKOV_HOME" USER_BASE="$USER_BASE" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const env = process.env;
const start = Date.now();
const DEFAULT_FRAMEWORKS = ['terraform', 'cloudformation', 'kubernetes', 'helm', 'dockerfile', 'github_actions'];

// A top-level `framework:` in the repo's .checkov.yaml picks the frameworks.
const config = ['.checkov.yaml', '.checkov.yml'].map((f) => path.join(env.WORK_DIR, f)).find((f) => fs.existsSync(f));
const configFrameworks = config && /^framework\s*:/m.test(fs.readFileSync(config, 'utf8'));
const args = ['-d', '.', '-o', 'json', '--skip-download', '--download-external-modules', 'false',
  ...(configFrameworks ? [] : ['--framework', ...DEFAULT_FRAMEWORKS])];

// Offline: no platform mapping or update check, no remote Helm or kustomize
// dependencies, no GitHub/GitLab/Bitbucket API calls, no API key.
const offline = {
  BC_SKIP_MAPPING: 'TRUE',
  CKV_SKIP_PACKAGE_UPDATE_CHECK: 'true',
  CKV_GITHUB_CONFIG_FETCH_DATA: 'false',
  CKV_GITLAB_CONFIG_FETCH_DATA: 'false',
  CKV_BITBUCKET_CONFIG_FETCH_DATA: 'false',
  CHECKOV_HELM_ALLOWED_REMOTE_REPOS: 'none',
  CHECKOV_KUSTOMIZE_ALLOWED_REMOTE_PREFIXES: 'none',
  ANSI_COLORS_DISABLED: '1',
};
let cmd;
let cmdArgs;
const childEnv = { ...process.env, ...offline };
for (const k of ['BC_API_KEY', 'PRISMA_API_URL', 'BC_API_URL']) delete childEnv[k];
if (env.RUNNER === 'native') {
  Object.assign(childEnv, { HOME: env.CHECKOV_HOME, XDG_CACHE_HOME: path.join(env.CHECKOV_HOME, '.cache') });
  if (env.USER_BASE && !process.env.PYTHONUSERBASE) childEnv.PYTHONUSERBASE = env.USER_BASE;
  [cmd, cmdArgs] = [env.CHECKOV_BIN, args];
} else {
  const envArgs = Object.entries(offline).flatMap(([k, v]) => ['-e', k + '=' + v]);
  [cmd, cmdArgs] = ['docker', ['run', '--rm', '--network', 'none', '-v', env.WORK_DIR + ':/mnt:ro', '-w', '/mnt',
    ...envArgs, '--entrypoint', 'checkov', env.CHECKOV_IMAGE, ...args]];
}
const r = spawnSync(cmd, cmdArgs, {
  cwd: env.WORK_DIR, env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024,
});
const code = r.status === null ? 127 : r.status;
fs.writeFileSync(env.SCAN_LOG, (r.stderr || '') + (r.error ? String(r.error) + '\n' : ''));

let raw = null;
let error;
let note;
if (code === 0 || code === 1) {
  try { raw = JSON.parse(r.stdout); } catch { /* not JSON: tool error */ }
  if (raw === null || typeof raw !== 'object') { raw = null; error = 'checkov printed no JSON report (exit ' + code + '), see .har/artifacts/iac-scan/checkov.log'; }
} else {
  const lines = (r.stderr || String(r.error || '')).split('\n').filter((l) => /error/i.test(l)).slice(0, 3);
  error = 'checkov failed (exit ' + code + ')' + (lines.length ? ': ' + lines.join(' ').replace(/\s+/g, ' ').trim() : '') +
    ', see .har/artifacts/iac-scan/checkov.log';
}
if (raw) fs.writeFileSync(env.REPORT_PATH, JSON.stringify(raw, null, 2) + '\n');

// One object per framework, an array for several, a bare summary for none.
const reports = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((x) => x && x.results);
const sum = (k) => reports.reduce((n, x) => n + ((x.summary && x.summary[k]) || 0), 0);
const findings = reports.flatMap((x) => (x.results.failed_checks || []).map((c) => ({
  rule: c.check_id,
  framework: x.check_type,
  file: String(c.file_path || '').replace(/^\//, ''),
  line: Array.isArray(c.file_line_range) ? c.file_line_range[0] : undefined,
  resource: c.resource,
  message: c.check_name,
})));
const byFramework = {};
for (const x of reports) byFramework[x.check_type] = (x.results.failed_checks || []).length;
const parsingErrors = reports.flatMap((x) => x.results.parsing_errors || []).map((f) => String(f).replace(/^\/mnt\//, ''));
const status = error ? 'error' : code === 1 ? 'fail' : 'pass';
if (!error && reports.length === 0) note = 'no infrastructure files found (or every finding is in the baseline), nothing to report';
else if (status === 'pass' && findings.length) note = findings.length + ' failed check(s) accepted by soft-fail-on in .checkov.yaml';

const out = {
  status,
  stageId: 'iac-scan',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Date.now() - start,
  runner: env.RUNNER,
  offline: true,
  frameworks: configFrameworks ? 'from ' + path.basename(config) : DEFAULT_FRAMEWORKS,
  passed_count: sum('passed'),
  failed_count: findings.length,
  skipped_count: sum('skipped'),
  failed_by_framework: byFramework,
  parsing_errors: parsingErrors.length ? parsingErrors.slice(0, 20) : undefined,
  findings: findings.slice(0, 50),
  note,
  error,
  artifacts: [{ path: '.har/artifacts/iac-scan', kind: 'directory' }],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exitCode = status === 'pass' ? 0 : 1;
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "iac-scan failed, see $REPORT_PATH and $SCAN_LOG"
  tail -5 "$SCAN_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
