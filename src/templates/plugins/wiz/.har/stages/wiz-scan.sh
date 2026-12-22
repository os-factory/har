#!/usr/bin/env bash
# Wiz CLI scan of an agent slot.
# Runs `wizcli scan dir` on the files git sees in the slot's work dir, with the
# Wiz policies the repo's CI uses, and passes or fails on Wiz's verdict.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/wiz-scan.sh <agent-id>
#
# Needs a Wiz tenant: WIZ_CLIENT_ID and WIZ_CLIENT_SECRET (a Wiz service
# account) in the shell that runs har, never in .har/harness.env, or
# HARNESS_WIZ_DEVICE_CODE=1 to log in as yourself. Every scan logs in to Wiz
# first, even when results are not published.
# The CLI: wizcli on PATH (or HARNESS_WIZ_BIN) at HARNESS_WIZ_VERSION, or the
# stage downloads that release once into ~/.cache/har/wizcli (SHA-256 checked).
# See: ./.har/stages/WIZ.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: wiz-scan.sh <agent-id>}}"
PINNED_VERSION="1.89.0"
WIZ_VERSION="${HARNESS_WIZ_VERSION:-$PINNED_VERSION}"
WIZ_VERSION="${WIZ_VERSION#v}"
POLICIES="${HARNESS_WIZ_POLICIES:-}"
DISABLED_SCANNERS="${HARNESS_WIZ_DISABLED_SCANNERS:-}"
TYPES="${HARNESS_WIZ_TYPES:-}"
PROJECTS="${HARNESS_WIZ_PROJECTS:-}"
PUBLISH="${HARNESS_WIZ_PUBLISH:-0}"
REPORT_ONLY="${HARNESS_WIZ_REPORT_ONLY:-0}"
DEVICE_CODE="${HARNESS_WIZ_DEVICE_CODE:-0}"
TIMEOUT="${HARNESS_WIZ_TIMEOUT:-30m}"
WIZ_BIN="${HARNESS_WIZ_BIN:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/wizcli/$WIZ_VERSION"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/wiz-scan"
mkdir -p "$ARTIFACT_DIR"
SCAN_LOG="$ARTIFACT_DIR/wizcli.log"
RESULT_JSON="$ARTIFACT_DIR/result.json"
RESULT_SARIF="$ARTIFACT_DIR/result.sarif"
rm -f "$SCAN_LOG" "$RESULT_JSON" "$RESULT_SARIF"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }
log() { echo "==> [wiz-scan agent-$AGENT_ID] $*" >&2; }

