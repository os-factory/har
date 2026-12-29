#!/usr/bin/env bash
# gosec Go security scan of an agent slot.
# Runs gosec on the Go packages in the agent work dir with the rules,
# thresholds, excludes and config the repo's CI uses, and fails when gosec
# reports an issue or can't load a package.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/go-sast.sh <agent-id>
#
# Needs the Go toolchain (gosec type-checks the packages with it) and the
# module's dependencies, which HAR downloads at launch. The scanner: gosec on
# PATH (or HARNESS_GOSEC_BIN) at HARNESS_GOSEC_VERSION, or the stage downloads
# that release once into ~/.cache/har/gosec (SHA-256 checked).
# See: ./.har/stages/GOSEC.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: go-sast.sh <agent-id>}}"
PINNED_VERSION="2.30.0"
GOSEC_VERSION="${HARNESS_GOSEC_VERSION:-$PINNED_VERSION}"
GOSEC_VERSION="${GOSEC_VERSION#v}"
PACKAGES="${HARNESS_GOSEC_PACKAGES:-./...}"
SEVERITY="${HARNESS_GOSEC_SEVERITY:-low}"
CONFIDENCE="${HARNESS_GOSEC_CONFIDENCE:-low}"
INCLUDE="${HARNESS_GOSEC_INCLUDE:-}"
EXCLUDE="${HARNESS_GOSEC_EXCLUDE:-}"
EXCLUDE_DIR="${HARNESS_GOSEC_EXCLUDE_DIR:-}"
EXCLUDE_GENERATED="${HARNESS_GOSEC_EXCLUDE_GENERATED:-0}"
TESTS="${HARNESS_GOSEC_TESTS:-0}"
NOSEC="${HARNESS_GOSEC_NOSEC:-0}"
CONFIG="${HARNESS_GOSEC_CONFIG:-}"
TARGET_GOOS="${HARNESS_GOSEC_GOOS:-}"
REPORT_ONLY="${HARNESS_GOSEC_REPORT_ONLY:-0}"
GOSEC_BIN="${HARNESS_GOSEC_BIN:-}"
read -ra EXTRA_ARGS <<<"${HARNESS_GOSEC_ARGS:-}"
read -ra PKGS <<<"$PACKAGES"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/gosec/$GOSEC_VERSION"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/go-sast"
mkdir -p "$ARTIFACT_DIR"
REPORT="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/gosec.log"
rm -f "$REPORT" "$SCAN_LOG"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }
log() { echo "==> [go-sast agent-$AGENT_ID] $*" >&2; }

