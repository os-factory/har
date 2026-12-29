#!/usr/bin/env bash
# axe-core accessibility scan of the agent slot's running app.
# Opens each page the repo's CI scans in a headless browser, runs axe-core on it
# with the CI's tags, rules, disabled rules and include/exclude selectors, and
# fails when axe reports a violation at or above HARNESS_AXE_IMPACT (any
# violation by default, like `axe --exit`). Outputs JSON to stdout,
# human-readable progress to stderr.
#
# Usage: ./.har/stages/a11y.sh <agent-id>
#
# Prerequisites: Node and npm, and the slot's app up (har env launch <agent-id>).
# axe-core (HARNESS_AXE_VERSION), @axe-core/playwright and playwright-core are
# installed once into ~/.cache/har/axe/<version>, and Playwright's Chromium into
# ~/.cache/har/axe/browsers. Nothing is added to the repo's package.json.
# See: ./.har/stages/AXE.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: a11y.sh <agent-id>}}"
PINNED_VERSION="4.14.1"
AXE_PLAYWRIGHT_VERSION="4.14.1"
PLAYWRIGHT_VERSION="1.66.1"
AXE_VERSION="${HARNESS_AXE_VERSION:-$PINNED_VERSION}"
AXE_VERSION="${AXE_VERSION#v}"
IMPACT="${HARNESS_AXE_IMPACT:-minor}"
BROWSER="${HARNESS_AXE_BROWSER:-chromium}"
REPORT_ONLY="${HARNESS_AXE_REPORT_ONLY:-0}"
NEEDS_REVIEW="${HARNESS_AXE_NEEDS_REVIEW:-0}"
LOAD_DELAY="${HARNESS_AXE_LOAD_DELAY:-0}"
TIMEOUT="${HARNESS_AXE_TIMEOUT:-90}"
CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/har/axe"
RUNNER="$HARNESS_DIR/stages/a11y-scan.cjs"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/a11y"
rm -rf "$ARTIFACT_DIR"
mkdir -p "$ARTIFACT_DIR"
SCAN_LOG="$ARTIFACT_DIR/a11y.log"
: >"$SCAN_LOG"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }
log() { echo "==> [a11y agent-$AGENT_ID] $*" >&2; }

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is not on PATH. The a11y stage runs axe-core with Node (18 or later)." >&2
  exit 1
fi

START_MS="$(now_ms)"
TARGET=""
MODULES=""

# Runs the scanner with the settings, which prints the stage result. With an
# error message it only reports that error. Exits with the scanner's code.
scan() {
  ERROR="${1:-}" AGENT_ID="$AGENT_ID" START_MS="$START_MS" ARTIFACT_DIR="$ARTIFACT_DIR" \
  TARGET="$TARGET" AXE_MODULES="$MODULES" MODULES_SETTING="${HARNESS_AXE_MODULES:-}" AXE_VERSION="$AXE_VERSION" \
  URLS="${HARNESS_AXE_URLS:-}" SITEMAP="${HARNESS_AXE_SITEMAP:-}" SITEMAP_EXCLUDE="${HARNESS_AXE_SITEMAP_EXCLUDE:-}" \
  TAGS="${HARNESS_AXE_TAGS:-}" RULES="${HARNESS_AXE_RULES:-}" DISABLE="${HARNESS_AXE_DISABLE:-}" \
  INCLUDE="${HARNESS_AXE_INCLUDE:-}" EXCLUDE="${HARNESS_AXE_EXCLUDE:-}" IMPACT="$IMPACT" \
  LOAD_DELAY="$LOAD_DELAY" TIMEOUT="$TIMEOUT" BROWSER="$BROWSER" REPORT_ONLY="$REPORT_ONLY" NEEDS_REVIEW="$NEEDS_REVIEW" \
    node "$RUNNER"
  exit $?
}
fail() { scan "$1"; }

# ── Settings ──────────────────────────────────────────────────────────────────
one_of() { # <setting> <value> <allowed, space separated>
  case " $3 " in *" $2 "*) ;; *) fail "$1 must be one of: $3 (got '$2')" ;; esac
}
printf '%s' "$AXE_VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || fail "HARNESS_AXE_VERSION must be an axe-core release such as $PINNED_VERSION (got '${HARNESS_AXE_VERSION:-}')"
one_of HARNESS_AXE_IMPACT "$IMPACT" "minor moderate serious critical"
one_of HARNESS_AXE_BROWSER "$BROWSER" "chromium chrome"
one_of HARNESS_AXE_REPORT_ONLY "$REPORT_ONLY" "0 1"
one_of HARNESS_AXE_NEEDS_REVIEW "$NEEDS_REVIEW" "0 1"
for setting in LOAD_DELAY TIMEOUT; do
  case "${!setting}" in ''|*[!0-9]*) fail "HARNESS_AXE_$setting must be a whole number (got '${!setting}')" ;; esac
