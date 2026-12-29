#!/usr/bin/env bash
# OSV-Scanner dependency vulnerability scan for an agent slot.
# Checks every lockfile in the agent work dir (.gitignore respected) against
# the OSV vulnerability database and writes a JSON findings report. With
# HARNESS_OSV_BASE it also scans that branch and fails only on the findings
# the work dir adds, as the osv-scanner-reusable-pr workflow does.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/dependency-scan.sh <agent-id>
#
# Prerequisite: osv-scanner on PATH at HARNESS_OSV_VERSION (brew install
# osv-scanner), or Docker (the stage runs the official ghcr.io/google/osv-scanner
# image at that version).
# Accepted vulnerabilities live in osv-scanner.toml; the failure threshold in
# HARNESS_OSV_SEVERITY in .har/harness.env (default: low, so every finding fails).
# See: ./.har/stages/OSV-SCANNER.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: dependency-scan.sh <agent-id>}}"
OSV_VERSION="${HARNESS_OSV_VERSION:-2.8.0}"
OSV_IMAGE="ghcr.io/google/osv-scanner:v${OSV_VERSION}"
SEVERITY="${HARNESS_OSV_SEVERITY:-low}"
OFFLINE="${HARNESS_OSV_OFFLINE:-0}"
REPORT_ONLY="${HARNESS_OSV_REPORT_ONLY:-0}"
BASE="${HARNESS_OSV_BASE:-}"
MEMORY_MB="${HARNESS_OSV_MEMORY_MB:-4096}"
OSV_BIN="${HARNESS_OSV_BIN:-osv-scanner}"
DB_DIR="${OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY:-$HOME/.cache/osv-scanner}"
read -ra USER_ARGS <<<"${HARNESS_OSV_ARGS:-}"

log() { echo "==> [dependency-scan agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
case "$SEVERITY" in
  low|medium|high|critical) ;;
  *) die "HARNESS_OSV_SEVERITY must be low, medium, high or critical (got '$SEVERITY')." ;;
