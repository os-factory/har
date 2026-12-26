#!/usr/bin/env bash
# actionlint GitHub Actions workflow check for an agent slot.
# Runs actionlint on the workflows in the slot's work dir (.github/workflows,
# or the files the repo's CI names) with the repo's config file, ignore
# patterns and ShellCheck/pyflakes setup, and passes or fails on its exit code.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/workflow-lint.sh <agent-id>
#
# Offline, no account. The CLI: actionlint on PATH (or HARNESS_ACTIONLINT_BIN)
# at HARNESS_ACTIONLINT_VERSION, or the stage downloads that release once from
# GitHub into ~/.cache/har/actionlint (checked against its checksums file).
# actionlint checks run: scripts with ShellCheck and pyflakes only when they are
# installed; the JSON result says whether they ran.
# See: ./.har/stages/ACTIONLINT.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: workflow-lint.sh <agent-id>}}"
PINNED_VERSION="1.7.12"
VERSION="${HARNESS_ACTIONLINT_VERSION:-$PINNED_VERSION}"
VERSION="${VERSION#v}"
ACTIONLINT_BIN="${HARNESS_ACTIONLINT_BIN:-}"
CONFIG="${HARNESS_ACTIONLINT_CONFIG:-}"
IGNORE="${HARNESS_ACTIONLINT_IGNORE:-}"
FILES="${HARNESS_ACTIONLINT_FILES:-}"
SHELLCHECK="${HARNESS_ACTIONLINT_SHELLCHECK:-shellcheck}"
PYFLAKES="${HARNESS_ACTIONLINT_PYFLAKES:-pyflakes}"
REQUIRE="${HARNESS_ACTIONLINT_REQUIRE:-}"
REPORT_ONLY="${HARNESS_ACTIONLINT_REPORT_ONLY:-0}"
RESOLVED=0
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/actionlint/$VERSION"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/workflow-lint"
mkdir -p "$ARTIFACT_DIR"
REPORT="$ARTIFACT_DIR/actionlint.json"
LINT_LOG="$ARTIFACT_DIR/actionlint.log"
rm -f "$REPORT" "$LINT_LOG"

now_ms() { node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0; }
log() { echo "==> [workflow-lint agent-$AGENT_ID] $*" >&2; }

