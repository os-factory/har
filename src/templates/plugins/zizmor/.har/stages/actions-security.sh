#!/usr/bin/env bash
# zizmor GitHub Actions security audit for an agent slot.
# Audits every GitHub Actions workflow and composite action in the agent work
# dir (.gitignore respected), offline by default, and writes a JSON findings
# report. Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/actions-security.sh <agent-id>
#
# Prerequisite: zizmor on PATH (brew/pipx/uv/cargo install zizmor), or Docker
# (the stage runs the official ghcr.io/zizmorcore/zizmor image).
# Accepted findings come from zizmor.yml or .github/zizmor.yml; the failure
# threshold from HARNESS_ZIZMOR_SEVERITY in .har/harness.env (default:
# informational, so every finding fails, like zizmor's own exit code).
# HARNESS_ZIZMOR_VERSION, _PATHS, _ARGS, _ONLINE and _MEMORY_MB set it up like
# the repo's CI. No GitHub token is used unless HARNESS_ZIZMOR_ONLINE=1.
# See: ./.har/stages/ZIZMOR.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: actions-security.sh <agent-id>}}"
ZIZMOR_VERSION="${HARNESS_ZIZMOR_VERSION:-1.33.1}"
ZIZMOR_IMAGE="ghcr.io/zizmorcore/zizmor:${ZIZMOR_VERSION}"
SEVERITY="${HARNESS_ZIZMOR_SEVERITY:-informational}"
ZIZMOR_BIN="${HARNESS_ZIZMOR_BIN:-zizmor}"
ONLINE="${HARNESS_ZIZMOR_ONLINE:-0}"
MEMORY_MB="${HARNESS_ZIZMOR_MEMORY_MB:-1024}"
read -ra INPUTS <<<"${HARNESS_ZIZMOR_PATHS:-.}"
read -ra EXTRA_ARGS <<<"${HARNESS_ZIZMOR_ARGS:-}"

log() { echo "==> [actions-security agent-$AGENT_ID] $*" >&2; }

# ── Preflight ─────────────────────────────────────────────────────────────────
case "$SEVERITY" in
  informational|low|medium|high|none) ;;
  *)
    echo "Error: HARNESS_ZIZMOR_SEVERITY must be informational, low, medium, high or none (got '$SEVERITY')." >&2
    exit 1
    ;;
esac
if ! [[ "$ZIZMOR_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: HARNESS_ZIZMOR_VERSION must be a release number such as 1.33.1 (got '$ZIZMOR_VERSION')." >&2
  exit 1
fi
if ! [[ "$MEMORY_MB" =~ ^[0-9]+$ ]] || [ "$MEMORY_MB" -lt 256 ]; then
  echo "Error: HARNESS_ZIZMOR_MEMORY_MB must be a number of megabytes, 256 or more (got '$MEMORY_MB')." >&2
  exit 1
fi
case "$ONLINE" in
  0|1) ;;
  *) echo "Error: HARNESS_ZIZMOR_ONLINE must be 0 or 1 (got '$ONLINE')." >&2; exit 1 ;;
esac
for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "$a" in
    --format|--format=*|-o|--offline|--gh-token|--gh-token=*|--gh-hostname|--gh-hostname=*|--fix|--fix=*|--no-exit-codes|--lsp)
      echo "Error: HARNESS_ZIZMOR_ARGS cannot set $a: the stage sets the output format, exit codes and online mode itself." >&2
      exit 1
      ;;
  esac
done

TOKEN=""
if [ "$ONLINE" = "1" ]; then
  TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-${ZIZMOR_GITHUB_TOKEN:-}}}"
  if [ -z "$TOKEN" ] && command -v gh >/dev/null 2>&1; then
    TOKEN="$(gh auth token 2>/dev/null || true)"
  fi
  if [ -z "$TOKEN" ]; then
    echo "Error: HARNESS_ZIZMOR_ONLINE=1 needs a GitHub token: set GH_TOKEN, or log in with gh auth login." >&2
    exit 1
  fi