done
[ "$TIMEOUT" -gt 0 ] || fail "HARNESS_AXE_TIMEOUT must be at least 1 second"
if [ -n "${HARNESS_AXE_TAGS:-}" ] && [ -n "${HARNESS_AXE_RULES:-}" ]; then
  fail "Set HARNESS_AXE_TAGS or HARNESS_AXE_RULES, not both: @axe-core/cli ignores --rules when --tags is given, so copy only the tags"
fi
[ -z "${HARNESS_AXE_SITEMAP_EXCLUDE:-}" ] || [ -n "${HARNESS_AXE_SITEMAP:-}" ] || fail "HARNESS_AXE_SITEMAP_EXCLUDE only filters HARNESS_AXE_SITEMAP, which is not set"

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Target: the slot's app on this machine ────────────────────────────────────
is_local() { printf '%s' "$1" | grep -Eq '^https?://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$)'; }
answers() { curl -s -o /dev/null --max-time 5 "$1"; }
if [ -n "${HARNESS_AXE_TARGET:-}" ]; then
  is_local "$HARNESS_AXE_TARGET" || fail "HARNESS_AXE_TARGET ${HARNESS_AXE_TARGET} is not on this machine. The a11y stage only scans the slot's app (http://localhost:<port>)"
  answers "$HARNESS_AXE_TARGET" || fail "HARNESS_AXE_TARGET ${HARNESS_AXE_TARGET} does not answer. Start the app with har env launch ${AGENT_ID}, or fix HARNESS_AXE_TARGET in .har/harness.env"
  TARGET="$HARNESS_AXE_TARGET"
else
  for port in "${FE_PORT:-}" "${API_PORT:-}"; do
    [ -n "$port" ] && answers "http://localhost:${port}/" && { TARGET="http://localhost:${port}"; break; }
  done
  [ -n "$TARGET" ] || fail "No app answers on the slot's ports (FE_PORT=${FE_PORT:-unset}, API_PORT=${API_PORT:-unset}). Start it with har env launch ${AGENT_ID}, or set HARNESS_AXE_TARGET in .har/harness.env"
fi

# ── axe-core, @axe-core/playwright and playwright-core ────────────────────────
if [ -n "${HARNESS_AXE_MODULES:-}" ]; then
  MODULES="$HARNESS_AXE_MODULES"
  case "$MODULES" in /*) ;; *) MODULES="$WORK_DIR/$MODULES" ;; esac
  for pkg in axe-core @axe-core/playwright playwright-core; do
    [ -f "$MODULES/$pkg/package.json" ] || fail "HARNESS_AXE_MODULES $MODULES has no $pkg. Install axe-core, @axe-core/playwright and playwright-core there, or unset HARNESS_AXE_MODULES"
  done
  found="$(node -p "require(process.argv[1]).version" "$MODULES/axe-core/package.json" 2>/dev/null || true)"
  [ "$found" = "$AXE_VERSION" ] || fail "axe-core in HARNESS_AXE_MODULES is ${found:-of unknown version}, not $AXE_VERSION (HARNESS_AXE_VERSION)"
else
  CACHE_DIR="$CACHE_ROOT/$AXE_VERSION"
  MODULES="$CACHE_DIR/node_modules"
  export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$CACHE_ROOT/browsers}"
  if [ ! -f "$CACHE_DIR/.installed-$AXE_PLAYWRIGHT_VERSION-$PLAYWRIGHT_VERSION" ]; then
    command -v npm >/dev/null 2>&1 || fail "npm is not on PATH. The a11y stage installs axe-core with npm (it comes with Node)"
    log "Installing axe-core $AXE_VERSION, @axe-core/playwright $AXE_PLAYWRIGHT_VERSION and playwright-core $PLAYWRIGHT_VERSION into $CACHE_DIR"
    mkdir -p "$CACHE_ROOT"
    tmp="$(mktemp -d "$CACHE_ROOT/.install.XXXXXX")"
    printf '{ "private": true }\n' >"$tmp/package.json"
    set +e
    (cd "$tmp" && npm install --no-audit --no-fund --loglevel=error \
      "axe-core@$AXE_VERSION" "@axe-core/playwright@$AXE_PLAYWRIGHT_VERSION" "playwright-core@$PLAYWRIGHT_VERSION") </dev/null >>"$SCAN_LOG" 2>&1
    code=$?
    set -e
    if [ "$code" != 0 ]; then
      rm -rf "$tmp"
      tail -3 "$SCAN_LOG" | sed 's/^/    /' >&2 || true
      fail "Could not install axe-core $AXE_VERSION from npm (npm exited $code). Check the network and that HARNESS_AXE_VERSION is an axe-core release. See .har/artifacts/a11y/a11y.log"
    fi
    rm -rf "$CACHE_DIR"
    mv "$tmp" "$CACHE_DIR"
    touch "$CACHE_DIR/.installed-$AXE_PLAYWRIGHT_VERSION-$PLAYWRIGHT_VERSION"
  fi
fi

# ── Scan ──────────────────────────────────────────────────────────────────────
log "axe-core $AXE_VERSION on $TARGET (${BROWSER}, fails at ${IMPACT} impact and above$([ "$REPORT_ONLY" = 1 ] && echo ', report only'))"
scan
