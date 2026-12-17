#!/usr/bin/env bash
# Nuclei template scan of the agent slot's running app.
# Runs the templates chosen in .nuclei/config.yaml (from a pinned
# nuclei-templates release, plus the repo's own) against the slot's app on this
# machine (localhost), never a shared environment. Findings at or above
# NUCLEI_FAIL_ON (default: medium) fail the stage; the rest are reported.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/nuclei-scan.sh <agent-id>
#
# Prerequisites: nuclei on PATH, or Docker running (the stage then runs the
# official projectdiscovery/nuclei image), and the slot's app up
# (har env launch <agent-id>).
# See: ./.har/stages/NUCLEI.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: nuclei-scan.sh <agent-id>}}"
NUCLEI_IMAGE="${NUCLEI_IMAGE:-projectdiscovery/nuclei:v3.11.1}"
NUCLEI_TEMPLATES_VERSION="${NUCLEI_TEMPLATES_VERSION:-v10.5.4}"
NUCLEI_FAIL_ON="${NUCLEI_FAIL_ON:-medium}"
TEMPLATES_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/har/nuclei-templates"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }

log() { echo "==> [nuclei-scan agent-$AGENT_ID] $*" >&2; }

# Prints the stage result and exits. Args: scan|error [error message] [target].
# "scan" reads nuclei's report.jsonl: a finding fails the stage when its
# severity is at or above NUCLEI_FAIL_ON, the rest are reported as WARN.
result() {
  MODE="$1" ERROR="${2:-}" TARGET="${3:-}" AGENT_ID="$AGENT_ID" TOTAL_MS="${TOTAL_MS:-0}" \
  ARTIFACT_DIR="${ARTIFACT_DIR:-}" NUCLEI_FAIL_ON="$NUCLEI_FAIL_ON" NUCLEI_VERSION="${NUCLEI_VERSION:-}" \
  NUCLEI_TEMPLATES_VERSION="$NUCLEI_TEMPLATES_VERSION" node -e "
const fs = require('fs');
const path = require('path');
const dir = process.env.ARTIFACT_DIR;
let error = process.env.ERROR || undefined;
const rank = { unknown: 0, info: 0, low: 1, medium: 2, high: 3, critical: 4 };
const failAt = rank[process.env.NUCLEI_FAIL_ON];
const findings = [];
const warnings = [];
let templatesRun;
if (process.env.MODE === 'scan') {
  let log = '';
  try { log = fs.readFileSync(path.join(dir, 'nuclei.log'), 'utf8'); } catch {}
  const loaded = log.match(/Templates loaded for current scan: (\d+)/);
  if (loaded) templatesRun = Number(loaded[1]);
  // nuclei stops scanning a host after repeated errors and still reports success.
  const skipped = log.match(/Skipped .* from target list as found unresponsive.*/);
  if (skipped) error = 'The app stopped answering during the scan, so the results are incomplete: ' + skipped[0].slice(0, 300) + '. See .har/artifacts/nuclei-scan/nuclei.log';
  if (templatesRun === 0) warnings.push('No templates matched the selection in .nuclei/config.yaml, so nothing was checked.');
  let lines = [];
  try { lines = fs.readFileSync(path.join(dir, 'report.jsonl'), 'utf8').split('\n').filter(Boolean); } catch {}
  const seen = new Set();
  for (const line of lines) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const severity = String((r.info && r.info.severity) || 'unknown').toLowerCase();
    let where = r['matched-at'] || r.url || '';
    try { const u = new URL(where); where = u.pathname + u.search; } catch {}
    const key = r['template-id'] + ' ' + (r['matcher-name'] || '') + ' ' + where;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({
      level: (rank[severity] ?? 0) >= failAt ? 'FAIL' : 'WARN',
      template: r['template-id'],
      matcher: r['matcher-name'] || undefined,
      name: r.info && r.info.name,
      severity,
      path: where,
    });
  }
}
const order = { FAIL: 0, WARN: 1 };
findings.sort((x, y) => order[x.level] - order[y.level] || (rank[y.severity] ?? 0) - (rank[x.severity] ?? 0));
const failCount = findings.filter((f) => f.level === 'FAIL').length;
const status = error ? 'error' : failCount ? 'fail' : 'pass';
process.stdout.write(JSON.stringify({
  status,
  stageId: 'nuclei-scan',
  kind: 'test',
  agent_id: Number(process.env.AGENT_ID),
  total_ms: Number(process.env.TOTAL_MS),
  target: process.env.TARGET || undefined,
  nuclei_version: process.env.NUCLEI_VERSION || undefined,
  templates_version: process.env.NUCLEI_TEMPLATES_VERSION,
  fail_on: process.env.NUCLEI_FAIL_ON,
  templates_run: templatesRun,
  fail_count: failCount,
  warn_count: findings.length - failCount,
  findings,
  warnings: warnings.length ? warnings : undefined,
  error,
  artifacts: [{ path: '.har/artifacts/nuclei-scan', kind: 'directory' }],
}, null, 2) + '\n');
process.exit(status === 'pass' ? 0 : 1);
" && exit 0
  exit 1
}

