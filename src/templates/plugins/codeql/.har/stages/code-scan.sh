#!/usr/bin/env bash
# CodeQL code scanning for an agent slot.
# Detects the languages in the agent work dir, builds a CodeQL database for
# them, runs the security query suite and writes SARIF reports.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/code-scan.sh <agent-id>
#
# Prerequisite: codeql on PATH at HARNESS_CODEQL_VERSION, or let the stage
# download that CodeQL bundle once into the user cache (~/.cache/har/codeql,
# checksum verified).
# The CodeQL CLI is free for open-source code; scanning private code needs a
# GitHub Advanced Security licence.
# Settings come from HARNESS_CODEQL_* in .har/harness.env and from
# .github/codeql/codeql-config.yml in the work dir.
# See: ./.har/stages/CODEQL.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: code-scan.sh <agent-id>}}"
PINNED_VERSION="2.27.7"
CODEQL_VERSION="${HARNESS_CODEQL_VERSION:-$PINNED_VERSION}"
SEVERITY="${HARNESS_CODEQL_SEVERITY:-high}"
MEMORY_MB="${HARNESS_CODEQL_MEMORY_MB:-4096}"
THREADS="${HARNESS_CODEQL_THREADS:-2}"
BASE="${HARNESS_CODEQL_BASE:-}"
REPORT_ONLY="${HARNESS_CODEQL_REPORT_ONLY:-0}"
CODEQL_BIN="${HARNESS_CODEQL_BIN:-codeql}"
CACHE_DIR="${HARNESS_CODEQL_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/har/codeql}"
BUNDLE_DIR="$CACHE_DIR/$CODEQL_VERSION"

log() { echo "==> [code-scan agent-$AGENT_ID] $*" >&2; }

# ── Preflight ─────────────────────────────────────────────────────────────────
case "$SEVERITY" in
  critical|high|medium|low) ;;
  *)
    echo "Error: HARNESS_CODEQL_SEVERITY must be critical, high, medium or low (got '$SEVERITY')." >&2
    exit 1
    ;;
esac

case "$CODEQL_VERSION" in
  *[!0-9.]*|.*|*.|*..*|"") echo "Error: HARNESS_CODEQL_VERSION must be a CodeQL version such as $PINNED_VERSION (got '$CODEQL_VERSION')." >&2; exit 1 ;;
esac
case "$MEMORY_MB" in
  ''|*[!0-9]*) echo "Error: HARNESS_CODEQL_MEMORY_MB must be a number of megabytes, 1024 or more (got '$MEMORY_MB')." >&2; exit 1 ;;
esac
if [ "$MEMORY_MB" -lt 1024 ]; then
  echo "Error: HARNESS_CODEQL_MEMORY_MB must be 1024 or more (got '$MEMORY_MB')." >&2; exit 1
fi
case "$THREADS" in
  ''|*[!0-9]*) echo "Error: HARNESS_CODEQL_THREADS must be a whole number, 0 for every core (got '$THREADS')." >&2; exit 1 ;;
esac
case "$REPORT_ONLY" in
  0|1) ;;
  *) echo "Error: HARNESS_CODEQL_REPORT_ONLY must be 0 or 1 (got '$REPORT_ONLY')." >&2; exit 1 ;;
esac

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# HARNESS_CODEQL_BASE: compare against the commit where the branch left this
# ref, like GitHub's code scanning check, which fails only on new alerts in the
# code a branch changed.
BASE_SHA=""
if [ -n "$BASE" ]; then
  if ! git -C "$WORK_DIR" rev-parse -q --verify "$BASE^{commit}" >/dev/null 2>&1; then
    echo "Error: HARNESS_CODEQL_BASE='$BASE' is not a commit or branch in $WORK_DIR (fetch it first)." >&2; exit 1
  fi
  BASE_SHA="$(git -C "$WORK_DIR" merge-base HEAD "$BASE")" || {
    echo "Error: no common commit between HEAD and HARNESS_CODEQL_BASE='$BASE'." >&2; exit 1; }
