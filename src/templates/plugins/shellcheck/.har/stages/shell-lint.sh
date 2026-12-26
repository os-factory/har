#!/usr/bin/env bash
# ShellCheck lint for an agent slot.
# Lints every shell script in the agent work dir (tracked and new files,
# .gitignore respected) and writes a JSON findings report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/shell-lint.sh <agent-id>
#
# Prerequisite: shellcheck on PATH (brew/apt install shellcheck), or Docker
# (the stage runs the official koalaman/shellcheck image).
# Rules come from .shellcheckrc; the failure threshold from
# HARNESS_SHELLCHECK_SEVERITY in .har/harness.env (default: warning). To run it
# like the repo's CI: HARNESS_SHELLCHECK_VERSION, HARNESS_SHELLCHECK_PATHS
# (git pathspecs) and HARNESS_SHELLCHECK_ARGS (extra ShellCheck options).
# See: ./.har/stages/SHELLCHECK.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: shell-lint.sh <agent-id>}}"
SHELLCHECK_VERSION="${HARNESS_SHELLCHECK_VERSION:-0.12.0}"
SHELLCHECK_IMAGE="koalaman/shellcheck:v${SHELLCHECK_VERSION}"
SEVERITY="${HARNESS_SHELLCHECK_SEVERITY:-warning}"
SHELLCHECK_BIN="${HARNESS_SHELLCHECK_BIN:-shellcheck}"
MEMORY_MB="${HARNESS_SHELLCHECK_MEMORY_MB:-1024}"
read -ra PATHSPECS <<<"${HARNESS_SHELLCHECK_PATHS:-}"
read -ra EXTRA_ARGS <<<"${HARNESS_SHELLCHECK_ARGS:-}"

log() { echo "==> [shell-lint agent-$AGENT_ID] $*" >&2; }

# ── Preflight ─────────────────────────────────────────────────────────────────
case "$SEVERITY" in
  error|warning|info|style) ;;
  *)
    echo "Error: HARNESS_SHELLCHECK_SEVERITY must be error, warning, info or style (got '$SEVERITY')." >&2
    exit 1
    ;;
esac

if [[ ! $SHELLCHECK_VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: HARNESS_SHELLCHECK_VERSION must be a release number such as 0.12.0 (got '$SHELLCHECK_VERSION')." >&2
  exit 1
fi
if [[ ! $MEMORY_MB =~ ^[0-9]+$ ]] || [ "$MEMORY_MB" -lt 256 ]; then
  echo "Error: HARNESS_SHELLCHECK_MEMORY_MB must be a number of megabytes, 256 or more (got '$MEMORY_MB')." >&2
  exit 1
fi
for arg in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "$arg" in
    -f|-f?*|--format|--format=*|--files-from|--files-from=*)
      echo "Error: HARNESS_SHELLCHECK_ARGS cannot set the output format or the file list (got '$arg')." >&2
      echo "  Use HARNESS_SHELLCHECK_PATHS to choose files." >&2
      exit 1
      ;;
  esac
done

NATIVE_VERSION=""
if command -v "$SHELLCHECK_BIN" >/dev/null 2>&1; then
  NATIVE_VERSION="$("$SHELLCHECK_BIN" --version 2>/dev/null | awk '/^version:/ { print $2 }')" || true
fi
if [ -n "$NATIVE_VERSION" ] && [ "$NATIVE_VERSION" = "$SHELLCHECK_VERSION" ]; then
  RUNNER=native
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
  if [ -n "$NATIVE_VERSION" ]; then
    log "$SHELLCHECK_BIN is $NATIVE_VERSION, not $SHELLCHECK_VERSION: using $SHELLCHECK_IMAGE"
  fi
elif [ -n "$NATIVE_VERSION" ]; then
  echo "Error: $SHELLCHECK_BIN is ShellCheck $NATIVE_VERSION; this stage runs $SHELLCHECK_VERSION." >&2
  echo "  Install ShellCheck $SHELLCHECK_VERSION, start Docker (the stage then runs ${SHELLCHECK_IMAGE})," >&2
  echo "  or set HARNESS_SHELLCHECK_VERSION=$NATIVE_VERSION in .har/harness.env" >&2
  exit 1
else
  echo "Error: $SHELLCHECK_BIN not found on PATH and Docker is not running." >&2
  echo "  Start Docker (the stage then runs ${SHELLCHECK_IMAGE})" >&2
  echo "  Or install it: brew install shellcheck, apt-get install shellcheck," >&2
  echo "  or a release binary from https://github.com/koalaman/shellcheck/releases" >&2
  echo "  Then re-run: ./.har/stages/shell-lint.sh ${AGENT_ID}" >&2
  exit 1
fi

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/shell-lint"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
LINT_LOG="$ARTIFACT_DIR/shellcheck.log"
rm -f "$REPORT_PATH" "$LINT_LOG"

# ── Resolve agent env ─────────────────────────────────────────────────────────
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Find shell scripts ────────────────────────────────────────────────────────
# *.sh, *.bash, *.ksh, *.dash, *.bats, *.shlib, bash and sh startup files
# (.bashrc, .profile, ...), plus extensionless files whose shebang names sh,
# bash, dash, ksh or bats (zsh and fish are not supported by ShellCheck).
# HAR's own .har/ folder is skipped, and so are symlinks (as in the ludeeus
# action): the file they point to is checked when it is selected.
# HARNESS_SHELLCHECK_PATHS narrows the search to the files those git pathspecs
# match, and a file it names outright is checked whatever its extension.
SHEBANG='^#![[:space:]]*/[^[:space:]]*/(env[[:space:]]+(-S[[:space:]]+)?)?(sh|bash|dash|ksh|bats)([[:space:]]|$)'
FILES=()
while IFS= read -r -d '' file; do
  path="$WORK_DIR/$file"
  [ -f "$path" ] || continue
  case "$file" in .har/*) continue ;; esac
  named=""
  for spec in ${PATHSPECS[@]+"${PATHSPECS[@]}"}; do [ "${spec#./}" = "$file" ] && named=1; done
  if [ -n "$named" ]; then FILES+=("$file"); continue; fi
  [ -L "$path" ] && continue
  case "${file##*/}" in
    *.sh|*.bash|*.ksh|*.dash|*.bats|*.shlib) FILES+=("$file") ;;
    .bashrc|bashrc|.bash_aliases|.bash_completion|.bash_login|.bash_logout|.bash_profile|bash_profile|.profile|profile|suid_profile) FILES+=("$file") ;;
    *.*) ;;
    *)
      first=""
      IFS= read -r first <"$path" 2>/dev/null || true
      if [[ $first =~ $SHEBANG ]]; then FILES+=("$file"); fi
      ;;
  esac