# Prints the stage result and exits. Args: scan|error [error message].
# "scan" reads Wiz's JSON result: FAILED_BY_POLICY (or exit 4, a BLOCK policy)
# fails, WARN_BY_POLICY passes with the findings listed, PASSED_BY_POLICY passes.
result() {
  MODE="$1" ERROR="${2:-}" AGENT_ID="$AGENT_ID" TOTAL_MS="${TOTAL_MS:-0}" EXIT_CODE="${WIZ_EXIT:-}" \
  RESULT_JSON="$RESULT_JSON" SCAN_LOG="$SCAN_LOG" WIZ_VERSION="$WIZ_VERSION" POLICIES="$POLICIES" \
  DISABLED_SCANNERS="$DISABLED_SCANNERS" TYPES="$TYPES" PROJECTS="$PROJECTS" PUBLISH="$PUBLISH" \
  REPORT_ONLY="$REPORT_ONLY" DEVICE_CODE="$DEVICE_CODE" FILES_SCANNED="${FILES_SCANNED:-}" node -e "
const fs = require('fs');
const env = process.env;
const list = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []);
let error = env.ERROR || undefined;
let status = 'error';
let note;
let verdict;
let state;
let reportUrl;
const failedPolicies = [];
const counts = {};
if (env.MODE === 'scan') {
  let r;
  try { r = JSON.parse(fs.readFileSync(env.RESULT_JSON, 'utf8')); } catch {}
  let logText = '';
  try { logText = fs.readFileSync(env.SCAN_LOG, 'utf8'); } catch {}
  const exit = Number(env.EXIT_CODE);
  if (/Not authenticated|failed to authenticate|authentication general failure/i.test(logText)) {
    error = 'Wiz login failed (wizcli exit ' + exit + '). Check WIZ_CLIENT_ID and WIZ_CLIENT_SECRET in the shell that runs har, or HARNESS_WIZ_DEVICE_CODE. See .har/artifacts/wiz-scan/wizcli.log';
  } else if (!r) {
    const tail = logText.trim().split('\n').filter((l) => /ERROR|error/.test(l)).slice(-3).join(' | ');
    error = 'wizcli exited ' + exit + ' without a result' + (tail ? ': ' + tail.slice(0, 400) : '') + '. See .har/artifacts/wiz-scan/wizcli.log';
  } else {
    state = r.status && r.status.state;
    verdict = r.status && r.status.verdict;
    if (env.PUBLISH === '1' && r.reportUrl) reportUrl = r.reportUrl;
    const res = r.result || {};
    for (const m of res.failedPolicyMatches || []) {
      const p = m.policy || {};
      const cli = (p.policyLifecycleEnforcements || []).find((e) => e.deploymentLifecycle === 'CLI');
      failedPolicies.push({ name: p.name, type: p.type, enforcement: cli ? cli.enforcementMethod : undefined });
    }
    // totalCount is not reliable for vulnerabilities (0 next to non-zero
    // severities in real results), so severities are added up here.
    for (const [kind, a] of Object.entries(res.analytics || {})) {
      if (!a || typeof a !== 'object') continue;
      if ('criticalCount' in a) {
        const c = { critical: a.criticalCount || 0, high: a.highCount || 0, medium: a.mediumCount || 0, low: a.lowCount || 0, info: a.infoCount || 0 };
        c.total = c.critical + c.high + c.medium + c.low + c.info;
        counts[kind] = c;
      } else if ('totalCount' in a) {
        counts[kind] = { total: a.totalCount || 0 };
      }
    }
    const s = res.scanStatistics;
    if (s) counts.misconfigurations = { critical: s.criticalMatches || 0, high: s.highMatches || 0, medium: s.mediumMatches || 0, low: s.lowMatches || 0, info: s.infoMatches || 0, total: s.totalMatches || 0 };
    if (state && state !== 'SUCCESS') {
      error = 'Wiz reported the scan as ' + state + '. See .har/artifacts/wiz-scan/wizcli.log';
    } else if (verdict === 'FAILED_BY_POLICY' || exit === 4) {
      status = 'fail';
    } else if (exit !== 0) {
      error = 'wizcli exited ' + exit + ' with verdict ' + (verdict || 'none') + '. See .har/artifacts/wiz-scan/wizcli.log';
    } else if (verdict === 'PASSED_BY_POLICY' || verdict === 'WARN_BY_POLICY') {
      status = 'pass';
      if (verdict === 'WARN_BY_POLICY') note = failedPolicies.length + ' policy match(es) at AUDIT: reported, not blocking';
    } else {
      error = 'Unknown Wiz verdict ' + JSON.stringify(verdict) + '. See .har/artifacts/wiz-scan/result.json';
    }
    if (status === 'fail' && env.REPORT_ONLY === '1') {
      status = 'pass';
      note = 'Wiz verdict ' + verdict + ' does not fail the stage (HARNESS_WIZ_REPORT_ONLY=1)';
    }
  }
}
if (error) status = 'error';
// outcome tells a policy failure from a scan that broke; report-only keeps it.
const outcome = error ? 'error' : verdict === 'FAILED_BY_POLICY' || Number(env.EXIT_CODE) === 4 ? 'failed' : verdict === 'WARN_BY_POLICY' ? 'warned' : 'passed';
const out = {
  status: status === 'error' ? 'fail' : status,
  outcome,
  stageId: 'wiz-scan',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Number(env.TOTAL_MS) || 0,
  exit_code: env.EXIT_CODE === '' ? undefined : Number(env.EXIT_CODE),
  wizcli_version: env.WIZ_VERSION,
  verdict,
  policies: list(env.POLICIES),
  disabled_scanners: list(env.DISABLED_SCANNERS),
  types: list(env.TYPES),
  projects: list(env.PROJECTS),
  published: env.PUBLISH === '1',
  report_only: env.REPORT_ONLY === '1',
  login: env.DEVICE_CODE === '1' ? 'device-code' : 'service-account',
  files_scanned: env.FILES_SCANNED ? Number(env.FILES_SCANNED) : undefined,
  failed_policies: failedPolicies,
  counts,
  report_url: reportUrl,
  note,
  error,
  artifacts: [
    { path: '.har/artifacts/wiz-scan', kind: 'directory' },
    { path: '.har/artifacts/wiz-scan/result.json', kind: 'report' }
  ]
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exit(out.status === 'pass' ? 0 : 1);
"
  exit $?
}

