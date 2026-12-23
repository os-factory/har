#!/usr/bin/env bash
# Checkov infrastructure-as-code misconfiguration scan for an agent slot.
# Scans the agent work dir offline (Terraform, CloudFormation, Kubernetes, Helm,
# Dockerfile, GitHub Actions by default) and writes a JSON findings report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/iac-scan.sh <agent-id>
#
# Prerequisite: checkov on PATH at HARNESS_CHECKOV_VERSION (pipx install
# checkov==<version>), or Docker (the stage runs the official
# bridgecrew/checkov image at that version with no network).
# Every failed check fails the stage, and so does a file, chart or
# kustomization Checkov could not scan. Accept known findings with
# "#checkov:skip=<id>:<reason>" comments or in the Checkov config (skip-check,
# soft-fail-on, skip-path, baseline). Settings that copy the repo's CI live in
# .har/harness.env (HARNESS_CHECKOV_*). No Prisma Cloud / Bridgecrew API key is
# used and update checks are off.
# See: ./.har/stages/CHECKOV.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: iac-scan.sh <agent-id>}}"
DEFAULT_VERSION="3.4.15"
CHECKOV_VERSION="${HARNESS_CHECKOV_VERSION:-$DEFAULT_VERSION}"
CHECKOV_IMAGE="bridgecrew/checkov:$CHECKOV_VERSION"
CHECKOV_BIN="${HARNESS_CHECKOV_BIN:-checkov}"
CONFIG="${HARNESS_CHECKOV_CONFIG:-}"
DIRECTORY="${HARNESS_CHECKOV_DIRECTORY:-}"
FRAMEWORKS="${HARNESS_CHECKOV_FRAMEWORKS:-}"
ONLINE="${HARNESS_CHECKOV_ONLINE:-0}"
REPORT_ONLY="${HARNESS_CHECKOV_REPORT_ONLY:-0}"
MEMORY_MB="${HARNESS_CHECKOV_MEMORY_MB:-2048}"
ALLOW_UNSCANNED="${HARNESS_CHECKOV_ALLOW_UNSCANNED:-}"
read -ra EXTRA_ARGS <<<"${HARNESS_CHECKOV_ARGS:-}"

log() { echo "==> [iac-scan agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
[[ "$CHECKOV_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_CHECKOV_VERSION must be a release number such as $DEFAULT_VERSION (got '$CHECKOV_VERSION')."
{ [[ "$MEMORY_MB" =~ ^[0-9]+$ ]] && [ "$MEMORY_MB" -ge 256 ]; } ||
  die "HARNESS_CHECKOV_MEMORY_MB must be a number of megabytes, 256 or more (got '$MEMORY_MB')."
for pair in "HARNESS_CHECKOV_ONLINE=$ONLINE" "HARNESS_CHECKOV_REPORT_ONLY=$REPORT_ONLY"; do
  case "${pair#*=}" in
    0|1) ;;
    *) die "${pair%%=*} must be 0 or 1 (got '${pair#*=}')." ;;
  esac
done
for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "$a" in
    -d|--directory|--directory=*|-f|--file|--file=*)
      die "HARNESS_CHECKOV_ARGS cannot set $a: put the folders or files to scan in HARNESS_CHECKOV_DIRECTORY." ;;
    --config-file|--config-file=*)
      die "HARNESS_CHECKOV_ARGS cannot set $a: use HARNESS_CHECKOV_CONFIG." ;;
    --framework|--framework=*)
      die "HARNESS_CHECKOV_ARGS cannot set $a: use HARNESS_CHECKOV_FRAMEWORKS." ;;
    --download-external-modules|--download-external-modules=*)
      die "HARNESS_CHECKOV_ARGS cannot set $a: set HARNESS_CHECKOV_ONLINE=1 to let Checkov download modules and charts." ;;
    --soft-fail)
      die "HARNESS_CHECKOV_ARGS cannot set $a: use HARNESS_CHECKOV_REPORT_ONLY=1." ;;
    --external-modules-download-path|--external-modules-download-path=*)
      die "HARNESS_CHECKOV_ARGS cannot set $a: the stage keeps downloaded modules outside the repo." ;;
    --bc-api-key|--bc-api-key=*|--prisma-api-url|--prisma-api-url=*|--external-checks-git|--external-checks-git=*)
      die "HARNESS_CHECKOV_ARGS cannot set $a: the stage runs without the Prisma Cloud platform or remote checks." ;;
    -o|--output|--output=*|--output-file-path|--output-file-path=*|--quiet|--compact|--create-baseline|--list|-l|-v|--version|-h|--help)
      die "HARNESS_CHECKOV_ARGS cannot set $a: the stage sets the output, report and exit code itself." ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