done < <(git -C "$WORK_DIR" ls-files -z -co --exclude-standard -- ${PATHSPECS[@]+"${PATHSPECS[@]}"})

# ── Lint and report ───────────────────────────────────────────────────────────
# One shellcheck process per file, several at a time. A single run over many
# files slows down sharply when they source a large script that is also on the
# command line (each source re-analyses it), so files are never batched.
# Each process may use at most HARNESS_SHELLCHECK_MEMORY_MB (default 1024), and
# only as many run at once as fit in 4 GB (one when the limit is higher), so a
# run never uses more than 4 GB or the limit: ShellCheck's extended analysis
# can take 6 to 8 GB on a single large script (acme.sh, nvm.sh). Docker
# enforces the limit; natively a watchdog stops the process. A file that hits
# it fails the stage, naming the file.
# Exit codes per file: 0 (clean), 1 (findings), 2+ (bad options, unreadable
# file). Findings at or above HARNESS_SHELLCHECK_SEVERITY fail; the rest stay
# in the report.
LIST="$ARTIFACT_DIR/.files"
: >"$LIST"
for file in ${FILES[@]+"${FILES[@]}"}; do printf '%s\0' "$file" >>"$LIST"; done
if [ "${#FILES[@]}" -eq 0 ]; then
  log "No shell scripts in $WORK_DIR, nothing to lint"
else
  log "shellcheck $SHELLCHECK_VERSION ($RUNNER) on ${#FILES[@]} file(s) in $WORK_DIR, failing at $SEVERITY"
fi

LIST="$LIST" REPORT_PATH="$REPORT_PATH" LINT_LOG="$LINT_LOG" WORK_DIR="$WORK_DIR" \
AGENT_ID="$AGENT_ID" RUNNER="$RUNNER" SEVERITY="$SEVERITY" SHELLCHECK_BIN="$SHELLCHECK_BIN" \
SHELLCHECK_IMAGE="$SHELLCHECK_IMAGE" SHELLCHECK_VERSION="$SHELLCHECK_VERSION" MEMORY_MB="$MEMORY_MB" \
EXTRA_ARGS="$(printf '%s\n' ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"})" node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const env = process.env;
const RANK = { error: 0, warning: 1, info: 2, style: 3 };
const LIMIT_MB = Number(env.MEMORY_MB);
const extra = env.EXTRA_ARGS.split('\n').filter(Boolean);
const JOBS = Math.max(1, Math.floor(4096 / LIMIT_MB));
const files = fs.readFileSync(env.LIST, 'utf8').split('\0').filter(Boolean);
fs.rmSync(env.LIST, { force: true });
// Paths stay relative to the work dir so .shellcheckrc is found and report
// paths are repo-relative in both modes. The ./ prefix keeps a file named "-"
// (stdin) or "--norc.sh" from being read as anything but a file.
const command = (file) => env.RUNNER === 'native'
  ? [env.SHELLCHECK_BIN, [...extra, '-f', 'json1', './' + file]]
  : ['docker', ['run', '--rm', '--memory', LIMIT_MB + 'm', '--memory-swap', LIMIT_MB + 'm', '--cpus', '1', '-v', env.WORK_DIR + ':/mnt:ro', '-w', '/mnt', env.SHELLCHECK_IMAGE, ...extra, '-f', 'json1', './' + file]];
