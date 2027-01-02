#!/usr/bin/env bash
# golangci-lint run of an agent slot.
# Runs golangci-lint with the repo's own config, in the module folders and at
# the golangci-lint version the repo's CI uses, and fails when it reports an
# issue or can't run.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/go-lint.sh <agent-id>
#
# Needs the Go toolchain (golangci-lint loads the packages with it) and the
# module's dependencies, which HAR downloads at launch. The linter:
# golangci-lint on PATH (or HARNESS_GOLANGCI_LINT_BIN) at
# HARNESS_GOLANGCI_LINT_VERSION, or the stage downloads that release once into
# ~/.cache/har/golangci-lint (SHA-256 checked).
# See: ./.har/stages/GOLANGCI-LINT.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: go-lint.sh <agent-id>}}"
PINNED_VERSION="2.16.0"
GL_VERSION="${HARNESS_GOLANGCI_LINT_VERSION:-$PINNED_VERSION}"
GL_VERSION="${GL_VERSION#v}"
DIRS="${HARNESS_GOLANGCI_LINT_DIRS:-.}"
CONFIG="${HARNESS_GOLANGCI_LINT_CONFIG:-}"
ISSUES="${HARNESS_GOLANGCI_LINT_ISSUES:-all}"
GL_BIN="${HARNESS_GOLANGCI_LINT_BIN:-}"
read -ra EXTRA_ARGS <<<"${HARNESS_GOLANGCI_LINT_ARGS:-}"
read -ra DIR_LIST <<<"$DIRS"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/golangci-lint/$GL_VERSION"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/go-lint"
mkdir -p "$ARTIFACT_DIR"
LINT_LOG="$ARTIFACT_DIR/golangci-lint.log"
rm -f "$ARTIFACT_DIR"/report*.json "$LINT_LOG"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }
log() { echo "==> [go-lint agent-$AGENT_ID] $*" >&2; }