# Prints the stage result and exits. Args: scan|error [error message].
# "scan" reads gosec's exit code (0 nothing found, 1 issues or packages it
# could not load) and its JSON report.
result() {
  MODE="$1" ERROR="${2:-}" AGENT_ID="$AGENT_ID" TOTAL_MS="${TOTAL_MS:-0}" EXIT_CODE="${EXIT_CODE:-}" \
  REPORT="$REPORT" SCAN_LOG="$SCAN_LOG" WORK_DIR="${WORK_DIR:-}" GOSEC_VERSION="$GOSEC_VERSION" \
  GO_VERSION="${GO_VERSION:-}" PACKAGES="$PACKAGES" SEVERITY="$SEVERITY" CONFIDENCE="$CONFIDENCE" \
  INCLUDE="$INCLUDE" EXCLUDE="$EXCLUDE" EXCLUDE_DIR="$EXCLUDE_DIR" EXCLUDE_GENERATED="$EXCLUDE_GENERATED" \
  TESTS="$TESTS" NOSEC="$NOSEC" TARGET_GOOS="$TARGET_GOOS" CONFIG_USED="${CONFIG_USED:-}" EXTRA="${HARNESS_GOSEC_ARGS:-}" \
  REPORT_ONLY="$REPORT_ONLY" node -e "
const fs = require('fs');
const env = process.env;
let error = env.ERROR || undefined;
let status = 'error';
let note;
let report;
try { report = JSON.parse(fs.readFileSync(env.REPORT, 'utf8')); } catch {}
const rel = (f) => (env.WORK_DIR && f && f.startsWith(env.WORK_DIR + '/') ? f.slice(env.WORK_DIR.length + 1) : f);
// Suppressed issues (#nosec) only show up with options the stage refuses; skip them anyway.
const issues = ((report && report.Issues) || []).filter((i) => i.nosec !== true);
const loadErrors = Object.entries((report && report['Golang errors']) || {})
  .flatMap(([where, list]) => (list || []).map((e) => ({ where: rel(where), error: String(e.error || '').trim() })));
const bySeverity = { high: 0, medium: 0, low: 0 };
const byRule = {};
for (const i of issues) {
  const s = String(i.severity || '').toLowerCase();
  if (s in bySeverity) bySeverity[s]++;
  byRule[i.rule_id] = (byRule[i.rule_id] || 0) + 1;
}
if (env.MODE === 'scan') {
  const exit = Number(env.EXIT_CODE);
  if (!report) {
    // gosec's own reason: a bad flag or config prints it before the usage text.
    let lines = [];
    try {
      lines = fs.readFileSync(env.SCAN_LOG, 'utf8').split('\n').map((l) => l.replace(/^\[gosec\] \S+ \S+ /, '').trim()).filter(Boolean);
    } catch {}
    const reason = lines.find((l) => /^(Error:|flag |Failed|Invalid|No packages|No rules)/.test(l)) || lines.pop() || '';
    error = 'gosec exited ' + exit + ' without a report' + (reason ? ': ' + reason.slice(0, 300) : '') + '. See .har/artifacts/go-sast/gosec.log';
  } else if (loadErrors.length) {
    const first = loadErrors[0];
    error = 'gosec could not load ' + loadErrors.length + ' file(s) or package(s), so the scan is incomplete. First: ' +
      (first.where ? first.where + ': ' : '') + (first.error.split('\n').filter(Boolean).pop() || 'no message').slice(0, 300) + '.';
    // Usually a dependency that is not downloaded, or code CI generates first (go generate, swag, go:embed assets).
    error += ' Check that go mod download succeeds in the work dir and that the code CI generates before gosec is there (see .har/stages/GOSEC.md).';
  } else if (issues.length) {
    status = 'fail';
    if (env.REPORT_ONLY === '1') {
      status = 'pass';
      note = 'gosec found ' + issues.length + ' issue(s), not failing the stage (HARNESS_GOSEC_REPORT_ONLY=1)';
    }
  } else if (exit !== 0) {
    error = 'gosec exited ' + exit + ' but reported no issues. See .har/artifacts/go-sast/gosec.log';
  } else {
    status = 'pass';
  }
}
if (error) status = 'error';
// outcome tells issues found from a scan that broke; report-only keeps it.
const outcome = error ? 'error' : issues.length ? 'failed' : 'passed';
const stats = (report && report.Stats) || {};
const order = { HIGH: 0, MEDIUM: 1, LOW: 2 };
const out = {
  status: status === 'error' ? 'fail' : status,
  outcome,
  stageId: 'go-sast',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Number(env.TOTAL_MS) || 0,
  version: env.GOSEC_VERSION,
  go_version: env.GO_VERSION || undefined,
  goos: env.TARGET_GOOS || undefined,
  packages: env.PACKAGES.split(/\s+/).filter(Boolean),
  severity: env.SEVERITY,
  confidence: env.CONFIDENCE,
  include: env.INCLUDE || undefined,
  exclude: env.EXCLUDE || undefined,
  exclude_dir: env.EXCLUDE_DIR ? env.EXCLUDE_DIR.split(/\s+/).filter(Boolean) : undefined,
  exclude_generated: env.EXCLUDE_GENERATED === '1',
  tests: env.TESTS === '1',
  nosec_ignored: env.NOSEC === '1',
  config: env.CONFIG_USED || undefined,
  extra_args: env.EXTRA || undefined,
  report_only: env.REPORT_ONLY === '1',
  exit_code: env.EXIT_CODE === '' ? undefined : Number(env.EXIT_CODE),
  files: stats.files,
  lines: stats.lines,
  nosec: stats.nosec,
  issues_count: issues.length,
  by_severity: bySeverity,
  by_rule: byRule,
  load_errors: loadErrors.length ? loadErrors.slice(0, 10) : undefined,
  findings: issues
    .slice()
    .sort((a, b) => (order[a.severity] ?? 3) - (order[b.severity] ?? 3))
    .slice(0, 50)
    .map((i) => ({ rule: i.rule_id, severity: i.severity, confidence: i.confidence, file: rel(i.file), line: i.line, details: i.details })),
  note,
  error,
  artifacts: [
    { path: '.har/artifacts/go-sast', kind: 'directory' },
    { path: '.har/artifacts/go-sast/report.json', kind: 'report' },
    { path: '.har/artifacts/go-sast/gosec.log', kind: 'log' }
  ]
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exit(out.status === 'pass' ? 0 : 1);
"
  exit $?
}

# ── Settings ──────────────────────────────────────────────────────────────────
case "$GOSEC_VERSION" in
  *[!0-9.]*|.*|*.|*..*|"") result error "HARNESS_GOSEC_VERSION must be a gosec release such as $PINNED_VERSION (got '${HARNESS_GOSEC_VERSION:-}')" ;;