# Prints the stage result and exits. Args: lint|none|error [message].
# "lint" reads actionlint's exit code (0 no problems, 1 problems found,
# 2 invalid flags, 3 fatal error) and its JSON report for the counts.
result() {
  MODE="$1" MESSAGE="${2:-}" AGENT_ID="$AGENT_ID" TOTAL_MS="${TOTAL_MS:-0}" EXIT_CODE="${EXIT_CODE:-}" \
  REPORT="$REPORT" LINT_LOG="$LINT_LOG" VERSION="$VERSION" CONFIG="$CONFIG" IGNORE="$IGNORE" FILES="$FILES" \
  SHELLCHECK="$SHELLCHECK" SC_PATH="${SC_PATH:-}" SC_VERSION="${SC_VERSION:-}" SC_OPTS="${HARNESS_ACTIONLINT_SHELLCHECK_OPTS:-}" \
  RESOLVED="$RESOLVED" PYFLAKES="$PYFLAKES" PF_PATH="${PF_PATH:-}" PF_VERSION="${PF_VERSION:-}" REQUIRE="$REQUIRE" REPORT_ONLY="$REPORT_ONLY" node -e "
const fs = require('fs');
const env = process.env;
let error = env.MODE === 'error' ? env.MESSAGE : undefined;
let note = env.MODE === 'none' ? env.MESSAGE : undefined;
let problems = [];
if (env.MODE === 'lint') {
  const code = Number(env.EXIT_CODE);
  let logText = '';
  try { logText = fs.readFileSync(env.LINT_LOG, 'utf8').trim(); } catch {}
  if (code === 0 || code === 1) {
    try { problems = JSON.parse(fs.readFileSync(env.REPORT, 'utf8')); } catch { problems = null; }
    if (!Array.isArray(problems)) { problems = []; error = 'actionlint exited ' + code + ' without a JSON report. See .har/artifacts/workflow-lint/actionlint.log'; }
    else if (code === 1 && !problems.length) error = 'actionlint exited 1 but reported no problem. See .har/artifacts/workflow-lint/actionlint.log';
  } else {
    const what = code === 2 ? 'refused its flags' : code === 3 ? 'stopped with a fatal error' : 'exited ' + code;
    error = 'actionlint ' + what + (logText ? ': ' + logText.split('\n')[0].slice(0, 300) : '') + '. See .har/artifacts/workflow-lint/actionlint.log';
  }
}
const byKind = {};
for (const p of problems) byKind[p.kind] = (byKind[p.kind] || 0) + 1;
const tool = (setting, p, v) => ({ active: Boolean(p), command: setting === 'off' ? undefined : setting, path: p || undefined, version: v || undefined });
// Known once the stage has looked for them, just before actionlint runs.
const resolved = env.RESOLVED === '1';
const shellcheck = resolved ? tool(env.SHELLCHECK, env.SC_PATH, env.SC_VERSION) : undefined;
const pyflakes = resolved ? tool(env.PYFLAKES, env.PF_PATH, env.PF_VERSION) : undefined;
let status = error ? 'error' : problems.length ? 'fail' : 'pass';
if (status === 'fail' && env.REPORT_ONLY === '1') {
  status = 'pass';
  note = 'actionlint found ' + problems.length + ' problem(s), not failing the stage (HARNESS_ACTIONLINT_REPORT_ONLY=1)';
}
// ShellCheck checks run: scripts in CI on GitHub's ubuntu runners, where it is
// preinstalled: say when this run could not see what CI sees.
if (env.MODE === 'lint' && !error && shellcheck && !shellcheck.active && env.SHELLCHECK !== 'off') {
  const skipped = 'ShellCheck was not found (' + env.SHELLCHECK + '), so run: scripts were not checked with it. GitHub ubuntu runners have it, so CI may report more. Install shellcheck, or set HARNESS_ACTIONLINT_REQUIRE=shellcheck to fail without it';
  note = note ? note + '. ' + skipped : skipped;
}
// outcome tells problems found from a run that broke; report-only keeps it.
const outcome = error ? 'error' : problems.length ? 'failed' : 'passed';
const out = {
  status: status === 'error' ? 'fail' : status,
  outcome,
  stageId: 'workflow-lint',
  kind: 'test',
  agent_id: Number(env.AGENT_ID),
  total_ms: Number(env.TOTAL_MS) || 0,
  version: env.VERSION,
  settings: {
    config: env.CONFIG || undefined,
    ignore: env.IGNORE || undefined,
    files: env.FILES || undefined,
    shellcheck_opts: env.SC_OPTS || undefined,
    require: env.REQUIRE || undefined,
    report_only: env.REPORT_ONLY === '1',
  },
  shellcheck,
  pyflakes,
  exit_code: env.EXIT_CODE === '' ? undefined : Number(env.EXIT_CODE),
  errors_count: problems.length,
  by_kind: byKind,
  errors: problems.slice(0, 50).map((p) => ({ file: p.filepath, line: p.line, column: p.column, kind: p.kind, message: String(p.message).slice(0, 300) })),
  note,
  error,
  artifacts: [
    { path: '.har/artifacts/workflow-lint', kind: 'directory' },
    { path: '.har/artifacts/workflow-lint/actionlint.json', kind: 'report' },
    { path: '.har/artifacts/workflow-lint/actionlint.log', kind: 'log' }
  ]
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
process.exit(out.status === 'pass' ? 0 : 1);
"
  exit $?
}

# ── Settings ──────────────────────────────────────────────────────────────────
case "$VERSION" in
  *[!0-9.]*|.*|*.|*..*|"") result error "HARNESS_ACTIONLINT_VERSION must be an actionlint release such as $PINNED_VERSION (got '${HARNESS_ACTIONLINT_VERSION:-}')" ;;
esac
case "$REPORT_ONLY" in 0|1) ;; *) result error "HARNESS_ACTIONLINT_REPORT_ONLY must be 0 or 1 (got '$REPORT_ONLY')" ;; esac
for tool in $(printf '%s' "$REQUIRE" | tr ',' ' '); do
  case "$tool" in
    shellcheck) [ "$SHELLCHECK" != off ] || result error "HARNESS_ACTIONLINT_REQUIRE names shellcheck, but HARNESS_ACTIONLINT_SHELLCHECK=off turns it off" ;;
    pyflakes) [ "$PYFLAKES" != off ] || result error "HARNESS_ACTIONLINT_REQUIRE names pyflakes, but HARNESS_ACTIONLINT_PYFLAKES=off turns it off" ;;
    *) result error "HARNESS_ACTIONLINT_REQUIRE lists shellcheck and pyflakes, separated by commas (got '$tool')" ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