esac
case "$OFFLINE" in 0|1) ;; *) die "HARNESS_OSV_OFFLINE must be 0 or 1 (got '$OFFLINE')." ;; esac
case "$REPORT_ONLY" in 0|1) ;; *) die "HARNESS_OSV_REPORT_ONLY must be 0 or 1 (got '$REPORT_ONLY')." ;; esac
[[ "$OSV_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
  || die "HARNESS_OSV_VERSION must be a release number such as 2.8.0 (got '$OSV_VERSION')."
{ [[ "$MEMORY_MB" =~ ^[0-9]+$ ]] && [ "$MEMORY_MB" -ge 256 ]; } \
  || die "HARNESS_OSV_MEMORY_MB must be a number of megabytes, 256 or more (got '$MEMORY_MB')."

# HARNESS_OSV_ARGS holds the scan arguments CI passes (the action's scan-args):
# flags and the folders or lockfiles to scan. Without it the stage scans the
# whole work dir, as the action does by default.
if [ ${#USER_ARGS[@]} -gt 0 ] && [ "${USER_ARGS[0]}" = scan ]; then
  USER_ARGS=("${USER_ARGS[@]:1}")
  [ ${#USER_ARGS[@]} -gt 0 ] && [ "${USER_ARGS[0]}" = source ] && USER_ARGS=("${USER_ARGS[@]:1}")
fi
for a in ${USER_ARGS[@]+"${USER_ARGS[@]}"}; do
  case "$a" in
    image|--docker|--docker=*|-D)
      die "HARNESS_OSV_ARGS cannot scan container images ($a). The stage scans the work dir's source." ;;
    -f|-f=*|--format|--format=*|--output|--output=*|--output-file|--output-file=*|--serve|--port|--port=*|-h|--help)
      die "HARNESS_OSV_ARGS cannot set $a. The stage sets the output itself." ;;
    --offline|--offline-vulnerabilities|--download-offline-databases)
      die "HARNESS_OSV_ARGS cannot set $a. Use HARNESS_OSV_OFFLINE=1 for a local database." ;;
  esac
  v="${a#*=}"
  case "$v" in
    /*|..|../*|*/..|*/../*) die "HARNESS_OSV_ARGS paths must stay inside the repo (got '$a')." ;;
  esac
done
if [ ${#USER_ARGS[@]} -gt 0 ]; then
  SCAN_ARGS=("${USER_ARGS[@]}")
else
  SCAN_ARGS=(-r --allow-no-lockfiles .)
fi

# The installed osv-scanner is used only at the version set; otherwise the image.
RUNNER=""
if command -v "$OSV_BIN" >/dev/null 2>&1; then
  NATIVE_VERSION="$("$OSV_BIN" --version 2>&1 | sed -n 's/^osv-scanner version: *//p' | head -1 || true)"
  if [ "$NATIVE_VERSION" = "$OSV_VERSION" ]; then
    RUNNER=native
  else
    log "installed $OSV_BIN is ${NATIVE_VERSION:-unknown}, not $OSV_VERSION: using $OSV_IMAGE"
  fi
fi
if [ -z "$RUNNER" ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    RUNNER=docker
  else
    echo "Error: osv-scanner $OSV_VERSION not found on PATH and Docker is not running." >&2
    echo "  Start Docker (the stage then runs ${OSV_IMAGE})" >&2
    echo "  Or install it: brew install osv-scanner, go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v${OSV_VERSION}," >&2
    echo "  or a release binary from https://github.com/google/osv-scanner/releases" >&2
    echo "  Or set HARNESS_OSV_VERSION in .har/harness.env to the installed version" >&2
    echo "  Then re-run: ./.har/stages/dependency-scan.sh ${AGENT_ID}" >&2
    exit 1
  fi
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/dependency-scan"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/osv-scanner.log"
BASE_REPORT="$ARTIFACT_DIR/base-report.json"
BASE_LOG="$ARTIFACT_DIR/base-osv-scanner.log"
BASE_TREE=""
rm -f "$REPORT_PATH" "$SCAN_LOG" "$BASE_REPORT" "$BASE_LOG"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# A relative database path is relative to the work dir, as it is for osv-scanner run there.
case "$DB_DIR" in /*) ;; *) DB_DIR="$WORK_DIR/$DB_DIR" ;; esac
if [ "$OFFLINE" = "1" ] && [ ! -d "$DB_DIR" ]; then
  echo "Error: HARNESS_OSV_OFFLINE=1 but there is no local OSV database in $DB_DIR." >&2
  echo "  Download one zip per ecosystem you use, for example npm:" >&2
  echo "  mkdir -p \"$DB_DIR/osv-scalibr/npm\" && curl -fsSL -o \"$DB_DIR/osv-scalibr/npm/all.zip\" https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip" >&2
  echo "  Or set OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY in .har/harness.env to where it lives. See .har/stages/OSV-SCANNER.md" >&2
  exit 1
fi

BASE_SHA=""
if [ -n "$BASE" ]; then
  # Compare with where the work dir's branch left the base branch, the same
  # changes CI compares when it scans a merged branch.
  git -C "$WORK_DIR" rev-parse --verify --quiet "$BASE^{commit}" >/dev/null \
    || die "HARNESS_OSV_BASE=$BASE is not a commit in $WORK_DIR. Fetch it (git fetch origin) or fix the ref."
  BASE_SHA="$(git -C "$WORK_DIR" merge-base HEAD "$BASE" || true)"
  [ -n "$BASE_SHA" ] || die "HARNESS_OSV_BASE=$BASE has no common commit with HEAD in $WORK_DIR."
fi

# ── Scan ──────────────────────────────────────────────────────────────────────
# osv-scanner.toml files are read per directory, as the tool documents.
# No --all-packages, as in CI: with it, osv-scanner runs Go call analysis on
# every go.mod, and a Go module that doesn't build then fails the whole scan.
ARGS=(scan source --format json)
[ "$OFFLINE" = "1" ] && ARGS+=(--offline)
ARGS+=("${SCAN_ARGS[@]}")

# run_scan <dir> <report> <log>: one scan of <dir>, exit code in SCAN_EXIT.
run_scan() {
  set +e
  if [ "$RUNNER" = native ]; then
    (cd "$1" && OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY="$DB_DIR" "$OSV_BIN" "${ARGS[@]}") >"$2" 2>"$3"
  else
    local d=(run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp
      --memory "${MEMORY_MB}m" --memory-swap "${MEMORY_MB}m" --cpus 2
      --mount "type=bind,src=$1,dst=/src,readonly" -w /src)
    if [ "$OFFLINE" = "1" ]; then
      d+=(--network none --mount "type=bind,src=$DB_DIR,dst=/osv-db,readonly" -e OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=/osv-db)
    fi
    docker "${d[@]}" "$OSV_IMAGE" "${ARGS[@]}" >"$2" 2>"$3"
  fi
  SCAN_EXIT=$?
  set -e
}

MODE=online
[ "$OFFLINE" = "1" ] && MODE="offline ($DB_DIR)"
SCOPE="all findings"
[ -n "$BASE" ] && SCOPE="findings not on $BASE"
log "osv-scanner $OSV_VERSION ($RUNNER, $MODE) on $WORK_DIR, failing on $SCOPE at $SEVERITY"
START_MS=$(node -e 'process.stdout.write(String(Date.now()))')

run_scan "$WORK_DIR" "$REPORT_PATH" "$SCAN_LOG"
OSV_EXIT=$SCAN_EXIT
BASE_EXIT=""
if [ -n "$BASE" ]; then
  # The base branch's tracked files, without touching the repo's index or
  # worktrees. They go outside the repo: inside it, the repo's .gitignore
  # (which ignores .har/) would hide them from osv-scanner.
  BASE_TREE="$(mktemp -d "${TMPDIR:-/tmp}/har-osv-base.XXXXXX")"
  trap 'rm -rf "$BASE_TREE"' EXIT
  GIT_INDEX_FILE="$BASE_TREE.index" git -C "$WORK_DIR" read-tree "$BASE_SHA"
  GIT_INDEX_FILE="$BASE_TREE.index" git -C "$WORK_DIR" checkout-index -a --prefix="$BASE_TREE/"
  rm -f "$BASE_TREE.index"
  log "scanning $BASE (${BASE_SHA:0:12}) to compare"
  run_scan "$BASE_TREE" "$BASE_REPORT" "$BASE_LOG"
  BASE_EXIT=$SCAN_EXIT
fi

# ── Report ────────────────────────────────────────────────────────────────────
# Exit codes: 0 no vulnerabilities, 1 vulnerabilities found, 137 the memory
# limit, anything else is a tool error (bad config, missing local database,
# network failure). A scan that skipped an ecosystem still exits 1 but logs
# "Error ...", so the log is checked too.
# Each finding is an OSV group (one vulnerability and its aliases) with the
# highest CVSS score OSV knows for it. A finding without a score always fails.
# As in osv-scanner, a group that call analysis marks uncalled or unimportant
# does not fail unless --all-vulns is set; license violations (--licenses) and
# deprecated packages (--x-flag-deprecated-packages) fail.
REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" BASE_REPORT="$BASE_REPORT" BASE_LOG="$BASE_LOG" \
WORK_DIR="$WORK_DIR" BASE_TREE="$BASE_TREE" AGENT_ID="$AGENT_ID" RUNNER="$RUNNER" VERSION="$OSV_VERSION" \
SEVERITY="$SEVERITY" OFFLINE="$OFFLINE" REPORT_ONLY="$REPORT_ONLY" BASE="$BASE" BASE_SHA="$BASE_SHA" \
OSV_EXIT="$OSV_EXIT" BASE_EXIT="$BASE_EXIT" MEMORY_MB="$MEMORY_MB" START_MS="$START_MS" \
USER_ARGS="${HARNESS_OSV_ARGS:-}" node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const env = process.env;
const MIN = { low: 0, medium: 4, high: 7, critical: 9 };
const level = (score) => score >= 9 ? 'critical' : score >= 7 ? 'high' : score >= 4 ? 'medium' : 'low';
const allVulns = /(^|\s)--all-vulns(=true)?(\s|$)/.test(env.USER_ARGS);
const read = (p) => (p && fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');

function load(reportPath, logPath, code, root) {
  let report = null;
  try { report = JSON.parse(read(reportPath)); } catch { /* tool error */ }
  let real = root;
  try { real = fs.realpathSync(root); } catch { /* removed after the scan */ }
  const rel = (p) => String(p || '').replace(/^\/src\//, '').replace(root + '/', '').replace(real + '/', '').replace(/^\.\//, '');
  const results = (report && Array.isArray(report.results)) ? report.results : [];
  const logText = read(logPath);
  let error;
  if (Number(code) === 137) error = 'osv-scanner ran out of memory at HARNESS_OSV_MEMORY_MB=' + env.MEMORY_MB + '. Raise it in .har/harness.env';
  else if (!report || (Number(code) !== 0 && Number(code) !== 1) || /^Error /m.test(logText)) error = 'osv-scanner exited ' + code + ' and could not check every package';
  const findings = [];
  const problems = [];
  // The report lists only vulnerable packages, so count what was scanned from
  // osv-scanner's "Scanned <file> file and found N package(s)" lines.
  const scanned = [...logText.matchAll(/^Scanned (.+) file and found (\d+) packages?/gm)];
  const lockfiles = scanned.length;
  const packages = scanned.reduce((n, m) => n + Number(m[2]), 0);
  for (const r of results) {
    const lockfile = rel(r.source && r.source.path);
    for (const p of r.packages || []) {
      const pkg = p.package || {};
      const key = [lockfile, (r.source && r.source.type) || '', pkg.name, pkg.os_package_name || '', pkg.version, pkg.ecosystem, pkg.purl || '', pkg.commit || ''].join('\u0000');
      const vulns = new Map((p.vulnerabilities || []).map((v) => [v.id, v]));
      for (const g of p.groups || []) {
        const analysis = Object.values(g.experimental_analysis || {});
        const called = analysis.length === 0 || analysis.some((a) => a.called);
        const unimportant = analysis.some((a) => a.unimportant);
        const score = g.max_severity === '' || g.max_severity == null ? null : Number(g.max_severity);
        const first = vulns.get(g.ids[0]) || {};
        findings.push({
          id: g.ids[0],
          aliases: (g.aliases || []).filter((a) => a !== g.ids[0]),
          package: pkg.name,
          version: pkg.version,
          ecosystem: pkg.ecosystem,
          lockfile,
          score,
          level: score == null || Number.isNaN(score) ? 'unknown' : level(score),
          ...(called ? {} : { uncalled: true }),
          ...(unimportant ? { unimportant: true } : {}),
          summary: String(first.summary || '').slice(0, 160),
          _key: key,
          _ids: g.ids,
        });
      }
      if ((p.license_violations || []).length) problems.push({ kind: 'license', package: pkg.name, version: pkg.version, lockfile, licenses: p.license_violations, _key: key, _ids: ['license'] });
      if (pkg.deprecated) problems.push({ kind: 'deprecated', package: pkg.name, version: pkg.version, lockfile, _key: key, _ids: ['deprecated'] });
    }
  }
  return { lockfiles, packages, findings, problems, error };
}

const head = load(env.REPORT_PATH, env.SCAN_LOG, env.OSV_EXIT, env.WORK_DIR);
const base = env.BASE ? load(env.BASE_REPORT, env.BASE_LOG, env.BASE_EXIT, env.BASE_TREE) : null;

// What the base branch already has, matched as OSV-Scanner's reporter does:
// a vulnerability is new unless the same lockfile and package had it. When no
// vulnerability id occurs more often than on the base, nothing is new (so a
// moved lockfile adds nothing).
let isNew = () => true;
if (base && !base.error) {
  const count = (list) => { const m = new Map(); for (const f of list) for (const id of f._ids) m.set(id, (m.get(id) || 0) + 1); return m; };
  const before = count(base.findings.concat(base.problems));
  const after = count(head.findings.concat(head.problems));
  const anyMore = [...after].some(([id, n]) => n > (before.get(id) || 0));
  const seen = new Set(base.findings.concat(base.problems).flatMap((f) => f._ids.map((id) => f._key + '\u0000' + id)));
  isNew = (f) => anyMore && f._ids.some((id) => !seen.has(f._key + '\u0000' + id));
}

const counts = (f) => (allVulns || (!f.uncalled && !f.unimportant)) && (f.level === 'unknown' || f.score >= MIN[env.SEVERITY]);
const failing = head.findings.filter((f) => isNew(f) && counts(f));
const failingProblems = head.problems.filter(isNew);
const error = head.error
  ? head.error + ', see .har/artifacts/dependency-scan/osv-scanner.log'
  : base && base.error
    ? 'scanning ' + env.BASE + ' to compare: ' + base.error + ', see .har/artifacts/dependency-scan/base-osv-scanner.log'
    : undefined;
let status = error ? 'error' : failing.length || failingProblems.length ? 'fail' : 'pass';
let note;
if (status === 'fail' && env.REPORT_ONLY === '1') {
  status = 'pass';
  note = (failing.length + failingProblems.length) + ' finding(s) do not fail the stage (HARNESS_OSV_REPORT_ONLY=1)';
}
const strip = ({ _key, _ids, ...f }) => f;
const byLevel = {};
for (const f of head.findings) byLevel[f.level] = (byLevel[f.level] || 0) + 1;
const out = {
  status,
  stageId: 'dependency-scan',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Date.now() - Number(env.START_MS),
  runner: env.RUNNER,
  version: env.VERSION,
  database: env.OFFLINE === '1' ? 'local' : 'osv.dev',
  severity: env.SEVERITY,
  args: env.USER_ARGS || undefined,
  base: env.BASE ? { ref: env.BASE, commit: env.BASE_SHA, findings_count: base ? base.findings.length : 0 } : undefined,
  report_only: env.REPORT_ONLY === '1' || undefined,
  lockfiles: head.lockfiles,
  packages: head.packages,
  findings_count: head.findings.length,
  new_count: env.BASE ? head.findings.filter(isNew).length : undefined,
  failing_count: failing.length + failingProblems.length,
  by_level: byLevel,
  license_and_deprecation: head.problems.length ? head.problems.map(strip) : undefined,
  findings: failing.concat(head.findings.filter((f) => !failing.includes(f))).slice(0, 50).map(strip),
  note,
  error,
  artifacts: [{ path: '.har/artifacts/dependency-scan', kind: 'directory' }],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exitCode = status === 'pass' ? 0 : 1;
JS

# Accepted vulnerabilities and their reasons, as osv-scanner logs them.
grep 'filtered out because' "$SCAN_LOG" 2>/dev/null | sed 's/^/    accepted: /' >&2 || true
if [ "$STAGE_EXIT" != "0" ]; then
  log "dependency-scan failed, see $REPORT_PATH and $SCAN_LOG"
  grep -Ev '^(Scanning|Starting|Scanned|End status|Loaded)' "$SCAN_LOG" 2>/dev/null | tail -5 | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