esac
for pair in "SEVERITY=$SEVERITY" "CONFIDENCE=$CONFIDENCE"; do
  case "${pair#*=}" in
    low|medium|high) ;;
    *) result error "HARNESS_GOSEC_${pair%%=*} must be one of: low medium high (got '${pair#*=}')" ;;
  esac
done
for setting in EXCLUDE_GENERATED TESTS NOSEC REPORT_ONLY; do
  case "${!setting}" in 0|1) ;; *) result error "HARNESS_GOSEC_$setting must be 0 or 1 (got '${!setting}')" ;; esac
done
for pair in "INCLUDE=$INCLUDE" "EXCLUDE=$EXCLUDE"; do
  [ -z "${pair#*=}" ] || [[ "${pair#*=}" =~ ^G[0-9]{3}(,G[0-9]{3})*$ ]] ||
    result error "HARNESS_GOSEC_${pair%%=*} must be gosec rule ids separated by commas, such as G104,G304 (got '${pair#*=}')"
done
[ -z "$TARGET_GOOS" ] || [[ "$TARGET_GOOS" =~ ^[a-z0-9]+$ ]] ||
  result error "HARNESS_GOSEC_GOOS must be a Go GOOS value such as linux (got '$TARGET_GOOS')"
[ "${#PKGS[@]}" -gt 0 ] || result error "HARNESS_GOSEC_PACKAGES is empty: name the packages CI scans, such as ./..."
for p in "${PKGS[@]}"; do
  case "$p" in -*) result error "HARNESS_GOSEC_PACKAGES holds packages only (got '$p'): gosec options go in the HARNESS_GOSEC_* settings or HARNESS_GOSEC_ARGS" ;; esac
done
# Go's flag package takes -name, --name, -name=value and -name value.
for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "$a" in -*) ;; *) continue ;; esac
  name="${a#-}"; name="${name#-}"; name="${name%%=*}"
  case "$name" in
    include|exclude|exclude-dir|exclude-generated|tests|severity|confidence|conf|nosec)
      setting="$(printf '%s' "$name" | tr 'a-z-' 'A-Z_')"
      [ "$name" = conf ] && setting=CONFIG
      [ "$name" = exclude-dir ] && setting=EXCLUDE_DIR
      result error "HARNESS_GOSEC_ARGS cannot set $a: use HARNESS_GOSEC_$setting" ;;
    fmt|out|stdout|verbose|no-fail|quiet|log|color|terse|sort|r|version|h|help|show-ignored|track-suppressions|ai-*)
      result error "HARNESS_GOSEC_ARGS cannot set $a: the stage sets gosec's output, report and exit code itself" ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# gosec reads a config only with -conf. A .gosec.json at the root is used