abs() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s' "$WORK_DIR/$1" ;; esac; }
if [ -n "$CONFIG" ]; then
  [ -f "$(abs "$CONFIG")" ] || result error "HARNESS_ACTIONLINT_CONFIG $(abs "$CONFIG") does not exist"
fi

# ── Workflow files ────────────────────────────────────────────────────────────
# By default actionlint finds .github/workflows itself, like a bare `actionlint`
# in CI. HARNESS_ACTIONLINT_FILES names the files or globs CI passes instead.
TARGETS=()
if [ -n "$FILES" ]; then
  set -f
  for pattern in $FILES; do
    found=0
    while IFS= read -r f; do
      [ -f "$WORK_DIR/$f" ] && TARGETS+=("$f") && found=1
    done < <(set +f; cd "$WORK_DIR" && compgen -G "$pattern" || true)
    [ "$found" = 1 ] || result error "HARNESS_ACTIONLINT_FILES pattern '$pattern' matches no file in the work dir"
  done
  set +f
else
  # actionlint checks subfolders too, and exits 3 when there is nothing to
  # check; CI would have nothing to check either.
  [ -n "$(find "$WORK_DIR/.github/workflows" -type f \( -name '*.yml' -o -name '*.yaml' \) 2>/dev/null | head -1)" ] ||
    result none "no workflow files in .github/workflows, nothing to check"
fi

# ── Resolve actionlint ────────────────────────────────────────────────────────
# HARNESS_ACTIONLINT_BIN or actionlint on PATH at the pinned version, else the
# release from the user cache, else download it once and check its SHA-256.
cli_version() { "$1" -version 2>/dev/null | head -1 | sed -n 's/^v\{0,1\}\([0-9][0-9.]*[0-9]\).*/\1/p'; }

ACTIONLINT=""
if [ -n "$ACTIONLINT_BIN" ]; then
  ACTIONLINT_BIN="$(abs "$ACTIONLINT_BIN")"
  [ -x "$ACTIONLINT_BIN" ] || result error "HARNESS_ACTIONLINT_BIN $ACTIONLINT_BIN is not an executable file"
  found="$(cli_version "$ACTIONLINT_BIN")"
  [ "$found" = "$VERSION" ] || result error "HARNESS_ACTIONLINT_BIN is actionlint ${found:-of unknown version}, not $VERSION (HARNESS_ACTIONLINT_VERSION)"
  ACTIONLINT="$ACTIONLINT_BIN"
elif command -v actionlint >/dev/null 2>&1 && [ "$(cli_version actionlint)" = "$VERSION" ]; then
  ACTIONLINT="$(command -v actionlint)"
else
  if command -v actionlint >/dev/null 2>&1; then
    log "actionlint on PATH is $(cli_version actionlint || true), not $VERSION: using the $VERSION release instead"
  fi
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64) platform=darwin_arm64 ;;
    Darwin/x86_64) platform=darwin_amd64 ;;
    Linux/x86_64) platform=linux_amd64 ;;
    Linux/aarch64|Linux/arm64) platform=linux_arm64 ;;
    *) result error "No actionlint release for $(uname -s)/$(uname -m)" ;;
  esac
  ACTIONLINT="$CACHE_DIR/actionlint"
  if [ ! -x "$ACTIONLINT" ]; then
    base="https://github.com/rhysd/actionlint/releases/download/v${VERSION}"
    asset="actionlint_${VERSION}_${platform}.tar.gz"
    log "Downloading actionlint $VERSION ($platform) to $CACHE_DIR"
    mkdir -p "$CACHE_DIR"
    tmp="$(mktemp -d "$CACHE_DIR/.download.XXXXXX")"
    fail_download() { rm -rf "$tmp"; rmdir "$CACHE_DIR" 2>/dev/null || true; result error "$1"; }
    sums="$(curl -fsSL --retry 2 "$base/actionlint_${VERSION}_checksums.txt" 2>/dev/null)" ||
      fail_download "Could not read $base/actionlint_${VERSION}_checksums.txt (is $VERSION an actionlint release?)"
    want="$(printf '%s\n' "$sums" | awk -v a="$asset" '$2 == a { print $1 }')"
    [ "${#want}" = 64 ] || fail_download "actionlint ${VERSION}'s checksums file has no SHA-256 for $asset"
    curl -fsSL --retry 2 -o "$tmp/$asset" "$base/$asset" ||
      fail_download "Could not download $base/$asset. Check the network and HARNESS_ACTIONLINT_VERSION"
    got="$(shasum -a 256 "$tmp/$asset" 2>/dev/null || sha256sum "$tmp/$asset")"
    got="${got%% *}"
    [ "$got" = "$want" ] || fail_download "actionlint $VERSION download failed its SHA-256 check (got $got, the release lists $want)"
    tar -xzf "$tmp/$asset" -C "$tmp" actionlint 2>/dev/null || fail_download "$asset has no actionlint binary"
    chmod +x "$tmp/actionlint" && mv "$tmp/actionlint" "$ACTIONLINT" && rm -rf "$tmp"
  fi