fi

# HARNESS_CODEQL_CONFIG: a path in the work dir, or under .har/ (read from the
# main checkout, since .har/ is not committed), or absolute. When it is not set,
# .github/codeql/codeql-config.yml (or .yaml) is used if the work dir has one.
CONFIG="${HARNESS_CODEQL_CONFIG:-.github/codeql/codeql-config.yml}"
case "$CONFIG" in
  /*) ;;
  .har/*) CONFIG="$REPO_ROOT/$CONFIG" ;;
  *) CONFIG="$WORK_DIR/$CONFIG" ;;
esac
if [ -n "${HARNESS_CODEQL_CONFIG:-}" ]; then
  [ -f "$CONFIG" ] || { echo "Error: HARNESS_CODEQL_CONFIG='$HARNESS_CODEQL_CONFIG' is not a file ($CONFIG)." >&2; exit 1; }
else
  [ -f "$CONFIG" ] || CONFIG="${CONFIG%.yml}.yaml"
  [ -f "$CONFIG" ] || CONFIG=""
fi
CONFIG_SHOWN="${CONFIG#"$WORK_DIR/"}"
CONFIG_SHOWN="${CONFIG_SHOWN#"$REPO_ROOT/"}"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/code-scan"
mkdir -p "$ARTIFACT_DIR"
SCAN_LOG="$ARTIFACT_DIR/codeql.log"
rm -f "$ARTIFACT_DIR"/*.sarif "$SCAN_LOG"
: >"$SCAN_LOG"

# ── Detect languages ──────────────────────────────────────────────────────────
# From the files git sees in the work dir (tracked and new, .gitignore
# respected), HAR's own .har/ folder skipped. HARNESS_CODEQL_LANGUAGES
# (comma separated CodeQL language names) overrides the detection.
LANGS=""
add_lang() { case " $LANGS " in *" $1 "*) ;; *) LANGS="$LANGS $1" ;; esac; }
if [ -n "${HARNESS_CODEQL_LANGUAGES:-}" ]; then
  for lang in $(printf '%s' "$HARNESS_CODEQL_LANGUAGES" | tr ',' ' '); do add_lang "$lang"; done
else
  while IFS= read -r -d '' file; do
    case "$file" in
      .har/*) ;;
      .github/workflows/*.yml|.github/workflows/*.yaml) add_lang actions ;;
      *.js|*.jsx|*.mjs|*.cjs|*.ts|*.tsx|*.mts|*.cts|*.vue) add_lang javascript-typescript ;;
      *.py) add_lang python ;;
      *.rb) add_lang ruby ;;
      *.go) add_lang go ;;
      *.java|*.kt) add_lang java-kotlin ;;
      *.cs) add_lang csharp ;;
      *.c|*.cc|*.cpp|*.cxx|*.h|*.hpp) add_lang c-cpp ;;
      *.swift) add_lang swift ;;
      *.rs) add_lang rust ;;
    esac
  done < <(git -C "$WORK_DIR" ls-files -z -co --exclude-standard)
fi
LANGS="${LANGS# }"

# ── Resolve the CodeQL CLI ────────────────────────────────────────────────────
# codeql on PATH (or HARNESS_CODEQL_BIN), else the pinned bundle in the user
# cache, else download that bundle once (HARNESS_CODEQL_DOWNLOAD=0 turns this off).
install_hint() {
  echo "  Put the CodeQL CLI ${CODEQL_VERSION} on PATH as codeql (https://github.com/github/codeql-cli-binaries/releases)," >&2
  echo "  or set HARNESS_CODEQL_BIN in .har/harness.env to its path," >&2
  echo "  or let the stage download the CodeQL ${CODEQL_VERSION} bundle into $CACHE_DIR" >&2
  echo "  (unset HARNESS_CODEQL_DOWNLOAD, needs curl and network access)." >&2
  echo "  Then re-run: ./.har/stages/code-scan.sh ${AGENT_ID}" >&2
}

download_bundle() {
  local asset sha
  case "$(uname -s)/$(uname -m)" in
    Darwin/*) asset=codeql-bundle-osx64.tar.gz; sha=28d9d65c3f477c859927e6c1cc6b52ae9c8939b310876ab130e862634cdff4ad ;;
    Linux/x86_64) asset=codeql-bundle-linux64.tar.gz; sha=3305b7323394d5a0e31b1804bdb6869ecb79417d14b8a7d1ae66e5fdc347ff60 ;;
    Linux/aarch64|Linux/arm64) asset=codeql-bundle-linux-arm64.tar.gz; sha=aaee40ab6b257c31016322b850a069936075b45f3819c62efca9863df5e4203f ;;
    *) echo "Error: no CodeQL bundle for $(uname -s)/$(uname -m)." >&2; return 1 ;;
  esac
  local url="https://github.com/github/codeql-action/releases/download/codeql-bundle-v${CODEQL_VERSION}/${asset}"
  # Another version: its SHA-256 comes from the checksum file GitHub publishes
  # next to the bundle.
  if [ "$CODEQL_VERSION" != "$PINNED_VERSION" ]; then
    sha="$(curl -fsSL --retry 2 "$url.checksum.txt" | awk '{print $1}')" || sha=""
    if [ -z "$sha" ]; then
      echo "Error: could not read $url.checksum.txt (is $CODEQL_VERSION a CodeQL bundle version?)" >&2
      return 1
    fi
  fi
  # Extract into a per-process temp dir next to the target, then rename it into
  # place: rename(2) is atomic and refuses a non-empty target, so parallel slots
  # never see a half-extracted bundle and the one that loses the race drops its copy.
  local tmp="$CACHE_DIR/.tmp-$$"
  mkdir -p "$tmp" || return 1
  log "Downloading CodeQL ${CODEQL_VERSION} (${asset}, about 1 GB, once) into $CACHE_DIR"
  if ! curl -fsSL --retry 2 -o "$tmp/$asset" "$url"; then
    echo "Error: could not download $url" >&2
    rm -rf "$tmp"; return 1
  fi
  local got
  got="$( (sha256sum "$tmp/$asset" 2>/dev/null || shasum -a 256 "$tmp/$asset") | awk '{print $1}')"
  if [ "$got" != "$sha" ]; then
    echo "Error: checksum mismatch for $asset (got $got, want $sha)." >&2
    rm -rf "$tmp"; return 1
  fi
  log "Checksum verified, extracting"
  tar -xzf "$tmp/$asset" -C "$tmp" && rm -f "$tmp/$asset" || { rm -rf "$tmp"; return 1; }
  node -e 'try { require("fs").renameSync(process.argv[1], process.argv[2]); } catch {}' "$tmp/codeql" "$BUNDLE_DIR"
  rm -rf "$tmp"
  [ -f "$BUNDLE_DIR/codeql" ] && [ -x "$BUNDLE_DIR/codeql" ]
}

resolve_codeql() {
  if command -v "$CODEQL_BIN" >/dev/null 2>&1; then
    local found v
    found="$(command -v "$CODEQL_BIN")"
    v="$("$found" version --format=terse 2>/dev/null || true)"
    if [ "$v" = "$CODEQL_VERSION" ]; then CODEQL="$found"; return 0; fi
    log "$found is CodeQL ${v:-of an unknown version}, not $CODEQL_VERSION: using the $CODEQL_VERSION bundle instead"
  fi
  CODEQL="$BUNDLE_DIR/codeql"
  [ -f "$CODEQL" ] && [ -x "$CODEQL" ] && return 0
  if [ "${HARNESS_CODEQL_DOWNLOAD:-1}" = "0" ]; then
    echo "Error: no CodeQL $CODEQL_VERSION on PATH ($CODEQL_BIN), no CodeQL bundle in $BUNDLE_DIR, and HARNESS_CODEQL_DOWNLOAD=0." >&2
    return 1
  fi
  if ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then
    echo "Error: $CODEQL_BIN not found on PATH, and curl and tar are needed to download the CodeQL bundle." >&2
    return 1
  fi
  download_bundle
}

START_MS=$(node -e 'process.stdout.write(String(Date.now()))')
CODEQL=""
STATUS_ERR=""
if [ -z "$LANGS" ]; then
  log "No source files CodeQL can scan in $WORK_DIR, nothing to scan"
elif ! resolve_codeql; then
  echo "Error: the CodeQL CLI is not available." >&2
  install_hint
  exit 1
else
  # ── Build the database and analyze ──────────────────────────────────────────
  DB_DIR="$(mktemp -d "${TMPDIR:-/tmp}/har-codeql.XXXXXX")"
  trap 'rm -rf "$DB_DIR"' EXIT
  CREATE_ARGS=(database create "$DB_DIR/db" --db-cluster --overwrite --threads="$THREADS" --ram="$MEMORY_MB"
    --language="$(printf '%s' "$LANGS" | tr ' ' ',')" --source-root="$WORK_DIR")
  [ -n "${HARNESS_CODEQL_BUILD_MODE:-}" ] && CREATE_ARGS+=(--build-mode="$HARNESS_CODEQL_BUILD_MODE")
  [ -n "${HARNESS_CODEQL_BUILD_COMMAND:-}" ] && CREATE_ARGS+=(--command="$HARNESS_CODEQL_BUILD_COMMAND")
  # HAR's slot file (ecosystem.agent.<n>.config.cjs) isn't the repo's code. A
  # config's paths-ignore replaces LGTM_INDEX_FILTERS, so add it there too.
  SLOT_FILE='ecosystem.agent.*.config.cjs'
  SCAN_CONFIG="$CONFIG"
  if [ -n "$CONFIG" ] && grep -q '^paths-ignore:' "$CONFIG"; then
    SCAN_CONFIG="$DB_DIR/codeql-config.yml"
    CONFIG="$CONFIG" SCAN_CONFIG="$SCAN_CONFIG" SLOT_FILE="$SLOT_FILE" node -e '
      const fs = require("fs"); const e = process.env; const pat = "\x27" + e.SLOT_FILE + "\x27";
      const s = fs.readFileSync(e.CONFIG, "utf8");
      let out = s.replace(/^paths-ignore:[ \t]*\[([ \t]*\])?/m, (m, empty) => m.replace("[", "[" + pat + (empty ? "" : ", ")));
      if (out === s) out = s.replace(/^(paths-ignore:[ \t]*(#.*)?\n)((?:[ \t]*(?:#.*)?\n)*)([ \t]*)-/m, (m, key, c, blank, ind) => key + blank + ind + "- " + pat + "\n" + ind + "-");
      fs.writeFileSync(e.SCAN_CONFIG, out);'
  fi
  [ -n "$SCAN_CONFIG" ] && CREATE_ARGS+=(--codescanning-config="$SCAN_CONFIG")

  log "codeql $CODEQL_VERSION on $LANGS in $WORK_DIR${CONFIG_SHOWN:+ with $CONFIG_SHOWN}, failing at $SEVERITY${BASE_SHA:+ in code changed since $BASE (${BASE_SHA:0:12})}, $THREADS thread(s), ${MEMORY_MB} MB"
  if ! (cd "$WORK_DIR" && LGTM_INDEX_FILTERS="exclude:$SLOT_FILE" "$CODEQL" "${CREATE_ARGS[@]}") >>"$SCAN_LOG" 2>&1; then
    STATUS_ERR="codeql database create failed (a compiled language needs a working build), see .har/artifacts/code-scan/codeql.log"
  else
    # No queries named: CodeQL runs the config file's queries and query-filters
    # when there is one, else each language's default code-scanning suite.
    for db in "$DB_DIR"/db/*/; do
      [ -f "$db/codeql-database.yml" ] || continue
      name="$(basename "$db")"
      if ! "$CODEQL" database analyze "$db" --threads="$THREADS" --ram="$MEMORY_MB" --format=sarif-latest \
          --output="$ARTIFACT_DIR/$name.sarif" >>"$SCAN_LOG" 2>&1; then
        STATUS_ERR="codeql database analyze failed for $name, see .har/artifacts/code-scan/codeql.log"
        break
      fi
    done
  fi
  if [ -n "$STATUS_ERR" ] && grep -q -i -E "OutOfMemoryError|out of memory|Java heap space" "$SCAN_LOG"; then
    STATUS_ERR="CodeQL ran out of memory at HARNESS_CODEQL_MEMORY_MB=$MEMORY_MB, raise it in .har/harness.env (see .har/artifacts/code-scan/codeql.log)"
  fi