# Prints the stage result and exits. Args: lint|error [error message].
# "lint" reads one report-<n>.json and exit code per folder (RUNS: "dir|exit|config" lines).
result() {
  MODE="$1" ERROR="${2:-}" AGENT_ID="$AGENT_ID" TOTAL_MS="${TOTAL_MS:-0}" RUNS="${RUNS:-}" \
  ARTIFACT_DIR="$ARTIFACT_DIR" LINT_LOG="$LINT_LOG" WORK_DIR="${WORK_DIR:-}" GL_VERSION="$GL_VERSION" \
  GO_VERSION="${GO_VERSION:-}" ISSUES="$ISSUES" BASE="${BASE:-}" CONFIG="$CONFIG" \
  EXTRA="${HARNESS_GOLANGCI_LINT_ARGS:-}" node -e "
const fs = require('fs');
const path = require('path');
const env = process.env;
let error = env.ERROR || undefined;
const rel = (f) => (env.WORK_DIR && f && f.startsWith(env.WORK_DIR + '/') ? f.slice(env.WORK_DIR.length + 1) : f);
let logLines = [];
try { logLines = fs.readFileSync(env.LINT_LOG, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean); } catch {}
const runs = env.RUNS.split('\n').filter(Boolean).map((l, n) => {
  const [dir, exit, config] = l.split('|');
  let report;
  try { report = JSON.parse(fs.readFileSync(path.join(env.ARTIFACT_DIR, 'report-' + n + '.json'), 'utf8')); } catch {}
  return { dir, exit: Number(exit), config: config || undefined, report };
});
const issues = [];
const linters = new Set();
for (const r of runs) {
  for (const l of (r.report && r.report.Report && r.report.Report.Linters) || []) if (l.Enabled) linters.add(l.Name);
  for (const i of (r.report && r.report.Issues) || []) {
    issues.push({ linter: i.FromLinter, file: rel(i.Pos && i.Pos.Filename), line: i.Pos && i.Pos.Line, column: (i.Pos && i.Pos.Column) || undefined,
      severity: i.Severity || undefined, text: String(i.Text || '').trim(), dir: r.dir });
  }
}
if (env.MODE === 'lint' && !error) {
  // No report, or an exit code other than 0 (clean) and 1 (issues): golangci-lint could not run.
  const broken = runs.find((r) => !r.report || (r.exit !== 0 && r.exit !== 1));
  if (broken) {
    const reason = logLines.find((l) => /^(Error:|level=error|ERRO)/.test(l)) || logLines.filter((l) => !/^\\\$ /.test(l)).pop() || '';
    error = 'golangci-lint exited ' + broken.exit + (broken.report ? '' : ' without a report') + ' in ' + broken.dir +
      (reason ? ': ' + reason.replace(/^Error: /, '').slice(0, 400) : '') + '.';
    if (/unsupported version of the configuration/.test(reason)) {
      error += ' The config is in the golangci-lint v1 format and the stage runs golangci-lint v2: the repo either runs v1 in CI, which the stage does not support, or needs golangci-lint migrate.';
    }
    error += ' See .har/artifacts/go-lint/golangci-lint.log';
  } else if (runs.some((r) => r.exit === 1) && !issues.length) {
    error = 'golangci-lint exited 1 but reported no issues. See .har/artifacts/go-lint/golangci-lint.log';
  }
}
const byLinter = {};
for (const i of issues) byLinter[i.linter] = (byLinter[i.linter] || 0) + 1;
const typecheck = issues.filter((i) => i.linter === 'typecheck').length;
const where = runs.map((r) => r.dir).join(', ') || env.WORK_DIR;
const since = env.ISSUES === 'new' ? ' since ' + env.BASE : '';
let status = 'fail';
let reason;
if (error) {
  reason = error;
} else if (issues.length) {
  const first = issues[0];
  reason = 'golangci-lint found ' + issues.length + (since ? ' new' : '') + ' issue' + (issues.length === 1 ? '' : 's') + since + ' (' +
    Object.entries(byLinter).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + ' ' + v).join(', ') + '). First: ' +
    first.file + ':' + first.line + ' ' + first.linter + ': ' + first.text.split('\n').pop().slice(0, 200);
  if (typecheck) reason += '. ' + typecheck + ' typecheck issue' + (typecheck === 1 ? ' means' : 's mean') + ' a package does not compile or a dependency is missing, so the other linters skipped it';
} else {
  status = 'pass';
  reason = 'golangci-lint found no' + (since ? ' new' : '') + ' issues' + since + ' in ' + where + ' (' + linters.size + ' linters)';
}
const out = {
  status,
  outcome: error ? 'error' : issues.length ? 'failed' : 'passed',
  stageId: 'go-lint',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Number(env.TOTAL_MS) || 0,
  reason,
  version: env.GL_VERSION,
  go_version: env.GO_VERSION || undefined,
  dirs: runs.map((r) => ({ dir: r.dir, config: r.config ? rel(path.resolve(r.config)) : 'none found', exit_code: r.exit })),
  config_setting: env.CONFIG || undefined,
  issues_scope: env.ISSUES,
  compare_branch: env.BASE || undefined,
  extra_args: env.EXTRA || undefined,
  linters: [...linters].sort(),
  issues_count: issues.length,
  by_linter: byLinter,
  findings: issues.slice(0, 50),
  error,
  artifacts: [
    { path: '.har/artifacts/go-lint', kind: 'directory' },
    { path: '.har/artifacts/go-lint/report.json', kind: 'report' },
    { path: '.har/artifacts/go-lint/golangci-lint.log', kind: 'log' }
  ]
};
fs.writeFileSync(path.join(env.ARTIFACT_DIR, 'report.json'), JSON.stringify({ ...out, findings: issues }, null, 2) + '\n');
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exit(status === 'pass' ? 0 : 1);
"
  exit $?
}

# ── Settings ──────────────────────────────────────────────────────────────────
case "$GL_VERSION" in
  2.*) ;;
  *) result error "HARNESS_GOLANGCI_LINT_VERSION must be a golangci-lint v2 release such as $PINNED_VERSION (got '${HARNESS_GOLANGCI_LINT_VERSION:-}'). golangci-lint v1 is not supported" ;;
esac
case "$GL_VERSION" in
  *[!0-9.]*|*.|*..*) result error "HARNESS_GOLANGCI_LINT_VERSION must be a golangci-lint release such as $PINNED_VERSION (got '${HARNESS_GOLANGCI_LINT_VERSION:-}')" ;;
esac
case "$ISSUES" in
  all|new) ;;
  *) result error "HARNESS_GOLANGCI_LINT_ISSUES must be all or new (got '$ISSUES')" ;;
