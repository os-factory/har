#!/usr/bin/env bash
# Grype dependency vulnerability scan for an agent slot.
# Scans the agent work dir (dir:, lockfiles and installed packages) for known
# vulnerabilities and writes a JSON report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/grype-scan.sh <agent-id>
#
# Prerequisite: grype on PATH at HARNESS_GRYPE_VERSION (brew install grype), or
# Docker (the stage runs the official anchore/grype image at that version).
# Accepted findings come from .grype.yaml (ignore rules); the failure threshold
# from HARNESS_GRYPE_SEVERITY in .har/harness.env (default: high).
# See: ./.har/stages/GRYPE.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: grype-scan.sh <agent-id>}}"
GRYPE_VERSION="${HARNESS_GRYPE_VERSION:-0.122.1}"
GRYPE_IMAGE="anchore/grype:v${GRYPE_VERSION}"
SEVERITY="${HARNESS_GRYPE_SEVERITY:-high}"
GRYPE_BIN="${HARNESS_GRYPE_BIN:-grype}"
SCAN_PATH="${HARNESS_GRYPE_PATH:-.}"
REPORT_ONLY="${HARNESS_GRYPE_REPORT_ONLY:-0}"
MEMORY_MB="${HARNESS_GRYPE_MEMORY_MB:-2048}"
GO_MOD_ONLY="${HARNESS_GRYPE_GO_MOD_ONLY:-0}"
read -ra EXTRA_ARGS <<<"${HARNESS_GRYPE_ARGS:-}"
# The vulnerability database (about 4 GB on disk) is shared by every slot and repo.
CACHE_DIR="${HARNESS_GRYPE_CACHE_DIR:-$HOME/.cache/har/grype}"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }

log() { echo "==> [grype-scan agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
case "$SEVERITY" in
  negligible|low|medium|high|critical) ;;
  *)
    echo "Error: HARNESS_GRYPE_SEVERITY must be negligible, low, medium, high or critical (got '$SEVERITY')." >&2
    exit 1
    ;;
