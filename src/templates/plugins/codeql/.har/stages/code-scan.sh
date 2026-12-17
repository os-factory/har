#!/usr/bin/env bash
# CodeQL code scanning for an agent slot.
# Detects the languages in the agent work dir, builds a CodeQL database for
# them, runs the security query suite and writes SARIF reports.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/code-scan.sh <agent-id>
#
# Prerequisite: codeql on PATH, or let the stage download the pinned CodeQL
# bundle once into the user cache (~/.cache/har/codeql, checksum verified).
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
CODEQL_VERSION="2.27.7"
SEVERITY="${HARNESS_CODEQL_SEVERITY:-high}"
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

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

ARTIFACT_DIR="$REPO_ROOT/.har/artifacts/code-scan"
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
  echo "  Put the CodeQL CLI on PATH as codeql (https://github.com/github/codeql-cli-binaries/releases)," >&2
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
  if command -v "$CODEQL_BIN" >/dev/null 2>&1; then CODEQL="$(command -v "$CODEQL_BIN")"; return 0; fi
  CODEQL="$BUNDLE_DIR/codeql"
  [ -f "$CODEQL" ] && [ -x "$CODEQL" ] && return 0
  if [ "${HARNESS_CODEQL_DOWNLOAD:-1}" = "0" ]; then
    echo "Error: $CODEQL_BIN not found on PATH, no CodeQL bundle in $BUNDLE_DIR, and HARNESS_CODEQL_DOWNLOAD=0." >&2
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
  CONFIG="${HARNESS_CODEQL_CONFIG:-.github/codeql/codeql-config.yml}"
  case "$CONFIG" in /*) ;; *) CONFIG="$WORK_DIR/$CONFIG" ;; esac
  [ -n "${HARNESS_CODEQL_CONFIG:-}" ] || [ -f "$CONFIG" ] || CONFIG="${CONFIG%.yml}.yaml"
  CREATE_ARGS=(database create "$DB_DIR/db" --db-cluster --overwrite --threads=0
    --language="$(printf '%s' "$LANGS" | tr ' ' ',')" --source-root="$WORK_DIR")
  [ -n "${HARNESS_CODEQL_BUILD_MODE:-}" ] && CREATE_ARGS+=(--build-mode="$HARNESS_CODEQL_BUILD_MODE")
  [ -n "${HARNESS_CODEQL_BUILD_COMMAND:-}" ] && CREATE_ARGS+=(--command="$HARNESS_CODEQL_BUILD_COMMAND")
  [ -f "$CONFIG" ] && CREATE_ARGS+=(--codescanning-config="$CONFIG")

  log "codeql $("$CODEQL" version --format=terse 2>/dev/null || echo '?') on $LANGS in $WORK_DIR, failing at $SEVERITY"
  if ! (cd "$WORK_DIR" && "$CODEQL" "${CREATE_ARGS[@]}") >>"$SCAN_LOG" 2>&1; then
    STATUS_ERR="codeql database create failed (a compiled language needs a working build), see .har/artifacts/code-scan/codeql.log"
  else
    # No queries named: CodeQL runs the config file's queries and query-filters
    # when there is one, else each language's default code-scanning suite.
    for db in "$DB_DIR"/db/*/; do
      [ -f "$db/codeql-database.yml" ] || continue
      name="$(basename "$db")"
      if ! "$CODEQL" database analyze "$db" --threads=0 --format=sarif-latest \
          --output="$ARTIFACT_DIR/$name.sarif" >>"$SCAN_LOG" 2>&1; then
        STATUS_ERR="codeql database analyze failed for $name, see .har/artifacts/code-scan/codeql.log"
        break
      fi
    done
  fi
fi

# ── Report ────────────────────────────────────────────────────────────────────
# Each finding's severity is GitHub's: from the query's security-severity score
# (critical >= 9.0, high >= 7.0, medium >= 4.0, low below), or for a query
# without one, from its level (error = high, warning = medium, note = low).
# HARNESS_CODEQL_ACCEPT lists accepted findings, "rule-id:path" or "rule-id",
# separated by spaces or commas: they stay in the report and never fail.
ARTIFACT_DIR="$ARTIFACT_DIR" AGENT_ID="$AGENT_ID" SEVERITY="$SEVERITY" ACCEPT="${HARNESS_CODEQL_ACCEPT:-}" LANGS="$LANGS" \
STATUS_ERR="$STATUS_ERR" START_MS="$START_MS" CODEQL="$CODEQL" node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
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
      });
    }
  }
}
const accepted = (env.ACCEPT || '').split(/[\s,]+/).filter(Boolean);
for (const f of findings) f.accepted = accepted.some((a) => a === f.rule || a === `${f.rule}:${f.file}`);
findings.sort((a, b) => a.accepted - b.accepted || RANK[a.severity] - RANK[b.severity]);
const failing = findings.filter((f) => !f.accepted && RANK[f.severity] <= RANK[env.SEVERITY]);
const bySeverity = {};
for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
const status = env.STATUS_ERR ? 'error' : failing.length ? 'fail' : 'pass';
const out = {
  status,
  stageId: 'code-scan',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Date.now() - Number(env.START_MS),
  codeql: env.CODEQL || undefined,
  languages: env.LANGS ? env.LANGS.split(' ') : [],
  severity: env.SEVERITY,
  findings_count: findings.length,
  failing_count: failing.length,
  accepted_count: findings.filter((f) => f.accepted).length,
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
