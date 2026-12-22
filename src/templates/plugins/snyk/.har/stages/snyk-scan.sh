#!/usr/bin/env bash
# Snyk CLI scan of an agent slot.
# Runs the Snyk products the repo's CI runs (`snyk test`, `snyk code test`,
# `snyk iac test`) on the slot's work dir with the same thresholds and policy
# file, and passes or fails on Snyk's exit codes.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/snyk-scan.sh <agent-id>
#
# Needs a Snyk account: SNYK_TOKEN in the shell that runs har (never in
# .har/harness.env), or a one-time `snyk auth` on this machine. Every scan
# sends the dependency list (Open Source), the source files (Code) or the IaC
# files (IaC) to Snyk for analysis, and counts against the account's test limits.
# The CLI: snyk on PATH (or HARNESS_SNYK_BIN) at HARNESS_SNYK_VERSION, or the
# stage downloads that release once into ~/.cache/har/snyk (SHA-256 checked).
# See: ./.har/stages/SNYK.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: snyk-scan.sh <agent-id>}}"
PINNED_VERSION="1.1310.0"
SNYK_VERSION="${HARNESS_SNYK_VERSION:-$PINNED_VERSION}"
SNYK_VERSION="${SNYK_VERSION#v}"
PRODUCTS="${HARNESS_SNYK_PRODUCTS:-open-source}"
THRESHOLD="${HARNESS_SNYK_SEVERITY_THRESHOLD:-}"
CODE_THRESHOLD="${HARNESS_SNYK_CODE_SEVERITY_THRESHOLD:-$THRESHOLD}"
FAIL_ON="${HARNESS_SNYK_FAIL_ON:-}"
ORG="${HARNESS_SNYK_ORG:-}"
ALL_PROJECTS="${HARNESS_SNYK_ALL_PROJECTS:-0}"
EXCLUDE="${HARNESS_SNYK_EXCLUDE:-}"
POLICY_PATH="${HARNESS_SNYK_POLICY_PATH:-}"
REPORT_ONLY="${HARNESS_SNYK_REPORT_ONLY:-0}"
SNYK_BIN="${HARNESS_SNYK_BIN:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/snyk/$SNYK_VERSION"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/snyk-scan"
mkdir -p "$ARTIFACT_DIR"
SCAN_LOG="$ARTIFACT_DIR/snyk.log"
rm -f "$SCAN_LOG" "$ARTIFACT_DIR"/*.json

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }
log() { echo "==> [snyk-scan agent-$AGENT_ID] $*" >&2; }

# Prints the stage result and exits. Args: scan|error [error message].
# "scan" reads each product's exit code (0 no issues, 1 issues at or above the
# threshold, 2 failure, 3 nothing to scan) and its JSON result for the counts.
result() {
  MODE="$1" ERROR="${2:-}" AGENT_ID="$AGENT_ID" TOTAL_MS="${TOTAL_MS:-0}" EXITS="${EXITS:-}" \
  ARTIFACT_DIR="$ARTIFACT_DIR" SCAN_LOG="$SCAN_LOG" SNYK_VERSION="$SNYK_VERSION" PRODUCTS="$PRODUCTS" \
  THRESHOLD="$THRESHOLD" CODE_THRESHOLD="$CODE_THRESHOLD" FAIL_ON="$FAIL_ON" ORG="$ORG" \
  ALL_PROJECTS="$ALL_PROJECTS" REPORT_ONLY="$REPORT_ONLY" node -e "
const fs = require('fs');
const env = process.env;
const list = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []);
let error = env.ERROR || undefined;
let status = 'error';
let note;
const exitCodes = {};
const counts = {};
const failed = [];
const read = (p) => { try { return JSON.parse(fs.readFileSync(env.ARTIFACT_DIR + '/' + p + '.json', 'utf8')); } catch { return undefined; } };
const tally = (sev) => { const c = { critical: 0, high: 0, medium: 0, low: 0 }; for (const s of sev) if (s in c) c[s]++; c.total = sev.length; return c; };
// Open Source and IaC give one object per project, or an array of them.
const projects = (r) => (Array.isArray(r) ? r : r ? [r] : []);
const severities = {
  'open-source': (r) => projects(r).flatMap((p) => [...new Map((p.vulnerabilities || []).map((v) => [v.id + '@' + (p.displayTargetFile || ''), v.severity])).values()]),
  code: (r) => ((r && r.runs) || []).flatMap((run) => (run.results || []).map((x) => ({ error: 'high', warning: 'medium', note: 'low' })[x.level] || 'low')),
  iac: (r) => projects(r).flatMap((p) => (p.infrastructureAsCodeIssues || []).map((i) => i.severity)),
};
if (env.MODE === 'scan') {
  let logText = '';
  try { logText = fs.readFileSync(env.SCAN_LOG, 'utf8'); } catch {}
  const problems = [];
  // Snyk's own error line for a product, from its section of the log.
  const header = { 'open-source': '### snyk test', code: '### snyk code test', iac: '### snyk iac test' };
  const snykError = (product) => {
    const section = logText.split(/^(?=### snyk )/m).find((s) => s === header[product] || s.startsWith(header[product] + ' ') || s.startsWith(header[product] + '\n')) || '';
    const m = section.match(/^\s*ERROR\s+(.+?)\s*$/m);
    return m ? m[1] : '';
  };
  for (const pair of list(env.EXITS)) {
    const [product, code] = pair.split('=');
    const exit = Number(code);
    exitCodes[product] = exit;
    const r = read(product);
    if (exit === 0 || exit === 1) counts[product] = tally(severities[product](r));
    if (exit === 1) failed.push(product);
    else if (exit === 3) problems.push('Snyk ' + product + ' found nothing it can scan (exit 3)');
    else if (exit !== 0) {
      const own = snykError(product) || (r && !Array.isArray(r) && typeof r.error === 'string' ? r.error : '');
      problems.push('snyk ' + product + ' exited ' + exit + (own ? ': ' + own.slice(0, 300) : ''));
    }
  }
  if (/SNYK-0005|Authentication error|not authenticated/i.test(logText)) {
    error = 'Snyk login failed. Export SNYK_TOKEN in the shell that runs har (never in .har/harness.env), or run snyk auth once on this machine. See .har/artifacts/snyk-scan/snyk.log';
  } else if (problems.length) {
    error = problems.join('; ') + '. See .har/artifacts/snyk-scan/snyk.log';
  } else if (failed.length) {
    status = 'fail';
    if (env.REPORT_ONLY === '1') {
      status = 'pass';
      note = 'Snyk found issues in ' + failed.join(', ') + ', not failing the stage (HARNESS_SNYK_REPORT_ONLY=1)';
    }
  } else {
    status = 'pass';
  }
}
if (error) status = 'error';
// outcome tells issues found from a scan that broke; report-only keeps it.
const outcome = error ? 'error' : failed.length ? 'failed' : 'passed';
const out = {
  status: status === 'error' ? 'fail' : status,
  outcome,
  stageId: 'snyk-scan',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Number(env.TOTAL_MS) || 0,
  snyk_version: env.SNYK_VERSION,
  products: list(env.PRODUCTS),
  severity_threshold: env.THRESHOLD || undefined,
  code_severity_threshold: env.CODE_THRESHOLD || undefined,
  fail_on: env.FAIL_ON || undefined,
  org: env.ORG || undefined,
  all_projects: env.ALL_PROJECTS === '1',
  report_only: env.REPORT_ONLY === '1',
  exit_codes: exitCodes,
  failed_products: failed,
  counts,
  note,
  error,
  artifacts: [
    { path: '.har/artifacts/snyk-scan', kind: 'directory' },
    { path: '.har/artifacts/snyk-scan/snyk.log', kind: 'log' }
  ]
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exit(out.status === 'pass' ? 0 : 1);
"
  exit $?
}

# ── Settings ──────────────────────────────────────────────────────────────────
one_of() { # <setting> <value> <allowed, space separated>
  case " $3 " in *" $2 "*) ;; *) result error "$1 must be one of: $3 (got '$2')" ;; esac
}
case "$SNYK_VERSION" in
  *[!0-9.]*|.*|*.|*..*|"") result error "HARNESS_SNYK_VERSION must be a Snyk CLI release such as $PINNED_VERSION (got '${HARNESS_SNYK_VERSION:-}')" ;;
esac
[ -n "$PRODUCTS" ] || result error "HARNESS_SNYK_PRODUCTS is empty: name at least one of open-source, code, iac"
for product in $(printf '%s' "$PRODUCTS" | tr ',' ' '); do
  one_of HARNESS_SNYK_PRODUCTS "$product" "open-source code iac"
done
[ -z "$THRESHOLD" ] || one_of HARNESS_SNYK_SEVERITY_THRESHOLD "$THRESHOLD" "low medium high critical"
# Snyk Code has no critical level.
[ -z "$CODE_THRESHOLD" ] || case ",$PRODUCTS," in *,code,*)
  one_of HARNESS_SNYK_CODE_SEVERITY_THRESHOLD "$CODE_THRESHOLD" "low medium high" ;; esac
[ -z "$FAIL_ON" ] || one_of HARNESS_SNYK_FAIL_ON "$FAIL_ON" "all upgradable patchable"
for setting in ALL_PROJECTS REPORT_ONLY; do
  case "${!setting}" in 0|1) ;; *) result error "HARNESS_SNYK_$setting must be 0 or 1 (got '${!setting}')" ;; esac
done
[ -z "$EXCLUDE" ] || [ "$ALL_PROJECTS" = 1 ] || result error "HARNESS_SNYK_EXCLUDE only works with HARNESS_SNYK_ALL_PROJECTS=1 (Snyk's --exclude needs --all-projects)"

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
if [ -n "$POLICY_PATH" ]; then
  case "$POLICY_PATH" in /*) ;; *) POLICY_PATH="$WORK_DIR/$POLICY_PATH" ;; esac
  [ -e "$POLICY_PATH" ] || result error "HARNESS_SNYK_POLICY_PATH $POLICY_PATH does not exist"
fi

# ── Resolve snyk ──────────────────────────────────────────────────────────────
# HARNESS_SNYK_BIN or snyk on PATH at the pinned version, else the release from
# the user cache, else download it once and check its SHA-256.
cli_version() { "$1" --version 2>/dev/null | sed -n 's/^\([0-9][0-9.]*[0-9]\).*/\1/p' | head -1; }