fi

# ── ShellCheck and pyflakes ───────────────────────────────────────────────────
# actionlint runs them on run: scripts when it finds them and skips them
# silently when it doesn't. The stage resolves them the same way, hands
# actionlint the path it found (or turns the check off), and reports which ran.
resolve() { # <command or path, or off>: prints the path when found
  [ "$1" = off ] && return 0
  case "$1" in
    */*) [ -x "$(abs "$1")" ] && [ ! -d "$(abs "$1")" ] && printf '%s' "$(abs "$1")" ;;
    *) command -v "$1" 2>/dev/null ;;
  esac
  return 0
}
SC_PATH="$(resolve "$SHELLCHECK")"
PF_PATH="$(resolve "$PYFLAKES")"
SC_VERSION=""
PF_VERSION=""
[ -z "$SC_PATH" ] || SC_VERSION="$("$SC_PATH" --version 2>/dev/null | awk '/^version:/ { print $2 }')" || true
[ -z "$PF_PATH" ] || PF_VERSION="$("$PF_PATH" --version 2>/dev/null | awk 'NR == 1 { print $1 }')" || true
RESOLVED=1
case ",$REQUIRE," in *,shellcheck,*)
  [ -n "$SC_PATH" ] || result error "ShellCheck is required (HARNESS_ACTIONLINT_REQUIRE) but '$SHELLCHECK' was not found. Install it (brew install shellcheck, apt-get install shellcheck) or set HARNESS_ACTIONLINT_SHELLCHECK to its path" ;;
esac
case ",$REQUIRE," in *,pyflakes,*)
  [ -n "$PF_PATH" ] || result error "pyflakes is required (HARNESS_ACTIONLINT_REQUIRE) but '$PYFLAKES' was not found. Install it (pipx install pyflakes) or set HARNESS_ACTIONLINT_PYFLAKES to its path" ;;
esac

# ── Lint ──────────────────────────────────────────────────────────────────────
# SHELLCHECK_OPTS from the caller's shell never reaches ShellCheck: only the
# repo's own HARNESS_ACTIONLINT_SHELLCHECK_OPTS, the way CI sets it.
ARGS=(-format '{{json .}}' -no-color "-shellcheck=$SC_PATH" "-pyflakes=$PF_PATH")
[ -n "$CONFIG" ] && ARGS+=("-config-file=$(abs "$CONFIG")")
[ -n "$IGNORE" ] && ARGS+=("-ignore=$IGNORE")
log "actionlint $VERSION on ${TARGETS[*]:-.github/workflows} in $WORK_DIR (shellcheck: ${SC_PATH:-off}, pyflakes: ${PF_PATH:-off})"
START=$(now_ms)
set +e
(
  cd "$WORK_DIR"
  unset SHELLCHECK_OPTS
  [ -n "${HARNESS_ACTIONLINT_SHELLCHECK_OPTS:-}" ] && export SHELLCHECK_OPTS="$HARNESS_ACTIONLINT_SHELLCHECK_OPTS"
  "$ACTIONLINT" "${ARGS[@]}" ${TARGETS[@]+"${TARGETS[@]}"}
) </dev/null >"$REPORT" 2>"$LINT_LOG"
EXIT_CODE=$?
set -e
TOTAL_MS=$(( $(now_ms) - START ))
tail -5 "$LINT_LOG" | sed 's/^/    /' >&2 || true

result lint