# unless HARNESS_GOSEC_CONFIG names another file or none.
CONFIG_USED=""
if [ "$CONFIG" = none ]; then
  :
elif [ -n "$CONFIG" ]; then
  [ -f "$WORK_DIR/$CONFIG" ] || result error "HARNESS_GOSEC_CONFIG file '$CONFIG' not found in the work dir (use a path relative to the repo root, or none)"
  CONFIG_USED="$CONFIG"
elif [ -f "$WORK_DIR/.gosec.json" ]; then
  CONFIG_USED=".gosec.json"
fi

# ── Go ────────────────────────────────────────────────────────────────────────
# gosec loads and type-checks the packages with the go command: the Go HAR
# found at launch (GO_BIN in the slot env), else go on PATH. A GO_BIN path is
# used as is, so a Go removed since launch fails here instead of another go.
case "${GO_BIN:-}" in
  */*) GO=""; [ -x "$GO_BIN" ] && GO="$GO_BIN" ;;
  *) GO="$(command -v "${GO_BIN:-go}" 2>/dev/null || command -v go 2>/dev/null || true)" ;;
esac
[ -n "$GO" ] || result error "gosec needs the Go toolchain and go was not found (GO_BIN, PATH). Install Go (https://go.dev/dl/, the version in go.mod or newer), then run har env launch $AGENT_ID again so HAR downloads the module's dependencies"
GO_VERSION="$("$GO" version 2>/dev/null | awk '{print $3}' | sed 's/^go//' || true)"

# ── Resolve gosec ─────────────────────────────────────────────────────────────
# HARNESS_GOSEC_BIN or gosec on PATH at the version set, else the release from
# the user cache, else download it once and check it against the published
# checksums. A gosec built with go install reports "dev": its module version
# comes from go version -m.
gosec_version() {
  local v
  v="$("$1" -version 2>&1 </dev/null | sed -n 's/^Version: *//p' | head -1 || true)"
  if [ -z "$v" ] || [ "$v" = dev ]; then
    v="$("$GO" version -m "$1" 2>/dev/null | awk '$1 == "mod" && $2 == "github.com/securego/gosec/v2" {print $3}' || true)"
  fi
  printf '%s' "${v#v}"
}