if [ -n "$CONFIG" ] && [ ! -f "$WORK_DIR/$CONFIG" ]; then
  die "HARNESS_CHECKOV_CONFIG file '$CONFIG' not found in $WORK_DIR (use a path relative to the repo root)."
fi
for d in $DIRECTORY; do
  [ -e "$WORK_DIR/$d" ] || die "HARNESS_CHECKOV_DIRECTORY entry '$d' not found in $WORK_DIR (use paths relative to the repo root)."
done

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/iac-scan"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/checkov.log"
CHECKOV_HOME="$ARTIFACT_DIR/home"
MODULES_DIR="$ARTIFACT_DIR/modules"
CONFIG_COPY="$ARTIFACT_DIR/checkov-config.yaml"
rm -rf "$REPORT_PATH" "$SCAN_LOG" "$CHECKOV_HOME" "$MODULES_DIR" "$CONFIG_COPY"

# ── Pick the runner ───────────────────────────────────────────────────────────
# The installed checkov is used only at the version set; otherwise Docker.
RUNNER=""
NATIVE_VERSION=""
if command -v "$CHECKOV_BIN" >/dev/null 2>&1; then
  NATIVE_VERSION="$("$CHECKOV_BIN" --version 2>/dev/null </dev/null | tail -1 || true)"
  if [ "$NATIVE_VERSION" = "$CHECKOV_VERSION" ]; then
    RUNNER=native
  else
    log "installed $CHECKOV_BIN is ${NATIVE_VERSION:-unknown}, not $CHECKOV_VERSION: using Docker"
  fi
fi
if [ -z "$RUNNER" ] && command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNNER=docker
fi
if [ -z "$RUNNER" ]; then
  if [ -n "$NATIVE_VERSION" ]; then
    echo "Error: $CHECKOV_BIN is version $NATIVE_VERSION, HARNESS_CHECKOV_VERSION is $CHECKOV_VERSION, and Docker is not running." >&2
  else
    echo "Error: $CHECKOV_BIN not found on PATH and Docker is not running." >&2
  fi
  echo "  Start Docker (the stage then runs ${CHECKOV_IMAGE})" >&2
  echo "  Or install it: pipx install checkov==$CHECKOV_VERSION (or pip install checkov==$CHECKOV_VERSION)" >&2
  echo "  (see https://www.checkov.io/2.Basics/Installing%20Checkov.html)" >&2
  echo "  Then re-run: ./.har/stages/iac-scan.sh ${AGENT_ID}" >&2
  exit 1
fi

# A native checkov gets a HOME of its own, so ~/.checkov.yaml and a saved
# Bridgecrew key in ~/.bridgecrew never change the result. A pip --user install
# still needs its packages from the real HOME, so keep its user base.
USER_BASE=""
if [ "$RUNNER" = native ]; then
  mkdir -p "$CHECKOV_HOME"
  PY="$(sed -n '1s/^#![[:space:]]*//p' "$(command -v "$CHECKOV_BIN")" 2>/dev/null || true)"
  case "$PY" in
    *python*)
      # shellcheck disable=SC2086 # the shebang may be "/usr/bin/env python3"
      USER_BASE="$($PY -c 'import site; print(site.getuserbase())' </dev/null 2>/dev/null || true)"
      ;;
  esac
fi

# ── Scan and report ───────────────────────────────────────────────────────────
# checkov exit codes: 0 (no failed checks, or all soft-failed), 1 (failed
# checks), 2 (crash or bad arguments, such as a broken config file).
MODE=offline
[ "$ONLINE" = 1 ] && MODE=online
log "checkov $CHECKOV_VERSION ($RUNNER, $MODE) on $WORK_DIR"

REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" \
RUNNER="$RUNNER" CHECKOV_BIN="$CHECKOV_BIN" CHECKOV_IMAGE="$CHECKOV_IMAGE" CHECKOV_VERSION="$CHECKOV_VERSION" \
CHECKOV_HOME="$CHECKOV_HOME" MODULES_DIR="$MODULES_DIR" CONFIG_COPY="$CONFIG_COPY" ALLOW_UNSCANNED="$ALLOW_UNSCANNED" USER_BASE="$USER_BASE" CONFIG="$CONFIG" DIRECTORY="$DIRECTORY" \
FRAMEWORKS="$FRAMEWORKS" ONLINE="$ONLINE" REPORT_ONLY="$REPORT_ONLY" MEMORY_MB="$MEMORY_MB" \
EXTRA_ARGS="${EXTRA_ARGS[*]+"${EXTRA_ARGS[*]}"}" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const env = process.env;
const start = Date.now();
const DEFAULT_FRAMEWORKS = ['terraform', 'cloudformation', 'kubernetes', 'helm', 'dockerfile', 'github_actions'];
const online = env.ONLINE === '1';
const extraArgs = env.EXTRA_ARGS ? env.EXTRA_ARGS.split(' ') : [];

// The config in use: HARNESS_CHECKOV_CONFIG, else .checkov.yaml or .checkov.yml
// at the repo root (Checkov reads that one from its working directory).
const config = env.CONFIG || ['.checkov.yaml', '.checkov.yml'].find((f) => fs.existsSync(path.join(env.WORK_DIR, f)));
const configText = config ? fs.readFileSync(path.join(env.WORK_DIR, config), 'utf8') : '';
const configHas = (key) => new RegExp('^' + key + '\\s*:', 'm').test(configText);
// quiet: true drops the list of files Checkov could not parse from its report,
// so the stage passes a copy of the config with quiet off.
const quietCopy = configHas('quiet');
if (quietCopy) fs.writeFileSync(env.CONFIG_COPY, configText.replace(/^quiet\s*:.*$/gm, 'quiet: false'));
const configArg = quietCopy ? (env.RUNNER === 'docker' ? '/har/checkov-config.yaml' : env.CONFIG_COPY) : env.CONFIG;

// What to scan: HARNESS_CHECKOV_DIRECTORY, else the config's `directory:`,
// else the whole repo. A file entry is passed with -f, a folder with -d.
const targets = env.DIRECTORY ? env.DIRECTORY.split(/\s+/).filter(Boolean) : configHas('directory') ? [] : ['.'];
const targetArgs = targets.flatMap((t) => [fs.statSync(path.join(env.WORK_DIR, t)).isFile() ? '-f' : '-d', t]);

// Frameworks: HARNESS_CHECKOV_FRAMEWORKS, else the config's `framework:`, else
// the stage's six.
const frameworks = env.FRAMEWORKS ? env.FRAMEWORKS.split(/[\s,]+/).filter(Boolean)
  : configHas('framework') ? null : DEFAULT_FRAMEWORKS;
const args = [...targetArgs, '-o', 'json', '--skip-download',
  ...(configArg ? ['--config-file', configArg] : []),
  ...(frameworks ? ['--framework', ...frameworks] : []),
  // Online, modules Checkov downloads go under the artifacts, never into the repo.
  ...(online ? ['--external-modules-download-path', env.RUNNER === 'docker' ? '/modules' : env.MODULES_DIR]
    : ['--download-external-modules', 'false']),
  ...extraArgs];

// Offline: no platform mapping or update check, no GitHub/GitLab/Bitbucket API
// calls, no API key. Docker runs with no network; a native checkov gets a
// proxy that refuses every connection, so helm and kustomize cannot fetch
// remote dependencies while charts that ship theirs still render.
const always = {
  BC_SKIP_MAPPING: 'TRUE',
  CKV_SKIP_PACKAGE_UPDATE_CHECK: 'true',
  CKV_GITHUB_CONFIG_FETCH_DATA: 'false',
  CKV_GITLAB_CONFIG_FETCH_DATA: 'false',
  CKV_BITBUCKET_CONFIG_FETCH_DATA: 'false',
  ANSI_COLORS_DISABLED: '1',
};
const deadProxy = 'http://127.0.0.1:9';
const nativeOffline = { HTTP_PROXY: deadProxy, HTTPS_PROXY: deadProxy, ALL_PROXY: deadProxy,
  http_proxy: deadProxy, https_proxy: deadProxy, all_proxy: deadProxy, NO_PROXY: '', no_proxy: '' };