# ── Settings ──────────────────────────────────────────────────────────────────
case "$NUCLEI_FAIL_ON" in
  info|low|medium|high|critical) ;;
  *) result error "NUCLEI_FAIL_ON must be info, low, medium, high or critical (got '${NUCLEI_FAIL_ON}')" ;;
esac
case "$NUCLEI_TEMPLATES_VERSION" in
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) result error "NUCLEI_TEMPLATES_VERSION must be a nuclei-templates release tag such as v10.5.4 (got '${NUCLEI_TEMPLATES_VERSION}')" ;;
esac

# ── Scope: the slot's app on this machine, never a shared environment ─────────
# Templates send real requests (exposed files, admin panels, known CVEs), so a
# scan only ever targets the slot's own app.
is_local() { printf '%s' "$1" | grep -Eq '^https?://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$)'; }
if [ -n "${NUCLEI_TARGET:-}" ] && ! is_local "$NUCLEI_TARGET"; then
  result error "NUCLEI_TARGET ${NUCLEI_TARGET} is not on this machine. The nuclei-scan stage only scans the slot's app (http://localhost:<port>); scan shared environments from your own pipeline"
fi

# ── Preflight ─────────────────────────────────────────────────────────────────
if command -v nuclei >/dev/null 2>&1; then
  RUNNER=native
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
else
  echo "Error: nuclei not found on PATH and Docker is not running." >&2
  echo "  Start Docker (the stage then runs ${NUCLEI_IMAGE})" >&2
  echo "  Or install it: brew install nuclei, or a release binary from" >&2
  echo "  https://github.com/projectdiscovery/nuclei/releases" >&2
  echo "  Then re-run: ./.har/stages/nuclei-scan.sh ${AGENT_ID}" >&2
  exit 1
fi

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Artifact directory (main repo root, not the worktree) ─────────────────────
ARTIFACT_DIR="$REPO_ROOT/.har/artifacts/nuclei-scan"
rm -rf "$ARTIFACT_DIR" || result error "Could not clear .har/artifacts/nuclei-scan (files owned by another user?). Remove it and re-run"
mkdir -p "$ARTIFACT_DIR/config"
SCAN_LOG="$ARTIFACT_DIR/nuclei.log"

# ── Target: NUCLEI_TARGET, else the first slot port that answers ─────────────
answers() { curl -s -o /dev/null --max-time 5 "$1"; }
TARGET=""
if [ -n "${NUCLEI_TARGET:-}" ]; then
  answers "$NUCLEI_TARGET" || result error "NUCLEI_TARGET ${NUCLEI_TARGET} does not answer. Start the app or fix NUCLEI_TARGET in .har/harness.env"
  TARGET="$NUCLEI_TARGET"
else
  for port in "${FE_PORT:-}" "${API_PORT:-}"; do
    [ -n "$port" ] && answers "http://localhost:${port}/" && { TARGET="http://localhost:${port}"; break; }
  done
  [ -n "$TARGET" ] || result error "No app answers on the slot's ports (FE_PORT=${FE_PORT:-unset}, API_PORT=${API_PORT:-unset}). Start it with har env launch ${AGENT_ID}, or set NUCLEI_TARGET in .har/harness.env"
fi

# ── Templates: the pinned nuclei-templates release, downloaded once ───────────
TEMPLATES_DIR="$TEMPLATES_CACHE/$NUCLEI_TEMPLATES_VERSION"
if [ ! -f "$TEMPLATES_DIR/.nuclei-ignore" ]; then
  log "Downloading nuclei-templates ${NUCLEI_TEMPLATES_VERSION} to ${TEMPLATES_DIR}"
  mkdir -p "$TEMPLATES_CACHE"
  TMP_DIR="$(mktemp -d "$TEMPLATES_CACHE/.download.XXXXXX")"
  if curl -fsSL --max-time 300 "https://github.com/projectdiscovery/nuclei-templates/archive/refs/tags/${NUCLEI_TEMPLATES_VERSION}.tar.gz" \
      | tar -xzf - -C "$TMP_DIR" --strip-components 1 && [ -f "$TMP_DIR/.nuclei-ignore" ]; then
    # Another slot may have finished the same download meanwhile.
    if [ -d "$TEMPLATES_DIR" ]; then rm -rf "$TMP_DIR"; else mv "$TMP_DIR" "$TEMPLATES_DIR"; fi
  else
    rm -rf "$TMP_DIR"
    result error "Could not download nuclei-templates ${NUCLEI_TEMPLATES_VERSION} from github.com. Check the network and NUCLEI_TEMPLATES_VERSION" "$TARGET"
  fi