GOSEC=""
if [ -n "$GOSEC_BIN" ]; then
  case "$GOSEC_BIN" in /*) ;; *) GOSEC_BIN="$WORK_DIR/$GOSEC_BIN" ;; esac
  [ -x "$GOSEC_BIN" ] || result error "HARNESS_GOSEC_BIN $GOSEC_BIN is not an executable file"
  found="$(gosec_version "$GOSEC_BIN")"
  [ "$found" = "$GOSEC_VERSION" ] || result error "HARNESS_GOSEC_BIN is gosec ${found:-of unknown version}, not $GOSEC_VERSION (HARNESS_GOSEC_VERSION)"
  GOSEC="$GOSEC_BIN"
elif command -v gosec >/dev/null 2>&1 && [ "$(gosec_version "$(command -v gosec)")" = "$GOSEC_VERSION" ]; then
  GOSEC="$(command -v gosec)"
else
  if command -v gosec >/dev/null 2>&1; then
    log "gosec on PATH is $(gosec_version "$(command -v gosec)"), not $GOSEC_VERSION: using the $GOSEC_VERSION release instead"
  fi
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64) platform=darwin_arm64 ;;
    Darwin/x86_64) platform=darwin_amd64 ;;
    Linux/x86_64) platform=linux_amd64 ;;
    Linux/aarch64|Linux/arm64) platform=linux_arm64 ;;
    *) result error "No gosec release for $(uname -s)/$(uname -m)" ;;
  esac
  GOSEC="$CACHE_DIR/gosec"
  if [ ! -x "$GOSEC" ]; then
    base="https://github.com/securego/gosec/releases/download/v$GOSEC_VERSION"
    asset="gosec_${GOSEC_VERSION}_${platform}.tar.gz"
    log "Downloading gosec $GOSEC_VERSION ($platform, about 15 MB) to $CACHE_DIR"
    want="$(curl -fsSL --retry 2 "$base/gosec_${GOSEC_VERSION}_checksums.txt" 2>/dev/null | awk -v a="$asset" '$2 == a {print $1}')" || want=""
    [ "${#want}" = 64 ] || result error "Could not read the checksum of $asset from $base/gosec_${GOSEC_VERSION}_checksums.txt (is $GOSEC_VERSION a gosec release?)"
    mkdir -p "$CACHE_DIR"
    tmp="$(mktemp -d "$CACHE_DIR/.download.XXXXXX")"
    curl -fsSL --retry 2 -o "$tmp/$asset" "$base/$asset" || { rm -rf "$tmp"; result error "Could not download $base/$asset. Check the network and HARNESS_GOSEC_VERSION"; }
    got="$(shasum -a 256 "$tmp/$asset" 2>/dev/null || sha256sum "$tmp/$asset")"
    got="${got%% *}"
    [ "$got" = "$want" ] || { rm -rf "$tmp"; result error "gosec $GOSEC_VERSION download failed its SHA-256 check (got $got, the release publishes $want)"; }
    tar -xzf "$tmp/$asset" -C "$tmp" gosec || { rm -rf "$tmp"; result error "Could not unpack gosec from $asset"; }
    chmod +x "$tmp/gosec" && mv "$tmp/gosec" "$GOSEC"
    rm -rf "$tmp"
  fi
fi

# ── Scan ──────────────────────────────────────────────────────────────────────
ARGS=(-fmt=json "-out=$REPORT" "-severity=$SEVERITY" "-confidence=$CONFIDENCE")
[ -n "$INCLUDE" ] && ARGS+=("-include=$INCLUDE")
[ -n "$EXCLUDE" ] && ARGS+=("-exclude=$EXCLUDE")
for d in $EXCLUDE_DIR; do ARGS+=("-exclude-dir=$d"); done
[ "$EXCLUDE_GENERATED" = 1 ] && ARGS+=(-exclude-generated)
[ "$TESTS" = 1 ] && ARGS+=(-tests)
[ "$NOSEC" = 1 ] && ARGS+=(-nosec)
[ -n "$CONFIG_USED" ] && ARGS+=("-conf=$CONFIG_USED")
ARGS+=(${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} "${PKGS[@]}")

log "gosec $GOSEC_VERSION, Go ${GO_VERSION:-unknown}${TARGET_GOOS:+, GOOS=$TARGET_GOOS}: gosec ${ARGS[*]}"
START=$(now_ms)
set +e
# Build constraints pick the files for GOOS, so HARNESS_GOSEC_GOOS scans what CI's OS scans.
(
  cd "$WORK_DIR"
  export PATH="$(dirname "$GO"):$PATH"
  if [ -n "$TARGET_GOOS" ]; then export GOOS="$TARGET_GOOS"; fi
  "$GOSEC" "${ARGS[@]}"
) </dev/null >>"$SCAN_LOG" 2>&1
EXIT_CODE=$?
set -e
TOTAL_MS=$(( $(now_ms) - START ))
grep -v -E 'Checking (file|package)|Import directory' "$SCAN_LOG" | tail -5 | sed 's/^/    /' >&2 || true

result scan