function result(out) {
  process.stdout.write(JSON.stringify({ stageId: 'iac-scan', kind: 'test', agent_id: Number(env.AGENT_ID),
    total_ms: Date.now() - start, runner: env.RUNNER, version: env.CHECKOV_VERSION, offline: !online, ...out,
    artifacts: [{ path: '.har/artifacts/iac-scan', kind: 'directory' }] }, null, 2) + '\n');
  process.exitCode = out.status === 'pass' ? 0 : 1;
}

// A native checkov silently drops helm and kustomize when their tools are
// missing, so check first when the repo has charts or kustomizations.
const which = (bin) => spawnSync('sh', ['-c', 'command -v "$1"', 'sh', bin]).status === 0;
const gitFiles = spawnSync('git', ['-C', env.WORK_DIR, 'ls-files', '-co', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  .stdout.split('\n');
const inScope = (f) => targets.length === 0 || targets.some((t) => t === '.' || f === t || f.startsWith(t.replace(/\/$/, '') + '/'));
const wants = (fw) => !frameworks || frameworks.includes(fw) || frameworks.includes('all');
const missing = [];
if (env.RUNNER === 'native') {
  if (wants('helm') && !which('helm') && gitFiles.some((f) => /(^|\/)Chart\.yaml$/.test(f) && inScope(f))) missing.push('helm (for the Helm charts)');
  if (wants('kustomize') && !which('kubectl') && !which('kustomize') && gitFiles.some((f) => /(^|\/)kustomization\.ya?ml$/.test(f) && inScope(f))) {
    missing.push('kubectl or kustomize (for the kustomizations)');
  }
}
if (missing.length) {
  result({ status: 'error', error: 'Checkov needs ' + missing.join(' and ') + ' on PATH, or it skips them without saying so. ' +
    'Install them, stop using the local checkov so the stage runs the Docker image (which has them), or leave that framework out of HARNESS_CHECKOV_FRAMEWORKS' });
} else {
  scan();
}

function scan() {
let cmd;
let cmdArgs;
const childEnv = { ...process.env, ...always };
for (const k of ['BC_API_KEY', 'PRISMA_API_URL', 'BC_API_URL']) delete childEnv[k];
if (env.RUNNER === 'native') {
  Object.assign(childEnv, { HOME: env.CHECKOV_HOME, XDG_CACHE_HOME: path.join(env.CHECKOV_HOME, '.cache') }, online ? {} : nativeOffline);
  if (env.USER_BASE && !process.env.PYTHONUSERBASE) childEnv.PYTHONUSERBASE = env.USER_BASE;
  [cmd, cmdArgs] = [env.CHECKOV_BIN, args];
} else {
  const envArgs = Object.entries(always).flatMap(([k, v]) => ['-e', k + '=' + v]);
  if (online) fs.mkdirSync(env.MODULES_DIR, { recursive: true });
  [cmd, cmdArgs] = ['docker', ['run', '--rm', ...(online ? [] : ['--network', 'none']),
    '--user', process.getuid() + ':' + process.getgid(), '-e', 'HOME=/tmp',
    '--memory', env.MEMORY_MB + 'm', '--memory-swap', env.MEMORY_MB + 'm', '--cpus', '2',
    '--mount', 'type=bind,src=' + env.WORK_DIR + ',dst=/mnt,readonly', '-w', '/mnt',
    ...(online ? ['--mount', 'type=bind,src=' + env.MODULES_DIR + ',dst=/modules'] : []),
    ...(quietCopy ? ['--mount', 'type=bind,src=' + env.CONFIG_COPY + ',dst=/har/checkov-config.yaml,readonly'] : []),
    ...envArgs, '--entrypoint', 'checkov', env.CHECKOV_IMAGE, ...args]];
}
const r = spawnSync(cmd, cmdArgs, {
  cwd: env.WORK_DIR, env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 * 1024,
});
const code = r.status === null ? 127 : r.status;
const stderr = r.stderr || '';
fs.writeFileSync(env.SCAN_LOG, stderr + (r.error ? String(r.error) + '\n' : ''));

let raw = null;
let error;
if (env.RUNNER === 'docker' && code === 137) {
  error = 'checkov ran out of memory (' + env.MEMORY_MB + ' MB): raise HARNESS_CHECKOV_MEMORY_MB, or scan less with HARNESS_CHECKOV_DIRECTORY';
} else if (code === 0 || code === 1) {
  try { raw = JSON.parse(r.stdout); } catch { /* not JSON: tool error */ }
  if (raw === null || typeof raw !== 'object') { raw = null; error = 'checkov printed no JSON report (exit ' + code + '), see .har/artifacts/iac-scan/checkov.log'; }
} else {
  const lines = (stderr || String(r.error || '')).split('\n').filter((l) => /error/i.test(l)).slice(0, 3);
  error = 'checkov failed (exit ' + code + ')' + (lines.length ? ': ' + lines.join(' ').replace(/\s+/g, ' ').trim() : '') +
    ', see .har/artifacts/iac-scan/checkov.log';
}
if (raw) fs.writeFileSync(env.REPORT_PATH, JSON.stringify(raw, null, 2) + '\n');

// One object per framework, an array for several, a bare summary for none.
const reports = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((x) => x && x.results);
const sum = (k) => reports.reduce((n, x) => n + ((x.summary && x.summary[k]) || 0), 0);
// Paths relative to the repo: Docker reports /mnt/..., a native checkov
// absolute paths for files it could not parse.
const roots = [...new Set([env.WORK_DIR, fs.realpathSync(env.WORK_DIR), '/mnt'])].map((d) => d.replace(/\/$/, '') + '/');
const clean = (f) => {
  const s = String(f || '');
  const root = roots.find((d) => s.startsWith(d));
  return (root ? s.slice(root.length) : s).replace(/^\.?\//, '');
};
const findings = reports.flatMap((x) => (x.results.failed_checks || []).map((c) => ({
  rule: c.check_id,
  framework: x.check_type,
  file: clean(c.repo_file_path || c.file_path),
  line: Array.isArray(c.file_line_range) ? c.file_line_range[0] : undefined,
  resource: c.resource,
  message: c.check_name,
})));
const byFramework = {};
for (const x of reports) byFramework[x.check_type] = (x.results.failed_checks || []).length;

// What Checkov did not scan: files it could not parse (it still exits 0), and
// Helm charts or kustomizations it skipped (only a warning in its log).
const notScanned = [...new Set(reports.flatMap((x) => x.results.parsing_errors || []).map(clean))]
  .map((f) => ({ path: f, reason: 'Checkov could not parse it' }));
const unnamed = sum('parsing_errors') - notScanned.length;
if (unnamed > 0) notScanned.push({ path: unnamed + ' file(s) Checkov did not name', reason: 'Checkov could not parse them' });
const skipPatterns = [
  [/Skipping helm template for (\S+): (\d+) dependency repo/, (m) => m[2] + ' chart dependencies would have to be downloaded'],
  [/Failed processing helm chart .*? at dir: (\S+)\. Working dir: \S+\. Failure details: (.*)/, (m) => 'helm template failed: ' + m[2].trim().slice(0, 120)],
  [/Skipping kustomize build for (\S+): (\d+) remote reference/, (m) => m[2] + ' remote references would have to be downloaded'],
  [/Error building Kustomize output at dir: (\S+?)\.?$/, () => 'kustomize build failed'],
  [/Failed to download module (\S+)/, () => 'Terraform module download failed'],
];
for (const line of stderr.split('\n')) {
  for (const [re, why] of skipPatterns) {
    const m = line.match(re);
    if (m) notScanned.push({ path: clean(m[1]), reason: why(m) });
  }
}
// Offline, Checkov loads only local modules and logs nothing about the rest, so
// read the module blocks of the Terraform files it scanned and report each one
// whose source is not a local path.
// ponytail: a file Checkov reported no result for is not read (one holding only
// external modules, with CKV_TF_1 and CKV_TF_2 skipped); walk the scanned
// directories instead if that case shows up.
if (!online) {
  const tfFiles = new Set(reports.filter((x) => x.check_type === 'terraform')
    .flatMap((x) => ['passed_checks', 'failed_checks', 'skipped_checks'].flatMap((k) => x.results[k] || []))
    .map((c) => clean(c.file_abs_path || c.file_path)));
  for (const f of tfFiles) {
    let text;
    try { text = fs.readFileSync(path.join(env.WORK_DIR, f), 'utf8'); } catch { continue; }
    for (const m of text.matchAll(/^[ \t]*module\s+"([^"]+)"\s*\{/gm)) {
      let depth = 0, end = m.index + m[0].length - 1;
      for (; end < text.length; end++) {
        if (text[end] === '{') depth++;
        else if (text[end] === '}' && --depth === 0) break;
      }
      const src = text.slice(m.index, end).match(/^[ \t]*source\s*=\s*"([^"]+)"/m)?.[1];
      if (src && !/^\.\.?\//.test(src)) {
        notScanned.push({ path: f, reason: 'Terraform module ' + m[1] + ' (' + src + ') is not downloaded offline' });
      }
    }
  }
}

// HARNESS_CHECKOV_ALLOW_UNSCANNED lists the ones the person accepted.
const allowed = env.ALLOW_UNSCANNED.split(/\s+/).filter(Boolean).map((a) => a.replace(/\/$/, ''));
const accepted = notScanned.filter((s) => allowed.includes(s.path));
const unscanned = notScanned.filter((s) => !allowed.includes(s.path));

const reportOnly = env.REPORT_ONLY === '1';
let status = error ? 'error' : code === 1 && !reportOnly ? 'fail' : 'pass';
let note;
if (!error && unscanned.length) {
  status = 'error';
  error = 'Checkov did not scan ' + unscanned.length + ' file(s), module(s), chart(s) or kustomization(s): ' +
    unscanned.slice(0, 10).map((s) => s.path + ' (' + s.reason + ')').join(', ') +
    (online || !unscanned.some((s) => /download|helm|kustomize/.test(s.reason)) ? ''
      : '. Set HARNESS_CHECKOV_ONLINE=1 only if CI downloads them (charts that ship their dependencies in charts/*.tgz scan offline)') +
    '. To accept one, list its path in HARNESS_CHECKOV_ALLOW_UNSCANNED (see .har/stages/CHECKOV.md)';
} else if (!error && reports.length === 0) {
  note = 'no infrastructure files found in ' + (targets.length ? targets.join(', ') : 'the config\'s directory') +
    ' (or every finding is in the baseline), nothing to report';
} else if (status === 'pass' && findings.length) {
  const how = [];
  if (reportOnly) how.push('HARNESS_CHECKOV_REPORT_ONLY=1');
  for (const k of ['soft-fail', 'soft-fail-on', 'hard-fail-on']) {
    if (config && configHas(k)) how.push(k + ' in ' + config);
    if (extraArgs.includes('--' + k)) how.push('--' + k + ' in HARNESS_CHECKOV_ARGS');
  }
  note = findings.length + ' failed check(s) do not fail the stage (' + (how.join(', ') || 'Checkov exited 0') + ')';
}

result({
  status,
  config: config || undefined,
  directory: targets.length ? targets : 'from ' + config,
  frameworks: frameworks || 'from ' + config,
  extra_args: extraArgs.length ? extraArgs : undefined,
  report_only: reportOnly || undefined,
  passed_count: sum('passed'),
  failed_count: findings.length,
  skipped_count: sum('skipped'),
  failed_by_framework: byFramework,
  not_scanned: unscanned.length ? unscanned.slice(0, 50) : undefined,
  accepted_not_scanned: accepted.length ? accepted : undefined,
  findings: findings.slice(0, 50),
  note: [note, accepted.length && accepted.length + ' unscanned path(s) accepted by HARNESS_CHECKOV_ALLOW_UNSCANNED']
    .filter(Boolean).join('; ') || undefined,
  error,
});
}
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "iac-scan failed, see $REPORT_PATH and $SCAN_LOG"
  tail -5 "$SCAN_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