fi

# Lines the branch changed since BASE_SHA: committed and uncommitted edits, and
# every line of a new file git does not ignore.
CHANGED_FILE="$ARTIFACT_DIR/changed-lines.json"
rm -f "$CHANGED_FILE"
if [ -n "$BASE_SHA" ]; then
  { git -C "$WORK_DIR" diff -U0 --no-color --no-ext-diff "$BASE_SHA" -- . ':(exclude).har'
    git -C "$WORK_DIR" ls-files -o --exclude-standard -- . ':(exclude).har' | sed 's/^/NEW /'
  } | node -e '
    const lines = require("fs").readFileSync(0, "utf8").split("\n");
    const out = {}; let file = null;
    for (const l of lines) {
      if (l.startsWith("NEW ")) { out[l.slice(4)] = "all"; continue; }
      if (l.startsWith("+++ ")) { file = l === "+++ /dev/null" ? null : l.slice(6); if (file) out[file] = out[file] || []; continue; }
      const m = file && /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(l);
      if (m) { const n = m[2] === undefined ? 1 : Number(m[2]); if (n) out[file].push([Number(m[1]), Number(m[1]) + n - 1]); }
    }
    process.stdout.write(JSON.stringify(out));' >"$CHANGED_FILE"
fi

# ── Report ────────────────────────────────────────────────────────────────────
# Each finding's severity is GitHub's: from the query's security-severity score
# (critical >= 9.0, high >= 7.0, medium >= 4.0, low below), or for a query
# without one, from its level (error = high, warning = medium, note = low).
# HARNESS_CODEQL_ACCEPT lists accepted findings, "rule-id:path" or "rule-id",
# separated by spaces or commas: they stay in the report and never fail.
ARTIFACT_DIR="$ARTIFACT_DIR" AGENT_ID="$AGENT_ID" SEVERITY="$SEVERITY" ACCEPT="${HARNESS_CODEQL_ACCEPT:-}" LANGS="$LANGS" \
CONFIG_SHOWN="$CONFIG_SHOWN" STATUS_ERR="$STATUS_ERR" START_MS="$START_MS" CODEQL="$CODEQL" VERSION="$CODEQL_VERSION" BASE="$BASE" BASE_SHA="$BASE_SHA" \
REPORT_ONLY="$REPORT_ONLY" CHANGED_FILE="$CHANGED_FILE" node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const env = process.env;
const RANK = { critical: 0, high: 1, medium: 2, low: 3 };
const severityOf = (rule, level) => {
  const score = parseFloat(rule?.properties?.['security-severity']);
  if (!Number.isNaN(score)) return score >= 9 ? 'critical' : score >= 7 ? 'high' : score >= 4 ? 'medium' : 'low';
  return level === 'error' ? 'high' : level === 'warning' ? 'medium' : 'low';
};
const findings = [];
for (const file of fs.readdirSync(env.ARTIFACT_DIR).filter((f) => f.endsWith('.sarif')).sort()) {
  const sarif = JSON.parse(fs.readFileSync(path.join(env.ARTIFACT_DIR, file), 'utf8'));
  for (const run of sarif.runs || []) {
    const rules = new Map();
    for (const comp of [run.tool?.driver, ...(run.tool?.extensions || [])]) {
      for (const r of comp?.rules || []) rules.set(r.id, r);
    }
    for (const r of run.results || []) {
      const rule = rules.get(r.ruleId) || rules.get(r.rule?.id);
      const level = r.level || rule?.defaultConfiguration?.level || 'warning';
      const loc = r.locations?.[0]?.physicalLocation;
      findings.push({
        rule: r.ruleId || r.rule?.id, severity: severityOf(rule, level), language: file.replace(/\.sarif$/, ''),
        file: loc?.artifactLocation?.uri, line: loc?.region?.startLine, message: r.message?.text,
        endLine: loc?.region?.endLine,
      });
    }
  }
}
const accepted = (env.ACCEPT || '').split(/[\s,]+/).filter(Boolean);
for (const f of findings) f.accepted = accepted.some((a) => a === f.rule || a === `${f.rule}:${f.file}`);
// With a base, a finding counts only when every line it points to changed,
// like GitHub's code scanning check. The rest stay in the report with
// in_changed_code: false.
if (env.BASE_SHA) {
  const changed = JSON.parse(fs.readFileSync(env.CHANGED_FILE, 'utf8'));
  for (const f of findings) {
    const c = changed[f.file];
    const inRange = (n) => Array.isArray(c) && c.some(([a, b]) => n >= a && n <= b);
    let all = c === 'all' || (f.line !== undefined && inRange(f.line));
    for (let n = f.line + 1; all && c !== 'all' && n <= (f.endLine || f.line); n++) all = inRange(n);
    f.in_changed_code = all;
  }
}
for (const f of findings) delete f.endLine;
const counts = (f) => !f.accepted && f.in_changed_code !== false;
findings.sort((a, b) => counts(b) - counts(a) || RANK[a.severity] - RANK[b.severity]);
const failing = findings.filter((f) => counts(f) && RANK[f.severity] <= RANK[env.SEVERITY]);
const reportOnly = env.REPORT_ONLY === '1';
const bySeverity = {};
for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
const status = env.STATUS_ERR ? 'error' : failing.length && !reportOnly ? 'fail' : 'pass';
const out = {
  status,
  stageId: 'code-scan',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Date.now() - Number(env.START_MS),
  codeql: env.CODEQL || undefined,
  codeql_version: env.VERSION,
  base: env.BASE_SHA ? { ref: env.BASE, commit: env.BASE_SHA } : undefined,
  report_only: reportOnly || undefined,
  languages: env.LANGS ? env.LANGS.split(' ') : [],
  config: env.CONFIG_SHOWN || undefined,
  severity: env.SEVERITY,
  findings_count: findings.length,
  failing_count: failing.length,
  accepted_count: findings.filter((f) => f.accepted).length,
  outside_changed_code_count: env.BASE_SHA ? findings.filter((f) => f.in_changed_code === false).length : undefined,
  note: reportOnly && failing.length
    ? `${failing.length} finding(s) at or above ${env.SEVERITY} do not fail the stage (HARNESS_CODEQL_REPORT_ONLY=1)`
    : undefined,
  by_severity: bySeverity,
  findings: findings.slice(0, 50),
  error: env.STATUS_ERR || undefined,
  artifacts: [{ path: '.har/artifacts/code-scan', kind: 'directory' }],
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exitCode = status === 'pass' ? 0 : 1;
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "code-scan failed, see $ARTIFACT_DIR"
  tail -5 "$SCAN_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