fi

# nuclei reads its templates folder and default exclusions (.nuclei-ignore: dos,
# fuzz, brute force) from NUCLEI_CONFIG_DIR. A fresh one per run keeps the scan
# on the pinned release and leaves the user's own nuclei setup alone.
cp "$TEMPLATES_DIR/.nuclei-ignore" "$ARTIFACT_DIR/config/.nuclei-ignore"
write_templates_config() {
  printf '{"nuclei-templates-directory":"%s","nuclei-templates-version":"%s"}\n' "$1" "$NUCLEI_TEMPLATES_VERSION" \
    >"$ARTIFACT_DIR/config/.templates-config.json"
}

# Which templates run: .nuclei/config.yaml (nuclei's own flags file), else the
# exposures and misconfiguration templates of the pinned release.
SELECT_ARGS=(-t http/exposures/ -t http/misconfiguration/)
if [ -f "$WORK_DIR/.nuclei/config.yaml" ]; then
  cp "$WORK_DIR/.nuclei/config.yaml" "$ARTIFACT_DIR/config.yaml"
  SELECT_ARGS=(-config .nuclei/config.yaml)
fi

# -duc: no update checks. -ni: no out-of-band callbacks to interactsh servers.
# -dr: no redirects, so a template never follows the app to another host.
# -no-stdin: nuclei otherwise waits for more targets on an open stdin.
SAFE_ARGS=(-duc -ni -dr -no-stdin -nc -omit-raw -ot)

# ── Scan ──────────────────────────────────────────────────────────────────────
START=$(now_ms)
set +e
if [ "$RUNNER" = native ]; then
  # A HOME of its own keeps nuclei's caches out of the user's nuclei setup.
  mkdir -p "$ARTIFACT_DIR/home"
  export HOME="$ARTIFACT_DIR/home" NUCLEI_CONFIG_DIR="$ARTIFACT_DIR/config"
  write_templates_config "$TEMPLATES_DIR"
  NUCLEI_VERSION="$(nuclei -version -duc </dev/null 2>&1 | grep -Eo 'v[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
  log "nuclei ${NUCLEI_VERSION} on $TARGET (templates ${NUCLEI_TEMPLATES_VERSION}, fail on ${NUCLEI_FAIL_ON} and above)"
  (cd "$WORK_DIR" && nuclei -u "$TARGET" "${SELECT_ARGS[@]}" "${SAFE_ARGS[@]}" -jle "$ARTIFACT_DIR/report.jsonl") </dev/null >"$SCAN_LOG" 2>&1
  NUCLEI_EXIT=$?
else
  NUCLEI_VERSION="${NUCLEI_IMAGE##*:}"
  write_templates_config /nuclei-templates
  # nuclei runs in a container: reach the host's localhost through the host
  # network on Linux, through host.docker.internal elsewhere (Docker Desktop).
  DOCKER_NET=(--network host)
  SCAN_TARGET="$TARGET"
  if [ "$(uname -s)" != Linux ]; then
    DOCKER_NET=(--add-host=host.docker.internal:host-gateway)
    SCAN_TARGET="$(printf '%s' "$TARGET" | sed -E 's#://(localhost|127\.0\.0\.1|\[::1\])([:/]|$)#://host.docker.internal\2#')"
  fi
  log "nuclei ${NUCLEI_IMAGE} on $TARGET (templates ${NUCLEI_TEMPLATES_VERSION}, fail on ${NUCLEI_FAIL_ON} and above)"
  # Run as the calling user so the reports stay removable on Linux.
  docker run --rm "${DOCKER_NET[@]}" --user "$(id -u):$(id -g)" -e HOME=/tmp -e NUCLEI_CONFIG_DIR=/out/config \
    -v "$WORK_DIR:/work:ro" -v "$TEMPLATES_DIR:/nuclei-templates:ro" -v "$ARTIFACT_DIR:/out:rw" -w /work "$NUCLEI_IMAGE" \
    -u "$SCAN_TARGET" "${SELECT_ARGS[@]}" "${SAFE_ARGS[@]}" -jle /out/report.jsonl >"$SCAN_LOG" 2>&1
  NUCLEI_EXIT=$?
fi
set -e
TOTAL_MS=$(( $(now_ms) - START ))

if [ "$NUCLEI_EXIT" != 0 ]; then
  tail -5 "$SCAN_LOG" | sed 's/^/    /' >&2 || true
  result error "nuclei exited $NUCLEI_EXIT, see .har/artifacts/nuclei-scan/nuclei.log" "$TARGET"
fi
log "Scanned in ${TOTAL_MS}ms, see $ARTIFACT_DIR/report.jsonl"
result scan "" "$TARGET"
