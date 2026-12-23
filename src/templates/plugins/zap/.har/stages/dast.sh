#!/usr/bin/env bash
# OWASP ZAP baseline scan of the agent slot's running app.
# Spiders the app for a minute and runs ZAP's passive rules on every response
# (headers, cookies, error pages, information leaks). Passive only: it sends no
# attack payloads. The crawl submits the app's forms, so it only scans an app on
# this machine (localhost), never a shared environment. Rules marked FAIL in
# .zap/rules.tsv fail the stage; the rest are reported. Outputs JSON to stdout,
# human-readable progress to stderr.
#
# Usage: ./.har/stages/dast.sh <agent-id>
#
# Prerequisites: Docker running (the stage runs the official ZAP image) and the
# slot's app up (har env launch <agent-id>).
# See: ./.har/stages/ZAP.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: dast.sh <agent-id>}}"
ZAP_IMAGE="${ZAP_IMAGE:-ghcr.io/zaproxy/zaproxy:2.17.1}"
ZAP_MINUTES="${ZAP_MINUTES:-1}"
ZAP_AJAX="${ZAP_AJAX:-0}"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }

log() { echo "==> [dast agent-$AGENT_ID] $*" >&2; }

# Prints the stage result and exits. Args: scan|error [error message] [target].
# "scan" judges ZAP's report.json against .zap/rules.tsv: a finding fails the
# stage when its rule is FAIL; unlisted rules are WARN, informational ones INFO.
result() {
  MODE="$1" ERROR="${2:-}" TARGET="${3:-}" SCAN_TARGET="${SCAN_TARGET:-}" AGENT_ID="$AGENT_ID" \
  TOTAL_MS="${TOTAL_MS:-0}" ARTIFACT_DIR="${ARTIFACT_DIR:-}" ZAP_AJAX="$ZAP_AJAX" node -e "
const fs = require('fs');
const path = require('path');
const dir = process.env.ARTIFACT_DIR;
let error = process.env.ERROR || undefined;
const rules = {};
try {
  for (const line of fs.readFileSync(path.join(dir, 'rules.tsv'), 'utf8').split('\n')) {
    const m = line.match(/^(\d+)\t(FAIL|WARN|INFO|IGNORE)\b/);
    if (m) rules[m[1]] = m[2];
  }
} catch {}
const byRule = new Map();
let modernApp = false;
if (process.env.MODE === 'scan') {
  let report = null;
  try { report = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')); } catch {}
  if (!report) error = 'ZAP wrote no report, see .har/artifacts/dast/zap.log';
  const origin = (u) => { try { return new URL(u).origin; } catch { return u; } };
  for (const site of (report && report.site) || []) {
    if (origin(site['@name']) !== origin(process.env.SCAN_TARGET)) continue;
    for (const a of site.alerts || []) {
      if (a.pluginid === '10109') modernApp = true;
      const level = rules[a.pluginid] || (a.riskcode === '0' ? 'INFO' : 'WARN');
      if (level === 'IGNORE') continue;
      const count = Number(a.count) || (a.instances || []).length;
      const seen = byRule.get(a.pluginid);
      if (seen) { seen.count += count; continue; }
      byRule.set(a.pluginid, { level, rule: a.pluginid, name: a.name || a.alert, risk: String(a.riskdesc || '').split(' ')[0], count });
    }
  }
}
const order = { FAIL: 0, WARN: 1, INFO: 2 };
const alerts = [...byRule.values()].sort((x, y) => order[x.level] - order[y.level]);
const warnings = [];
if (process.env.ZAP_AJAX !== '1' && modernApp) {
  warnings.push('ZAP found a JavaScript-rendered app (rule 10109) and its crawler only follows plain links, so most pages were not scanned. Set ZAP_AJAX=1 in .har/harness.env to crawl with a browser (slower).');
}
const failCount = alerts.filter((a) => a.level === 'FAIL').length;
const status = error ? 'error' : failCount ? 'fail' : 'pass';
process.stdout.write(JSON.stringify({
  status,
  stageId: 'dast',
  kind: 'test',
  agent_id: Number(process.env.AGENT_ID),
  total_ms: Number(process.env.TOTAL_MS),
  target: process.env.TARGET || undefined,
  fail_count: failCount,
  warn_count: alerts.filter((a) => a.level === 'WARN').length,
  alerts,
  warnings: warnings.length ? warnings : undefined,
  error,
  artifacts: [{ path: '.har/artifacts/dast', kind: 'directory' }],
}, null, 2) + '\n');
process.exit(status === 'pass' ? 0 : 1);
" && exit 0
  exit 1
}

# ── Scope: the slot's app on this machine, never a shared environment ─────────
# The crawlers request every page they find (the browser crawler also clicks
# buttons), so a scan writes to the app it targets.
LOCAL_URL='^https?://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$)'
is_local() { [[ $1 =~ $LOCAL_URL ]]; }
if [ -n "${ZAP_TARGET:-}" ] && ! is_local "$ZAP_TARGET"; then
  result error "ZAP_TARGET ${ZAP_TARGET} is not on this machine. The dast stage only scans the slot's app (http://localhost:<port>); scan shared environments from your own pipeline"
fi

# ── Preflight ─────────────────────────────────────────────────────────────────
if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "Error: Docker is not running. The dast stage runs ZAP from ${ZAP_IMAGE}." >&2
  echo "  Start Docker, then re-run: ./.har/stages/dast.sh ${AGENT_ID}" >&2
  exit 1
fi

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/dast"
rm -rf "$ARTIFACT_DIR" || result error "Could not clear .har/artifacts/dast (files owned by another user?). Remove it and re-run"
mkdir -p "$ARTIFACT_DIR"
chmod a+rwx "$ARTIFACT_DIR" # ZAP writes its reports as the image's zap user
SCAN_LOG="$ARTIFACT_DIR/zap.log"

# ── Target: ZAP_TARGET, else the first slot port that answers ────────────────
answers() { curl -s -o /dev/null --max-time 5 "$1"; }
TARGET=""
if [ -n "${ZAP_TARGET:-}" ]; then
  answers "$ZAP_TARGET" || result error "ZAP_TARGET ${ZAP_TARGET} does not answer. Start the app or fix ZAP_TARGET in .har/harness.env"
  TARGET="$ZAP_TARGET"
else
  for port in "${FE_PORT:-}" "${API_PORT:-}"; do
    [ -n "$port" ] && answers "http://localhost:${port}/" && { TARGET="http://localhost:${port}"; break; }
  done
  [ -n "$TARGET" ] || result error "No app answers on the slot's ports (FE_PORT=${FE_PORT:-unset}, API_PORT=${API_PORT:-unset}). Start it with har env launch ${AGENT_ID}, or set ZAP_TARGET in .har/harness.env"
fi

# ZAP runs in a container: reach the host's localhost through the host network
# on Linux, through host.docker.internal elsewhere (Docker Desktop).
DOCKER_NET=(--network host)
SCAN_TARGET="$TARGET"
if [ "$(uname -s)" != Linux ]; then
  DOCKER_NET=(--add-host=host.docker.internal:host-gateway)
  SCAN_TARGET="$(printf '%s' "$TARGET" | sed -E 's#://(localhost|127\.0\.0\.1|\[::1\])([:/]|$)#://host.docker.internal\2#')"
fi

RULE_ARGS=()
if [ -f "$WORK_DIR/.zap/rules.tsv" ]; then
  cp "$WORK_DIR/.zap/rules.tsv" "$ARTIFACT_DIR/rules.tsv"
  RULE_ARGS=(-c rules.tsv)
fi

SPIDER_ARGS=()
[ "$ZAP_AJAX" = 1 ] && SPIDER_ARGS=(-j)

# Keep the scan on the app: every other host goes to an upstream proxy that does
# not exist, so ZAP answers 502 itself and nothing leaves the machine (the browser
# crawler would otherwise follow the app's outside links).
cat > "$ARTIFACT_DIR/zap_hooks.py" <<'PY'
import re
from urllib.parse import urlparse

def zap_started(zap, target):
    zap.network.set_http_proxy('127.0.0.1', '1')
    zap.network.add_http_proxy_exclusion(re.escape(urlparse(target).hostname), 'true')
    zap.network.set_http_proxy_enabled('true')
PY

# A TCP port that binds on 0.0.0.0 right now. zap-baseline's own check only
# connects to 127.0.0.1, and on the Linux host network ZAP binds 0.0.0.0, so a
# port can look free and then fail. The port is released before ZAP binds it.
pick_free_port() {
  node -e 'const net=require("net");function listen(host){return new Promise((resolve,reject)=>{const s=net.createServer();s.once("error",reject);s.listen(0,host,()=>{const p=s.address().port;s.close(()=>resolve(p));});});}listen("0.0.0.0").catch(()=>listen("127.0.0.1")).then((p)=>process.stdout.write(String(p)),()=>process.exit(1));'
}

# Last ZAP log line that says why startup stopped, or empty.
proxy_failure_reason() {
  local line reason=""
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      *'Address already in use'*|*'unable to start the main proxy'*|*'Terminating ZAP'*) reason="$line" ;;
    esac
  done <"$ZAP_OUT"
  reason="${reason#"${reason%%[![:space:]]*}"}"
  printf '%s' "$reason"
}