esac
case "$REPORT_ONLY" in 0|1) ;; *) die "HARNESS_GRYPE_REPORT_ONLY must be 0 or 1 (got '$REPORT_ONLY')." ;; esac
case "$GO_MOD_ONLY" in 0|1) ;; *) die "HARNESS_GRYPE_GO_MOD_ONLY must be 0 or 1 (got '$GO_MOD_ONLY')." ;; esac
[[ "$GRYPE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
  || die "HARNESS_GRYPE_VERSION must be a release number such as 0.122.1 (got '$GRYPE_VERSION')."
{ [[ "$MEMORY_MB" =~ ^[0-9]+$ ]] && [ "$MEMORY_MB" -ge 256 ]; } \
  || die "HARNESS_GRYPE_MEMORY_MB must be a number of megabytes, 256 or more (got '$MEMORY_MB')."
# Paths stay inside the work dir: the scan target, and the values of options.
inside() { case "$1" in /*|..|../*|*/..|*/../*) return 1 ;; esac; }
inside "$SCAN_PATH" || die "HARNESS_GRYPE_PATH must be a folder inside the repo (got '$SCAN_PATH')."
for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "$a" in
    -o|-o=*|--output|--output=*|--file|--file=*|-t|--template|--template=*|--name|--name=*|-h|--help|--version)
      die "HARNESS_GRYPE_ARGS cannot set $a. The stage sets the output itself." ;;
    -f|-f=*|--fail-on|--fail-on=*)
      die "HARNESS_GRYPE_ARGS cannot set $a. Use HARNESS_GRYPE_SEVERITY for the threshold." ;;
    --from|--from=*|--platform|--platform=*|*:*)
      die "HARNESS_GRYPE_ARGS cannot choose what to scan ($a). Use HARNESS_GRYPE_PATH for the folder." ;;
  esac
  inside "${a#*=}" || die "HARNESS_GRYPE_ARGS paths must stay inside the repo (got '$a')."
done

# The installed grype is used only at the version set; otherwise the image.
RUNNER=""
if command -v "$GRYPE_BIN" >/dev/null 2>&1; then
  NATIVE_VERSION="$("$GRYPE_BIN" --version 2>/dev/null | awk '{print $2}' || true)"
  if [ "$NATIVE_VERSION" = "$GRYPE_VERSION" ]; then
    RUNNER=native
  else
    log "installed $GRYPE_BIN is ${NATIVE_VERSION:-unknown}, not $GRYPE_VERSION: using $GRYPE_IMAGE"
  fi
fi
if [ -z "$RUNNER" ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    RUNNER=docker
  else
    echo "Error: grype $GRYPE_VERSION not found on PATH and Docker is not running." >&2
    echo "  Start Docker (the stage then runs ${GRYPE_IMAGE})" >&2
    echo "  Or install it: brew install grype, or a release binary from" >&2
    echo "  https://github.com/anchore/grype/releases" >&2
    echo "  Or set HARNESS_GRYPE_VERSION in .har/harness.env to the installed version" >&2
    echo "  Then re-run: ./.har/stages/grype-scan.sh ${AGENT_ID}" >&2
    exit 1
  fi
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/grype-scan"
mkdir -p "$ARTIFACT_DIR" "$CACHE_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/grype.log"
rm -f "$REPORT_PATH" "$SCAN_LOG"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
[ -d "$WORK_DIR/$SCAN_PATH" ] || die "HARNESS_GRYPE_PATH=$SCAN_PATH is not a folder in $WORK_DIR."

# ── Scan ──────────────────────────────────────────────────────────────────────
# Grype runs from the work dir so it reads the work dir's .grype.yaml (ignore
# rules reviewed with the change). It keeps its database in CACHE_DIR, refreshes
# it when a newer build is published, and skips its own update check. stdin is
# closed so grype never waits on it. HAR's own .har/ folder (the slot's Python
# venv, for one) is not part of the project and is skipped.
NAME="$(basename "$WORK_DIR")"

# An --exclude on the command line replaces the config file's exclude list, so
# the stage passes that list too: from the -c files in HARNESS_GRYPE_ARGS, or
# the config grype finds itself (.grype.yaml, .grype.yml, .grype/config.yaml).
EXCLUDES=(--exclude ./.har)
while IFS= read -r x; do [ -n "$x" ] && EXCLUDES+=(--exclude "$x"); done < <(
  WORK_DIR="$WORK_DIR" USER_ARGS="${HARNESS_GRYPE_ARGS:-}" node -e '
    const fs = require("fs"), path = require("path");
    const args = process.env.USER_ARGS.split(/\s+/).filter(Boolean);
    let files = [];
    args.forEach((a, i) => {
      if (a === "-c" || a === "--config") files.push(args[i + 1]);
      else if (/^(-c|--config)=/.test(a)) files.push(a.replace(/^[^=]*=/, ""));
    });
    if (!files.length) {
      const found = [".grype.yaml", ".grype.yml", ".grype/config.yaml", ".grype/config.yml"]
        .find((f) => fs.existsSync(path.join(process.env.WORK_DIR, f)));
      if (found) files = [found];
    }
    const unquote = (v) => v.replace(/\s+#.*$/, "").trim().replace(/^(["\x27])(.*)\1$/, "$2");
    for (const f of files) {
      let text = "";
      try { text = fs.readFileSync(path.join(process.env.WORK_DIR, f), "utf8"); } catch { continue; }
      const lines = text.split("\n");
      const at = lines.findIndex((l) => /^exclude\s*:/.test(l));
      if (at < 0) continue;
      const inline = lines[at].replace(/^exclude\s*:/, "").trim();
      if (inline.startsWith("[")) inline.replace(/^\[|\].*$/g, "").split(",").map(unquote).filter(Boolean).forEach((v) => console.log(v));
      else for (const l of lines.slice(at + 1)) {
        if (/^\s*(#.*)?$/.test(l)) continue;
        const m = l.match(/^\s+-\s*(.+)$/);
        if (!m) break;
        console.log(unquote(m[1]));
      }
    }'
)
# Grype lists the Go modules a program uses through the Go toolchain when one is
# there (as on CI runners); without it, it reads go.mod alone and can find less.
NO_GO=""
if { [ "$RUNNER" = docker ] || ! command -v go >/dev/null 2>&1; } \
  && [ -n "$(git -C "$WORK_DIR" ls-files -- "$SCAN_PATH" 2>/dev/null | grep -m1 -E '(^|/)go\.mod$' || true)" ]; then
  NO_GO=1
fi
GRYPE_ARGS=("dir:$SCAN_PATH" --name "$NAME" "${EXCLUDES[@]}" -o json ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"})
log "grype $GRYPE_VERSION ($RUNNER) on $WORK_DIR/$SCAN_PATH, failing at $SEVERITY, database in $CACHE_DIR"
START=$(now_ms)
set +e
if [ "$RUNNER" = native ]; then
  (cd "$WORK_DIR" && GRYPE_DB_CACHE_DIR="$CACHE_DIR" GRYPE_CHECK_FOR_APP_UPDATE=false "$GRYPE_BIN" "${GRYPE_ARGS[@]}") </dev/null >"$REPORT_PATH" 2>"$SCAN_LOG"
else
  # Other GRYPE_* settings from the environment or harness.env reach the
  # container too. It runs as the current user so the cache stays user-owned.
  DOCKER_ENV=()
  while IFS= read -r var; do DOCKER_ENV+=(-e "$var"); done < <(env | sed -n 's/^\(GRYPE_[A-Z0-9_]*\)=.*/\1/p')
  docker run --rm --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,mode=1777 -e HOME=/tmp \
    --memory "${MEMORY_MB}m" --memory-swap "${MEMORY_MB}m" --cpus 2 \
    ${DOCKER_ENV[@]+"${DOCKER_ENV[@]}"} -e GRYPE_DB_CACHE_DIR=/cache -e GRYPE_CHECK_FOR_APP_UPDATE=false \
    --mount "type=bind,src=$CACHE_DIR,dst=/cache" --mount "type=bind,src=$WORK_DIR,dst=/work,readonly" -w /work \
    "$GRYPE_IMAGE" "${GRYPE_ARGS[@]}" </dev/null >"$REPORT_PATH" 2>"$SCAN_LOG"
fi
SCAN_EXIT=$?
set -e
END=$(now_ms)

# ── Output ────────────────────────────────────────────────────────────────────
# The threshold is applied here, so HARNESS_GRYPE_SEVERITY decides and a
# fail-on-severity in .grype.yaml (non-zero exit with a report) does not. A
# report that is not grype JSON means the tool failed.
REPORT_PATH="$REPORT_PATH" SCAN_EXIT="$SCAN_EXIT" TOTAL_MS="$(( END - START ))" AGENT_ID="$AGENT_ID" \
RUNNER="$RUNNER" SEVERITY="$SEVERITY" VERSION="$GRYPE_VERSION" SCAN_PATH="$SCAN_PATH" REPORT_ONLY="$REPORT_ONLY" \
MEMORY_MB="$MEMORY_MB" USER_ARGS="${HARNESS_GRYPE_ARGS:-}" NO_GO="$NO_GO" GO_MOD_ONLY="$GO_MOD_ONLY" node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const env = process.env;
const RANK = { unknown: 0, negligible: 1, low: 2, medium: 3, high: 4, critical: 5 };
const rank = (s) => RANK[String(s).toLowerCase()] || 0;
let report = null;
try {
  const parsed = JSON.parse(fs.readFileSync(env.REPORT_PATH, 'utf8'));
  if (Array.isArray(parsed.matches)) report = parsed;
} catch { /* not JSON: tool error */ }
const code = Number(env.SCAN_EXIT);
const toolError = !report;
const finding = (m) => ({
  id: m.vulnerability.id,
  severity: m.vulnerability.severity,
  package: m.artifact.name,
  version: m.artifact.version,
  type: m.artifact.type,
  location: String(m.artifact.locations?.[0]?.path || '').replace(/^\//, ''),
  fixed_in: m.vulnerability.fix?.versions?.length ? m.vulnerability.fix.versions : undefined,
  aliases: (m.relatedVulnerabilities || []).map((r) => r.id).filter((id) => id !== m.vulnerability.id),
});
const findings = (report?.matches || []).map(finding)
  .sort((a, b) => rank(b.severity) - rank(a.severity) || a.id.localeCompare(b.id) || a.package.localeCompare(b.package));
const ignored = (report?.ignoredMatches || []).map((m) => ({
  ...finding(m), reason: (m.appliedIgnoreRules || []).map((r) => r.reason).filter(Boolean).join('; ') || undefined,
}));
const failing = findings.filter((f) => rank(f.severity) >= RANK[env.SEVERITY]);
const bySeverity = {};
for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
const db = report?.descriptor?.db?.status || {};
const built = Date.parse(db.built);
let status = toolError ? 'error' : failing.length ? 'fail' : 'pass';
const notes = [];
if (status === 'fail' && env.REPORT_ONLY === '1') {
  status = 'pass';
  notes.push(failing.length + ' finding(s) at or above ' + env.SEVERITY + ' do not fail the stage (HARNESS_GRYPE_REPORT_ONLY=1)');
}
// Without the Go toolchain Grype reads go.mod alone, so a Go repo can pass here
// and fail on a CI runner that has Go. That is an error unless the person
// accepted it with HARNESS_GRYPE_GO_MOD_ONLY=1.
const goGap = env.NO_GO && env.GO_MOD_ONLY !== '1' && !toolError;
if (goGap) status = 'error';
if (env.NO_GO && env.GO_MOD_ONLY === '1') notes.push('go.mod read without the Go toolchain (HARNESS_GRYPE_GO_MOD_ONLY=1): Go modules the code uses that go.mod does not list are not checked');
const note = notes.length ? notes.join('; ') : undefined;
const out = {
  status,
  stageId: 'grype-scan',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Number(env.TOTAL_MS),
  runner: env.RUNNER,
  grype_version: report?.descriptor?.version || env.VERSION,
  severity: env.SEVERITY,
  path: env.SCAN_PATH,
  args: env.USER_ARGS || undefined,
  report_only: env.REPORT_ONLY === '1' || undefined,
  go_modules: env.NO_GO ? 'go.mod only' : undefined,
  db: report ? { built: db.built, age_hours: Number.isNaN(built) ? undefined : Math.round((Date.now() - built) / 36e5), schema: db.schemaVersion } : undefined,
  matches_count: findings.length,
  failing_count: failing.length,
  ignored_count: ignored.length,
  by_severity: bySeverity,
  findings: findings.slice(0, 50),
  ignored: ignored.length ? ignored.slice(0, 50) : undefined,
  note,
  error: goGap
    ? 'Go modules not fully checked: grype ran without the Go toolchain (' + (env.RUNNER === 'docker' ? 'the Docker image has none' : 'go is not on PATH')
      + '), so it read go.mod alone and skipped Go modules the code uses that go.mod does not list. A CI runner with Go checks them.'
      + ' For the full scan, install Go and grype ' + env.VERSION + ' (brew install go grype) so the stage runs grype on this machine.'
      + ' To accept the go.mod-only scan, set HARNESS_GRYPE_GO_MOD_ONLY=1 in .har/harness.env (see .har/stages/GRYPE.md)'
    : !toolError ? undefined : code === 137
    ? 'grype ran out of memory at HARNESS_GRYPE_MEMORY_MB=' + env.MEMORY_MB + '. Raise it in .har/harness.env'
    : 'grype exited ' + code + ' without a report, see .har/artifacts/grype-scan/grype.log',
  artifacts: [{ path: '.har/artifacts/grype-scan', kind: 'directory' }],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.stderr.write(`==> [grype-scan agent-${env.AGENT_ID}] ${findings.length} match(es), ${failing.length} at or above ${env.SEVERITY}; database built ${db.built || 'unknown'}\n`);
process.exitCode = status === 'pass' ? 0 : 1;
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "grype-scan failed, see $REPORT_PATH and $SCAN_LOG"
  tail -5 "$SCAN_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done in $(( END - START ))ms"
exit 0