fi

# The installed zizmor is used only at the version set; otherwise the image.
RUNNER=""
if command -v "$ZIZMOR_BIN" >/dev/null 2>&1; then
  NATIVE_VERSION="$("$ZIZMOR_BIN" --version 2>/dev/null | awk '{print $2}' || true)"
  if [ "$NATIVE_VERSION" = "$ZIZMOR_VERSION" ]; then
    RUNNER=native
  else
    log "installed $ZIZMOR_BIN is ${NATIVE_VERSION:-unknown}, not $ZIZMOR_VERSION: using $ZIZMOR_IMAGE"
  fi
fi
if [ -z "$RUNNER" ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    RUNNER=docker
  else
    echo "Error: zizmor $ZIZMOR_VERSION not found on PATH and Docker is not running." >&2
    echo "  Start Docker (the stage then runs ${ZIZMOR_IMAGE})" >&2
    echo "  Or install it: brew install zizmor, pipx install zizmor==${ZIZMOR_VERSION}, uv tool install zizmor@${ZIZMOR_VERSION}," >&2
    echo "  or cargo install --locked zizmor@${ZIZMOR_VERSION} (see https://docs.zizmor.sh/installation/)" >&2
    echo "  Or set HARNESS_ZIZMOR_VERSION in .har/harness.env to the installed version" >&2
    echo "  Then re-run: ./.har/stages/actions-security.sh ${AGENT_ID}" >&2
    exit 1
  fi
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/actions-security"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/zizmor.log"
rm -f "$REPORT_PATH" "$SCAN_LOG"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Audit and report ──────────────────────────────────────────────────────────
# zizmor exit codes: 0 (clean), 10 to 14 (findings, by highest severity),
# 3 (no workflows or actions found), anything else is a tool error, including
# a workflow or action file it cannot read (--strict-collection). Findings at
# or above HARNESS_ZIZMOR_SEVERITY fail; the rest stay in the report.
MODE=offline; [ "$ONLINE" = "1" ] && MODE=online
log "zizmor $ZIZMOR_VERSION ($RUNNER, $MODE) on $WORK_DIR, failing at $SEVERITY"

REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" \
RUNNER="$RUNNER" SEVERITY="$SEVERITY" ZIZMOR_BIN="$ZIZMOR_BIN" ZIZMOR_IMAGE="$ZIZMOR_IMAGE" \
ZIZMOR_VERSION="$ZIZMOR_VERSION" MEMORY_MB="$MEMORY_MB" HAR_ZIZMOR_TOKEN="$TOKEN" \
INPUTS="$(printf '%s\n' "${INPUTS[@]}")" \
EXTRA_ARGS="$(printf '%s\n' ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"})" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const { spawnSync } = require('child_process');
const env = process.env;
const RANK = { unknown: 0, informational: 0, low: 1, medium: 2, high: 3, none: 99 };
const start = Date.now();
const token = env.HAR_ZIZMOR_TOKEN;
const inputs = env.INPUTS.split('\n').filter(Boolean);
const extra = env.EXTRA_ARGS.split('\n').filter(Boolean);
const memoryMb = Number(env.MEMORY_MB);

const args = [...extra, '--strict-collection', '--format', 'json', '--no-progress', '--color', 'never'];
if (!token) args.push('--offline');
args.push('--', ...inputs);

// No ZIZMOR_* or GitHub variable from the caller reaches zizmor: only the
// token, and only when online mode is on. Docker gets no env and no network
// offline.
const childEnv = {};
for (const [k, v] of Object.entries(process.env)) {
  if (!/^(ZIZMOR_|GH_|GITHUB_TOKEN$|HAR_ZIZMOR_TOKEN$)/.test(k)) childEnv[k] = v;
}
if (token) childEnv.GH_TOKEN = token;
let cmd;
let cmdArgs;
if (env.RUNNER === 'native') {
  [cmd, cmdArgs] = [env.ZIZMOR_BIN, args];
} else {
  const net = token ? ['-e', 'GH_TOKEN'] : ['--network', 'none'];
  [cmd, cmdArgs] = ['docker', ['run', '--rm', '--memory', memoryMb + 'm', '--memory-swap', memoryMb + 'm', '--cpus', '1',
    ...net, '-v', env.WORK_DIR + ':/mnt:ro', '-w', '/mnt', env.ZIZMOR_IMAGE, ...args]];
}
const r = spawnSync(cmd, cmdArgs, { cwd: env.WORK_DIR, env: childEnv, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const code = r.status === null ? 127 : r.status;
fs.writeFileSync(env.SCAN_LOG, (r.stderr || '') + (r.error ? String(r.error) + '\n' : ''));

let raw = null;
let error;
let note;
if (code === 3) {
  raw = [];
  note = 'no GitHub Actions workflows or actions found, nothing to audit';
} else if (code === 0 || (code >= 10 && code <= 14)) {
  try { raw = JSON.parse(r.stdout); } catch { /* not JSON: tool error */ }
  if (!Array.isArray(raw)) { raw = null; error = 'zizmor printed no JSON report (exit ' + code + '), see .har/artifacts/actions-security/zizmor.log'; }
} else if (code === 137 && env.RUNNER === 'docker') {
  error = 'zizmor needed more than ' + memoryMb + ' MB of memory and was stopped. Raise HARNESS_ZIZMOR_MEMORY_MB, see .har/stages/ZIZMOR.md';
} else {
  const lines = (r.stderr || String(r.error || '')).split('\n').filter((l) => /^(error|fatal|failed to |\s+\d+:)/.test(l));
  error = 'zizmor failed (exit ' + code + ')' + (lines.length ? ': ' + lines.join(' ').replace(/\s+/g, ' ').trim() : '') +
    ', see .har/artifacts/actions-security/zizmor.log';
}
if (raw) fs.writeFileSync(env.REPORT_PATH, JSON.stringify(raw, null, 2) + '\n');

const findings = (raw || []).filter((f) => !f.ignored).map((f) => {
  const loc = (f.locations || []).find((l) => l.symbolic && l.symbolic.kind === 'Primary') || (f.locations || [])[0] || {};
  const key = (loc.symbolic && loc.symbolic.key) || {};
  const file = (key.Local && key.Local.verbatim_path) || '';
  const start = loc.concrete && loc.concrete.location && loc.concrete.location.start_point;
  return {
    rule: f.ident,
    severity: String(f.determinations.severity).toLowerCase(),
    confidence: String(f.determinations.confidence).toLowerCase(),
    file: file.replace(/^(\/mnt\/|\.\/)/, ''),
    line: start ? start.row + 1 : undefined,
    message: f.desc + (loc.symbolic && loc.symbolic.annotation ? ': ' + loc.symbolic.annotation : ''),
  };
});
const failing = findings.filter((f) => (RANK[f.severity] ?? 0) >= RANK[env.SEVERITY]);
const status = error ? 'error' : failing.length ? 'fail' : 'pass';
const bySeverity = {};
for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
const out = {
  status,
  stageId: 'actions-security',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Date.now() - start,
  runner: env.RUNNER,
  version: env.ZIZMOR_VERSION,
  offline: !token,
  inputs,
  extra_args: extra.length ? extra : undefined,
  severity: env.SEVERITY,
  findings_count: findings.length,
  failing_count: failing.length,
  by_severity: bySeverity,
  findings: failing.concat(findings.filter((f) => !failing.includes(f))).slice(0, 50),
  note: note || (env.SEVERITY === 'none' && findings.length ? 'HARNESS_ZIZMOR_SEVERITY=none: findings are reported, none fail the stage' : undefined),
  error,
  artifacts: [{ path: '.har/artifacts/actions-security', kind: 'directory' }],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exitCode = status === 'pass' ? 0 : 1;
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "actions-security failed, see $REPORT_PATH and $SCAN_LOG"
  tail -5 "$SCAN_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