# ── Settings ──────────────────────────────────────────────────────────────────
check_list() { # <setting> <value> <allowed, space separated>
  local item
  for item in $(printf '%s' "$2" | tr ',' ' '); do
    case " $3 " in *" $item "*) ;; *) result error "$1: $item is not one of: $3" ;; esac
  done
}
case "$WIZ_VERSION" in
  *[!0-9.]*|.*|*.|*..*|"") result error "HARNESS_WIZ_VERSION must be a Wiz CLI release such as $PINNED_VERSION (got '${HARNESS_WIZ_VERSION:-}')" ;;
esac
for setting in PUBLISH REPORT_ONLY DEVICE_CODE; do
  case "${!setting}" in 0|1) ;; *) result error "HARNESS_WIZ_$setting must be 0 or 1 (got '${!setting}')" ;; esac
done
case "$TIMEOUT" in
  *[!0-9smh]*|"") result error "HARNESS_WIZ_TIMEOUT must be a duration such as 30m or 1h (got '$TIMEOUT')" ;;
esac
check_list HARNESS_WIZ_DISABLED_SCANNERS "$DISABLED_SCANNERS" \
  "Vulnerability Secret SensitiveData Misconfiguration SoftwareSupplyChain AIModels SAST AISecurity Malware"
check_list HARNESS_WIZ_TYPES "$TYPES" \
  "all Ansible AzureResourceManager Bicep Cloudformation Crossplane Dockerfile GitHubActions GitLabCI GoogleCloudDeploymentManager Kubernetes Pulumi Terraform"

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Login ─────────────────────────────────────────────────────────────────────
# The secret stays in the environment: wizcli reads WIZ_CLIENT_ID and
# WIZ_CLIENT_SECRET itself, so it never appears on a command line.
if [ "$DEVICE_CODE" != 1 ] && { [ -z "${WIZ_CLIENT_ID:-}" ] || [ -z "${WIZ_CLIENT_SECRET:-}" ]; }; then
  result error "WIZ_CLIENT_ID and WIZ_CLIENT_SECRET are not set. Export a Wiz service account's ID and secret in the shell that runs har (never in .har/harness.env), or set HARNESS_WIZ_DEVICE_CODE=1 to log in as yourself"
fi

# ── Resolve wizcli ────────────────────────────────────────────────────────────
# HARNESS_WIZ_BIN or wizcli on PATH at the pinned version, else the release
# from the user cache, else download it once and check its SHA-256.
cli_version() { "$1" version 2>&1 | sed -n 's/.*Wiz CLI v\([0-9][0-9.]*\).*/\1/p' | head -1; }