SNYK=""
if [ -n "$SNYK_BIN" ]; then
  case "$SNYK_BIN" in /*) ;; *) SNYK_BIN="$WORK_DIR/$SNYK_BIN" ;; esac
  [ -x "$SNYK_BIN" ] || result error "HARNESS_SNYK_BIN $SNYK_BIN is not an executable file"
  found="$(cli_version "$SNYK_BIN")"
  [ "$found" = "$SNYK_VERSION" ] || result error "HARNESS_SNYK_BIN is Snyk CLI ${found:-of unknown version}, not $SNYK_VERSION (HARNESS_SNYK_VERSION)"
  SNYK="$SNYK_BIN"
elif command -v snyk >/dev/null 2>&1 && [ "$(cli_version snyk)" = "$SNYK_VERSION" ]; then
  SNYK="$(command -v snyk)"
else
  if command -v snyk >/dev/null 2>&1; then
    log "snyk on PATH is $(cli_version snyk || true), not $SNYK_VERSION: using the $SNYK_VERSION release instead"
  fi
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64) platform=snyk-macos-arm64 ;;
    Darwin/x86_64) platform=snyk-macos ;;
    Linux/x86_64) platform=snyk-linux; [ -f /etc/alpine-release ] && platform=snyk-alpine ;;
    Linux/aarch64|Linux/arm64) platform=snyk-linux-arm64 ;;
    *) result error "No Snyk CLI release for $(uname -s)/$(uname -m)" ;;
  esac
  SNYK="$CACHE_DIR/snyk"
  if [ ! -x "$SNYK" ]; then
    url="https://downloads.snyk.io/cli/v${SNYK_VERSION}/${platform}"
    log "Downloading Snyk CLI $SNYK_VERSION ($platform, about 190 MB) to $CACHE_DIR"
    mkdir -p "$CACHE_DIR"
    tmp="$(mktemp "$CACHE_DIR/.download.XXXXXX")"
    want="$(curl -fsSL --retry 2 "$url.sha256" 2>/dev/null)" || want=""
    want="${want%% *}"
    [ "${#want}" = 64 ] || { rm -f "$tmp"; result error "Could not read $url.sha256 (is $SNYK_VERSION a Snyk CLI release?)"; }
    curl -fsSL --retry 2 -o "$tmp" "$url" || { rm -f "$tmp"; result error "Could not download $url. Check the network and HARNESS_SNYK_VERSION"; }
    got="$(shasum -a 256 "$tmp" 2>/dev/null || sha256sum "$tmp")"
    got="${got%% *}"
    [ "$got" = "$want" ] || { rm -f "$tmp"; result error "Snyk CLI $SNYK_VERSION download failed its SHA-256 check (got $got, Snyk publishes $want)"; }
    chmod +x "$tmp" && mv "$tmp" "$SNYK"
  fi
fi

# ── Scan ──────────────────────────────────────────────────────────────────────
# The work dir is scanned as it is, installed dependencies included: Snyk Open
# Source reads them (or the lockfile) the same way it does after CI's install.
export SNYK_DISABLE_ANALYTICS=1
EXITS=""
START=$(now_ms)
for product in $(printf '%s' "$PRODUCTS" | tr ',' ' '); do
  ARGS=()
  case "$product" in
    open-source)
      ARGS=(test)
      [ -n "$THRESHOLD" ] && ARGS+=("--severity-threshold=$THRESHOLD")
      [ -n "$FAIL_ON" ] && ARGS+=("--fail-on=$FAIL_ON")
      [ "$ALL_PROJECTS" = 1 ] && ARGS+=(--all-projects)
      [ -n "$EXCLUDE" ] && ARGS+=("--exclude=$EXCLUDE")
      [ -n "$POLICY_PATH" ] && ARGS+=("--policy-path=$POLICY_PATH") ;;
    code)
      ARGS=(code test)
      [ -n "$CODE_THRESHOLD" ] && ARGS+=("--severity-threshold=$CODE_THRESHOLD") ;;
    iac)
      ARGS=(iac test)
      [ -n "$THRESHOLD" ] && ARGS+=("--severity-threshold=$THRESHOLD")
      [ -n "$POLICY_PATH" ] && ARGS+=("--policy-path=$POLICY_PATH") ;;
  esac
  [ -n "$ORG" ] && ARGS+=("--org=$ORG")
  log "Snyk CLI $SNYK_VERSION: snyk ${ARGS[*]}"
  echo "### snyk ${ARGS[*]}" >>"$SCAN_LOG"
  ARGS+=("--json-file-output=$ARTIFACT_DIR/$product.json")
  set +e
  (cd "$WORK_DIR" && "$SNYK" "${ARGS[@]}") </dev/null >>"$SCAN_LOG" 2>&1
  code=$?
  set -e
  EXITS="${EXITS:+$EXITS,}$product=$code"
  # Without a login every product fails the same way, so stop at the first.
  grep -q "SNYK-0005" "$SCAN_LOG" && break
done
TOTAL_MS=$(( $(now_ms) - START ))
grep -E "ERROR|Tested|issues|vulnerab" "$SCAN_LOG" | tail -10 | sed 's/^/    /' >&2 || true

result scan