proxy_bind_failed() {
  local line
  while IFS= read -r line; do
    case "$line" in
      *'Address already in use'*|*'unable to start the main proxy'*) return 0 ;;
    esac
  done <"$ZAP_OUT"
  return 1
}

# zap-baseline waits 600s for a proxy that has already exited, and only then
# prints zap.out. Mount that file and stop the container when ZAP terminates.
# Returns 0 after the container exits (ZAP_EXIT set), 10 on a bind failure,
# 11 when ZAP stopped for another reason.
CONTAINER=""
ZAP_PID=""
cleanup_zap() {
  if [ -n "${ZAP_PID:-}" ]; then
    kill "$ZAP_PID" >/dev/null 2>&1 || true
    ZAP_PID=""
  fi
  if [ -n "${CONTAINER:-}" ]; then
    docker kill "$CONTAINER" >/dev/null 2>&1 || true
    CONTAINER=""
  fi
}
trap cleanup_zap EXIT

run_zap_once() {
  local port="$1"
  local name="har-dast-agent-${AGENT_ID}-${port}"
  local pid aborted=0 rc=0
  : >"$SCAN_LOG"
  : >"$ZAP_OUT"
  chmod a+rw "$ZAP_OUT"
  CONTAINER="$name"
  # -silent: ZAP makes no calls home (no update or add-on checks).
  # --autooff: the script waits on ZAP's passive scan queue itself. In the default
  # automation-framework mode ZAP 2.17.1 sometimes writes its report before every
  # finding is recorded (4 of 10 scans missed a stack trace on the sample app).
  # PYTHONDONTWRITEBYTECODE: on Linux a __pycache__ for the hook would belong to the
  # image's zap user and the next run could not clear the artifact directory.
  # -P: the proxy port chosen above. zap.out is ZAP's own log (cwd /zap).
  docker run --rm --name "$name" "${DOCKER_NET[@]}" -e PYTHONDONTWRITEBYTECODE=1 \
    -v "$ARTIFACT_DIR:/zap/wrk:rw" -v "$ZAP_OUT:/zap/zap.out" "$ZAP_IMAGE" \
    zap-baseline.py -t "$SCAN_TARGET" -m "$ZAP_MINUTES" --autooff -s ${SPIDER_ARGS[@]+"${SPIDER_ARGS[@]}"} \
    -r report.html -J report.json ${RULE_ARGS[@]+"${RULE_ARGS[@]}"} \
    --hook=/zap/wrk/zap_hooks.py -P "$port" -z "-silent" >"$SCAN_LOG" 2>&1 &
  pid=$!
  ZAP_PID=$pid
  while kill -0 "$pid" 2>/dev/null; do
    if grep -q "Terminating ZAP" "$ZAP_OUT" 2>/dev/null; then
      aborted=1
      docker kill "$name" >/dev/null 2>&1 || true
      break
    fi
    sleep 1
  done
  wait "$pid" || rc=$?
  ZAP_PID=""
  CONTAINER=""
  if [ "$aborted" = 1 ]; then
    if [ -s "$ZAP_OUT" ]; then
      printf '\n----- zap.out -----\n' >>"$SCAN_LOG"
      cat "$ZAP_OUT" >>"$SCAN_LOG"
    fi
    if proxy_bind_failed; then
      return 10
    fi
    return 11
  fi
  ZAP_EXIT=$rc
  return 0
}