WIZCLI=""
if [ -n "$WIZ_BIN" ]; then
  case "$WIZ_BIN" in /*) ;; *) WIZ_BIN="$WORK_DIR/$WIZ_BIN" ;; esac
  [ -x "$WIZ_BIN" ] || result error "HARNESS_WIZ_BIN $WIZ_BIN is not an executable file"
  found="$(cli_version "$WIZ_BIN")"
  [ "$found" = "$WIZ_VERSION" ] || result error "HARNESS_WIZ_BIN is Wiz CLI ${found:-of unknown version}, not $WIZ_VERSION (HARNESS_WIZ_VERSION)"
  WIZCLI="$WIZ_BIN"
elif command -v wizcli >/dev/null 2>&1 && [ "$(cli_version wizcli)" = "$WIZ_VERSION" ]; then
  WIZCLI="$(command -v wizcli)"
else
  if command -v wizcli >/dev/null 2>&1; then
    log "wizcli on PATH is $(cli_version wizcli || true), not $WIZ_VERSION: using the $WIZ_VERSION release instead"
  fi
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64) platform=darwin-arm64 ;;
    Darwin/x86_64) platform=darwin-amd64 ;;
    Linux/x86_64) platform=linux-amd64 ;;
    Linux/aarch64|Linux/arm64) platform=linux-arm64 ;;
    *) result error "No Wiz CLI release for $(uname -s)/$(uname -m)" ;;
  esac
  WIZCLI="$CACHE_DIR/wizcli"
  if [ ! -x "$WIZCLI" ]; then
    url="https://downloads.wiz.io/v1/wizcli/${WIZ_VERSION}/wizcli-${platform}"
    log "Downloading Wiz CLI $WIZ_VERSION ($platform, about 280 MB) to $CACHE_DIR"
    mkdir -p "$CACHE_DIR"
    tmp="$(mktemp "$CACHE_DIR/.download.XXXXXX")"
    want="$(curl -fsSL --retry 2 "$url-sha256" 2>/dev/null | tr -d '[:space:]')" || want=""
    [ "${#want}" = 64 ] || { rm -f "$tmp"; result error "Could not read $url-sha256 (is $WIZ_VERSION a Wiz CLI release?)"; }
    curl -fsSL --retry 2 -o "$tmp" "$url" || { rm -f "$tmp"; result error "Could not download $url. Check the network and HARNESS_WIZ_VERSION"; }
    got="$(shasum -a 256 "$tmp" 2>/dev/null || sha256sum "$tmp")"
    got="${got%% *}"
    [ "$got" = "$want" ] || { rm -f "$tmp"; result error "Wiz CLI $WIZ_VERSION download failed its SHA-256 check (got $got, Wiz publishes $want)"; }
    chmod +x "$tmp" && mv "$tmp" "$WIZCLI"
  fi
fi

# ── Copy what CI would check out ──────────────────────────────────────────────
# CI scans a fresh checkout. The slot also holds installed dependencies, build
# output and HAR's artifacts, so the scan gets a copy of the files git sees
# (tracked and new, .gitignore respected), HAR's own .har/ folder left out.
SCAN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/har-wiz-scan.XXXXXX")"
FILE_LIST="$(mktemp "${TMPDIR:-/tmp}/har-wiz-files.XXXXXX")"
trap 'rm -rf "$SCAN_DIR" "$FILE_LIST"' EXIT
# Deleted files git still tracks are left out; tar copies the rest in one pass.
git -C "$WORK_DIR" ls-files -z -co --exclude-standard | WORK_DIR="$WORK_DIR" node -e '
const fs = require("fs"), path = require("path");
const files = fs.readFileSync(0, "utf8").split("\0").filter((f) => f && !f.startsWith(".har/")
  && (() => { try { fs.lstatSync(path.join(process.env.WORK_DIR, f)); return true; } catch { return false; } })());
process.stdout.write(files.map((f) => f + "\0").join(""));
' >"$FILE_LIST"
FILES_SCANNED="$(tr -cd '\0' <"$FILE_LIST" | wc -c | tr -d ' ')"
tar -C "$WORK_DIR" --null -T "$FILE_LIST" -cf - | tar -C "$SCAN_DIR" -xf - \
  || result error "Could not copy the work dir's files to $SCAN_DIR for the scan"

# ── Scan ──────────────────────────────────────────────────────────────────────
NAME="$(basename "$REPO_ROOT")@$(git -C "$WORK_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo slot-$AGENT_ID)"
ARGS=(scan dir . --no-telemetry --no-color --no-style --stdout=human
  --json-output-file "$RESULT_JSON" --sarif-output-file "$RESULT_SARIF"
  --timeout "$TIMEOUT" --name "$NAME" --tags source=har)
[ "$PUBLISH" = 1 ] || ARGS+=(--no-publish)
[ -n "$POLICIES" ] && ARGS+=(--policies "$POLICIES")
[ -n "$DISABLED_SCANNERS" ] && ARGS+=(--disabled-scanners "$DISABLED_SCANNERS")
[ -n "$TYPES" ] && ARGS+=(--types "$TYPES")
[ -n "$PROJECTS" ] && ARGS+=(--projects "$PROJECTS")
[ "$DEVICE_CODE" = 1 ] && ARGS+=(--use-device-code --no-browser)

log "Wiz CLI $WIZ_VERSION: scanning $FILES_SCANNED files (policies: ${POLICIES:-the service account defaults}, publish: $PUBLISH)"
START=$(now_ms)
set +e
if [ "$DEVICE_CODE" = 1 ]; then
  # The login link has to reach the person while wizcli waits for it.
  (cd "$SCAN_DIR" && "$WIZCLI" "${ARGS[@]}") </dev/null 2>&1 | tee "$SCAN_LOG" >&2
  WIZ_EXIT=${PIPESTATUS[0]}
else
  (cd "$SCAN_DIR" && "$WIZCLI" "${ARGS[@]}") </dev/null >"$SCAN_LOG" 2>&1
  WIZ_EXIT=$?
fi
set -e
TOTAL_MS=$(( $(now_ms) - START ))
grep -E "ERROR|Verdict|verdict|Policy|policy" "$SCAN_LOG" | tail -10 | sed 's/^/    /' >&2 || true

result scan