esac
[ "${#DIR_LIST[@]}" -gt 0 ] || result error "HARNESS_GOLANGCI_LINT_DIRS is empty: name the module folders CI lints, such as . or backend"
for d in "${DIR_LIST[@]}"; do
  case "/$d/" in
    /-*|*/../*) result error "HARNESS_GOLANGCI_LINT_DIRS holds folders inside the repo, relative to its root (got '$d')" ;;
  esac
  case "$d" in /*) result error "HARNESS_GOLANGCI_LINT_DIRS holds folders relative to the repo root (got '$d')" ;; esac
done
for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "$a" in
    -c|-c=*|--config|--config=*|--no-config)
      result error "HARNESS_GOLANGCI_LINT_ARGS cannot set $a: use HARNESS_GOLANGCI_LINT_CONFIG" ;;
    -n|--new|--new=*|--new-from-*)
      result error "HARNESS_GOLANGCI_LINT_ARGS cannot set $a: use HARNESS_GOLANGCI_LINT_ISSUES=new" ;;
    --output.*|--out-format*|--path-mode*|--path-prefix*|--issues-exit-code*|--color*|--fix|--fix=*|-h|--help|--version)
      result error "HARNESS_GOLANGCI_LINT_ARGS cannot set $a: the stage sets golangci-lint's output and exit code itself, and never rewrites files" ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

for d in "${DIR_LIST[@]}"; do
  [ -d "$WORK_DIR/$d" ] || result error "HARNESS_GOLANGCI_LINT_DIRS folder '$d' not found in the work dir"
done
CONFIG_ARGS=()
if [ "$CONFIG" = none ]; then
  CONFIG_ARGS=(--no-config)
elif [ -n "$CONFIG" ]; then
  case "$CONFIG" in /*|../*|*/../*) result error "HARNESS_GOLANGCI_LINT_CONFIG must be a path inside the repo, relative to its root, or none (got '$CONFIG')" ;; esac
  [ -f "$WORK_DIR/$CONFIG" ] || result error "HARNESS_GOLANGCI_LINT_CONFIG file '$CONFIG' not found in the work dir (use a path relative to the repo root, or none)"
  CONFIG_ARGS=("--config=$WORK_DIR/$CONFIG")
fi

# New issues only: those on lines changed since the slot branched off the base branch.
BASE=""
if [ "$ISSUES" = new ]; then
  for b in "$(git -C "$WORK_DIR" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || true)" origin/main origin/master main master; do
    if [ -n "$b" ] && git -C "$WORK_DIR" rev-parse --verify --quiet "$b^{commit}" >/dev/null 2>&1; then BASE="$b"; break; fi
  done
  [ -n "$BASE" ] || result error "HARNESS_GOLANGCI_LINT_ISSUES=new needs a base branch to compare with: none of origin/HEAD, origin/main, origin/master, main or master exists"
fi

# ── Go ────────────────────────────────────────────────────────────────────────
# golangci-lint loads the packages with the go command: the Go HAR found at
# launch (GO_BIN in the slot env), else go on PATH. A GO_BIN path is used as
# is, so a Go removed since launch fails here instead of another go.
case "${GO_BIN:-}" in
  */*) GO=""; [ -x "$GO_BIN" ] && GO="$GO_BIN" ;;
  *) GO="$(command -v "${GO_BIN:-go}" 2>/dev/null || command -v go 2>/dev/null || true)" ;;
esac
[ -n "$GO" ] || result error "golangci-lint needs the Go toolchain and go was not found (GO_BIN, PATH). Install Go (https://go.dev/dl/, the version in go.mod or newer), then run har env launch $AGENT_ID again so HAR downloads the module's dependencies"
GO_VERSION="$("$GO" version 2>/dev/null | awk '{print $3}' | sed 's/^go//' || true)"

# ── Resolve golangci-lint ─────────────────────────────────────────────────────
# HARNESS_GOLANGCI_LINT_BIN or golangci-lint on PATH at the version set, else
# the release from the user cache, else download it once and check it against
# the published checksums.
gl_version() {
  "$1" version 2>/dev/null </dev/null | sed -n 's/.*has version v\{0,1\}\([0-9][0-9.]*\).*/\1/p' | head -1 || true
}