const running = new Map();
const watchdog = env.RUNNER === 'native' && setInterval(() => {
  if (!running.size) return;
  const ps = spawnSync('ps', ['-o', 'pid=,rss=', '-p', [...running.keys()].join(',')], { encoding: 'utf8' });
  for (const line of (ps.stdout || '').trim().split('\n')) {
    const [pid, rssKb] = line.trim().split(/\s+/).map(Number);
    const child = running.get(pid);
    if (child && rssKb > LIMIT_MB * 1024) { child.overLimit = true; child.kill('SIGKILL'); }
  }
}, 200);
const lintOne = (file) => new Promise((resolve) => {
  const [cmd, args] = command(file);
  const child = spawn(cmd, args, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  running.set(child.pid, child);
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => { running.delete(child.pid); resolve({ file, code: 127, out, err: String(e) }); });
  child.on('close', (code) => {
    running.delete(child.pid);
    // Docker's out-of-memory kill exits 137.
    resolve({ file, code, out, err, overLimit: Boolean(child.overLimit) || code === 137 });
  });
});

(async () => {
  const start = Date.now();
  const results = [];
  const jobs = Math.max(1, Math.min(JOBS, files.length));
  let next = 0;
  await Promise.all(Array.from({ length: jobs }, async () => {
    while (next < files.length) results.push(await lintOne(files[next++]));
  }));
  if (watchdog) clearInterval(watchdog);

  const comments = [];
  const failedFiles = [];
  const overLimit = [];
  let log = '';
  for (const r of results) {
    if (r.overLimit) {
      overLimit.push(r.file);
      log += r.file + ': stopped, needed more than ' + LIMIT_MB + ' MB of memory\n';
      continue;
    }
    if (r.err) log += r.err.endsWith('\n') ? r.err : r.err + '\n';
    let parsed = null;
    try { parsed = JSON.parse(r.out); } catch { /* not JSON: tool error */ }
    if (r.code > 1 || !parsed || !Array.isArray(parsed.comments)) failedFiles.push(r.file);
    else comments.push(...parsed.comments);
  }
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ comments }) + '\n');
  fs.writeFileSync(env.LINT_LOG, log);

  const findings = comments.map((c) => ({
    rule: 'SC' + c.code, level: c.level, file: String(c.file).replace(/^\/mnt\//, '').replace(/^\.\//, ''),
    line: c.line, message: c.message,
  }));
  const failing = findings.filter((f) => RANK[f.level] <= RANK[env.SEVERITY]);
  const status = failedFiles.length || overLimit.length ? 'error' : failing.length ? 'fail' : 'pass';
  const byLevel = {};
  for (const f of findings) byLevel[f.level] = (byLevel[f.level] || 0) + 1;
  const out = {
    status,
    stageId: 'shell-lint',
    kind: 'test',
    agent_id: Number(env.AGENT_ID),
    total_ms: Date.now() - start,
    runner: env.RUNNER,
    version: env.SHELLCHECK_VERSION,
    severity: env.SEVERITY,
    extra_args: extra.length ? extra : undefined,
    files_checked: files.length - overLimit.length - failedFiles.length,
    memory_limit_mb: LIMIT_MB,
    over_memory_limit: overLimit.length ? overLimit : undefined,
    findings_count: findings.length,
    failing_count: failing.length,
    by_level: byLevel,
    findings: failing.concat(findings.filter((f) => !failing.includes(f))).slice(0, 50),
    error: [
      overLimit.length && 'shellcheck needed more than ' + LIMIT_MB + ' MB of memory on ' + overLimit.join(', ')
        + ' and was stopped. To check ' + (overLimit.length > 1 ? 'them' : 'it') + ' within the limit, add'
        + ' "# shellcheck extended-analysis=false" at the top of ' + (overLimit.length > 1 ? 'those files' : 'that file')
        + ' (it skips the deeper checks there). To keep those checks, raise HARNESS_SHELLCHECK_MEMORY_MB instead.'
        + ' See .har/stages/SHELLCHECK.md',
      failedFiles.length && 'shellcheck could not check ' + failedFiles.length + ' file(s) (first: ' + failedFiles[0] + '), see .har/artifacts/shell-lint/shellcheck.log',
    ].filter(Boolean).join('; ') || undefined,
    artifacts: [{ path: '.har/artifacts/shell-lint', kind: 'directory' }],
  };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exitCode = status === 'pass' ? 0 : 1;
})();
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "shell-lint failed, see $REPORT_PATH and $LINT_LOG"
  tail -5 "$LINT_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