# ── Scan ──────────────────────────────────────────────────────────────────────
ZAP_OUT="$ARTIFACT_DIR/zap.out"
START=$(now_ms)
ATTEMPT=1
TRIED=""
while [ "$ATTEMPT" -le 2 ]; do
  PORT="$(pick_free_port)" || result error "Could not choose a free port for ZAP's proxy" "$TARGET"
  case "$PORT" in
    ''|*[!0-9]*) result error "Could not choose a free port for ZAP's proxy" "$TARGET" ;;
  esac
  TRIED="${TRIED:+$TRIED, }$PORT"
  if [ "$ATTEMPT" = 1 ]; then
    log "ZAP baseline on $TARGET (proxy port $PORT, ${ZAP_MINUTES} min spider$([ "$ZAP_AJAX" = 1 ] && echo ", browser crawler"), ${ZAP_IMAGE})"
  else
    log "ZAP could not bind its proxy port; retrying on $PORT"
  fi
  rc=0
  run_zap_once "$PORT" || rc=$?
  case "$rc" in
    0) break ;;
    10)
      if [ "$ATTEMPT" = 2 ]; then
        TOTAL_MS=$(( $(now_ms) - START ))
        result error "ZAP could not start its proxy (address already in use). Tried ports ${TRIED}. See .har/artifacts/dast/zap.log" "$TARGET"
      fi
      ;;
    *)
      TOTAL_MS=$(( $(now_ms) - START ))
      REASON="$(proxy_failure_reason)" || true
      if [ -n "$REASON" ]; then
        result error "ZAP stopped while starting its proxy: ${REASON}. See .har/artifacts/dast/zap.log" "$TARGET"
      fi
      result error "ZAP stopped while starting its proxy. See .har/artifacts/dast/zap.log" "$TARGET"
      ;;
  esac
  ATTEMPT=$((ATTEMPT + 1))
done
TOTAL_MS=$(( $(now_ms) - START ))

# zap-baseline exits 0, 1 or 2 after a scan and 3 on error. Pass or fail comes
# from report.json (result scan): ZAP's own exit code skips informational
# findings even when their rule is FAIL (10024, sensitive data in a URL, is one).
case "$ZAP_EXIT" in
  0|1|2) log "Scanned in ${TOTAL_MS}ms, see $ARTIFACT_DIR/report.html"; result scan "" "$TARGET" ;;
  *) tail -5 "$SCAN_LOG" | sed 's/^/    /' >&2 || true
     result error "ZAP exited $ZAP_EXIT, see .har/artifacts/dast/zap.log" "$TARGET" ;;
esac