GL=""
if [ -n "$GL_BIN" ]; then
  case "$GL_BIN" in /*) ;; *) GL_BIN="$WORK_DIR/$GL_BIN" ;; esac
  [ -x "$GL_BIN" ] || result error "HARNESS_GOLANGCI_LINT_BIN $GL_BIN is not an executable file"
  found="$(gl_version "$GL_BIN")"
  [ "$found" = "$GL_VERSION" ] || result error "HARNESS_GOLANGCI_LINT_BIN is golangci-lint ${found:-of unknown version}, not $GL_VERSION (HARNESS_GOLANGCI_LINT_VERSION)"
  GL="$GL_BIN"
elif command -v golangci-lint >/dev/null 2>&1 && [ "$(gl_version "$(command -v golangci-lint)")" = "$GL_VERSION" ]; then
  GL="$(command -v golangci-lint)"
else
  if command -v golangci-lint >/dev/null 2>&1; then
    log "golangci-lint on PATH is $(gl_version "$(command -v golangci-lint)"), not $GL_VERSION: using the $GL_VERSION release instead"
  fi
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64) platform=darwin-arm64 ;;
    Darwin/x86_64) platform=darwin-amd64 ;;
    Linux/x86_64) platform=linux-amd64 ;;
    Linux/aarch64|Linux/arm64) platform=linux-arm64 ;;
    *) result error "No golangci-lint release for $(uname -s)/$(uname -m)" ;;
  esac
  GL="$CACHE_DIR/golangci-lint"
  if [ ! -x "$GL" ]; then
    base="https://github.com/golangci/golangci-lint/releases/download/v$GL_VERSION"
    name="golangci-lint-$GL_VERSION-$platform"
    log "Downloading golangci-lint $GL_VERSION ($platform, about 15 MB) to $CACHE_DIR"
    want="$(curl -fsSL --retry 2 "$base/golangci-lint-$GL_VERSION-checksums.txt" 2>/dev/null | awk -v a="$name.tar.gz" '$2 == a {print $1}')" || want=""
    [ "${#want}" = 64 ] || result error "Could not read the checksum of $name.tar.gz from $base/golangci-lint-$GL_VERSION-checksums.txt (is $GL_VERSION a golangci-lint release?)"
    mkdir -p "$CACHE_DIR"
    tmp="$(mktemp -d "$CACHE_DIR/.download.XXXXXX")"
    curl -fsSL --retry 2 -o "$tmp/$name.tar.gz" "$base/$name.tar.gz" || { rm -rf "$tmp"; result error "Could not download $base/$name.tar.gz. Check the network and HARNESS_GOLANGCI_LINT_VERSION"; }
    got="$(shasum -a 256 "$tmp/$name.tar.gz" 2>/dev/null || sha256sum "$tmp/$name.tar.gz")"
    got="${got%% *}"
    [ "$got" = "$want" ] || { rm -rf "$tmp"; result error "golangci-lint $GL_VERSION download failed its SHA-256 check (got $got, the release publishes $want)"; }
    tar -xzf "$tmp/$name.tar.gz" -C "$tmp" "$name/golangci-lint" || { rm -rf "$tmp"; result error "Could not unpack golangci-lint from $name.tar.gz"; }
    chmod +x "$tmp/$name/golangci-lint" && mv "$tmp/$name/golangci-lint" "$GL"
    rm -rf "$tmp"
  fi
fi

# ── Lint ──────────────────────────────────────────────────────────────────────
# One run per module folder. Slots lint separate work dirs, so parallel runs are fine.
START=$(now_ms)
RUNS=""
n=0
for d in "${DIR_LIST[@]}"; do
  dir="$WORK_DIR/$d"
  ARGS=(run "--output.json.path=$ARTIFACT_DIR/report-$n.json" --output.text.path=stderr --path-mode=abs --allow-parallel-runners)
  ARGS+=(${CONFIG_ARGS[@]+"${CONFIG_ARGS[@]}"})
  [ -n "$BASE" ] && ARGS+=("--new-from-merge-base=$BASE")
  ARGS+=(${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"})
  used=""
  if [ "$CONFIG" != none ]; then
    # config path prints the config golangci-lint would use on stderr, and exits 6 when there is none.
    used="$(cd "$dir" && "$GL" config path ${CONFIG_ARGS[@]+"${CONFIG_ARGS[@]}"} 2>&1 </dev/null | tail -1)" || used=""
    [ -f "$dir/$used" ] || [ -f "$used" ] || used=""
    case "$used" in /*) ;; ?*) used="$dir/$used" ;; esac
  fi
  log "golangci-lint $GL_VERSION, Go ${GO_VERSION:-unknown}, in $d${used:+ with ${used#"$WORK_DIR"/}}: golangci-lint ${ARGS[*]}"
  echo "\$ (cd $d && golangci-lint ${ARGS[*]})" >>"$LINT_LOG"
  set +e
  (
    cd "$dir"
    export PATH="$(dirname "$GO"):$PATH"
    "$GL" "${ARGS[@]}"
  ) </dev/null >>"$LINT_LOG" 2>&1
  code=$?
  set -e
  RUNS+="$d|$code|$used"$'\n'
  n=$((n + 1))
done
TOTAL_MS=$(( $(now_ms) - START ))
tail -5 "$LINT_LOG" | sed 's/^/    /' >&2 || true

result lint
