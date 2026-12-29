#!/usr/bin/env bash
# Kubescape posture check for an agent slot.
# Scans the slot's Kubernetes manifests, Helm charts and Kustomize folders with
# the frameworks or controls the repo's CI uses, and fails at the severity or
# compliance score CI fails on.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/k8s-posture.sh <agent-id>
#
# Prerequisite: kubescape on PATH (or HARNESS_KUBESCAPE_BIN) at
# HARNESS_KUBESCAPE_VERSION, or network access once: the stage then downloads
# that release into ~/.cache/har/kubescape and checks its SHA-256 against the
# release's checksums.sha256 (or HARNESS_KUBESCAPE_SHA256). Kubescape itself
# downloads the framework and control definitions it scans with.
# See: ./.har/stages/KUBESCAPE.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: k8s-posture.sh <agent-id>}}"
DEFAULT_VERSION="4.0.23"
VERSION="${HARNESS_KUBESCAPE_VERSION:-$DEFAULT_VERSION}"
VERSION="${VERSION#v}"
SHA256="${HARNESS_KUBESCAPE_SHA256:-}"
KUBESCAPE_BIN="${HARNESS_KUBESCAPE_BIN:-}"
FILES_SET="${HARNESS_KUBESCAPE_FILES:-.}"
FRAMEWORKS="${HARNESS_KUBESCAPE_FRAMEWORKS:-}"
CONTROLS="${HARNESS_KUBESCAPE_CONTROLS:-}"
SEVERITY="${HARNESS_KUBESCAPE_SEVERITY_THRESHOLD:-high}"
COMPLIANCE="${HARNESS_KUBESCAPE_COMPLIANCE_THRESHOLD:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/kubescape"
# Split like a shell does, so quotes in a CI command group words. xargs reads them.
ARGS_LINES="$(printf '%s' "${HARNESS_KUBESCAPE_ARGS:-}" | xargs printf '%s\n' 2>/dev/null)" ||
  { echo "Error: HARNESS_KUBESCAPE_ARGS has an unmatched quote (got '${HARNESS_KUBESCAPE_ARGS:-}')." >&2; exit 1; }

log() { echo "==> [k8s-posture agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_KUBESCAPE_VERSION must be a release number such as $DEFAULT_VERSION (got '${HARNESS_KUBESCAPE_VERSION:-}')."
[ -z "$SHA256" ] || [[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] ||
  die "HARNESS_KUBESCAPE_SHA256 must be the 64-character SHA-256 of the kubescape release file for this machine (got '$SHA256')."
[ -z "$FRAMEWORKS" ] || [ -z "$CONTROLS" ] ||
  die "HARNESS_KUBESCAPE_FRAMEWORKS and HARNESS_KUBESCAPE_CONTROLS are both set: CI scans one or the other, set only that one."
case "$SEVERITY" in
  low|medium|high|critical|none) ;;
  *) die "HARNESS_KUBESCAPE_SEVERITY_THRESHOLD takes low, medium, high, critical or none (got '$SEVERITY')." ;;
esac
[ -z "$COMPLIANCE" ] || [[ "$COMPLIANCE" =~ ^[0-9]+(\.[0-9]+)?$ ]] ||
  die "HARNESS_KUBESCAPE_COMPLIANCE_THRESHOLD must be a percentage such as 80 (got '$COMPLIANCE')."

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Files, expanded in the work dir as CI's shell does (unmatched globs drop) ─
FILES_LINES=""
UNMATCHED=""
set -f
for pattern in $FILES_SET; do
  case "$pattern" in
    -) die "HARNESS_KUBESCAPE_FILES entry '-' (standard input) can't be used: name the chart or manifest folder, Kubescape renders Helm charts and Kustomize folders itself." ;;
    /*|..|../*|*/../*|*/..) die "HARNESS_KUBESCAPE_FILES entry '$pattern' must be inside the repo." ;;
    *'**'*) die "HARNESS_KUBESCAPE_FILES entry '$pattern' uses **, which the stage's shell (bash 3.2) does not expand: name the folder instead, Kubescape scans folders recursively." ;;
  esac
  set +f
  matched=0
  while IFS= read -r m; do
    if [ -n "$m" ]; then FILES_LINES="$FILES_LINES$m"$'\n'; matched=1; fi
  done < <(cd "$WORK_DIR" && shopt -s nullglob && for f in $pattern; do [ -e "$f" ] && printf '%s\n' "$f"; done)
  set -f
  if [ "$matched" = 0 ]; then UNMATCHED="$UNMATCHED$pattern"$'\n'; fi
done
set +f

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/k8s-posture"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/kubescape.log"
FULL_REPORT="$ARTIFACT_DIR/kubescape.json"
rm -f "$REPORT_PATH" "$RUN_LOG" "$FULL_REPORT"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" FULL_REPORT="$FULL_REPORT" \
VERSION="$VERSION" VERSION_SET="${HARNESS_KUBESCAPE_VERSION:-}" SHA256="$SHA256" KUBESCAPE_BIN="$KUBESCAPE_BIN" CACHE_DIR="$CACHE_DIR" \
FILES_LINES="$FILES_LINES" UNMATCHED="$UNMATCHED" FRAMEWORKS="$FRAMEWORKS" CONTROLS="$CONTROLS" \
SEVERITY="$SEVERITY" COMPLIANCE="$COMPLIANCE" ARGS_LINES="$ARGS_LINES" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const env = process.env;
const log = (m) => process.stderr.write(`==> [k8s-posture agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const version = env.VERSION;
const versionFrom = env.VERSION_SET ? 'HARNESS_KUBESCAPE_VERSION' : 'default';
const args = (env.ARGS_LINES || '').split('\n').filter(Boolean);
const files = (env.FILES_LINES || '').split('\n').filter(Boolean);
const unmatched = (env.UNMATCHED || '').split('\n').filter(Boolean);
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'k8s-posture', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/k8s-posture', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, version, version_from: versionFrom, ...extra }); process.exit(1); };
const run = (cmd, a, opts = {}) => spawnSync(cmd, a, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 << 20, ...opts });

const refused = /^(--format|--output|--severity-threshold|--compliance-threshold|--keep-local|--account|--access-key|--server|--notify|--otel-endpoint|--kubeconfig|--kube-context|--kube-contexts|--fleet-config|--fleet-report|--encrypt|--hide)(=|$)|^-[fo]/;
for (const a of args) {
  if (refused.test(a)) {
    fail(`HARNESS_KUBESCAPE_ARGS cannot set ${a}: the stage sets the output itself, the thresholds go in HARNESS_KUBESCAPE_SEVERITY_THRESHOLD and HARNESS_KUBESCAPE_COMPLIANCE_THRESHOLD, results stay on this machine, and only files are scanned`);
  }
}

// ── kubescape binary at the CI version ───────────────────────────────────────
const versionOf = (cmd) => {
  const r = run(cmd, ['version'], { timeout: 60000 });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  const m = /current version is:?\s*v?(\d+\.\d+\.\d+)\b/i.exec(out);
  if (r.status === 0 && m) return m[1];
  if (!(r.error && r.error.code === 'ENOENT' && cmd === 'kubescape' && !env.KUBESCAPE_BIN)) {
    log(`${cmd} version failed: ${(r.error ? r.error.message : out || `exit ${r.status}`).slice(0, 300)}`);
  }
  return '';
};
let bin = '';
let binFrom = '';
for (const c of env.KUBESCAPE_BIN ? [env.KUBESCAPE_BIN] : ['kubescape']) {
  const v = versionOf(c);
  if (v && v !== version) log(`${c} is kubescape ${v}, not ${version} (${versionFrom}): using the release download`);
  if (v === version) { bin = c; binFrom = c === 'kubescape' ? 'PATH' : 'HARNESS_KUBESCAPE_BIN'; }
}
if (!bin) {
  const plat = { 'darwin/arm64': 'darwin_arm64', 'darwin/x64': 'darwin_amd64', 'linux/x64': 'linux_amd64', 'linux/arm64': 'linux_arm64' }[`${process.platform}/${process.arch}`];
  if (!plat) fail(`no kubescape release file for ${process.platform}/${process.arch}: install kubescape ${version} and set HARNESS_KUBESCAPE_BIN`);
  const name = `kubescape_${version}_${plat}`;
  const dir = path.join(env.CACHE_DIR, version);
  bin = path.join(dir, 'kubescape');
  binFrom = 'download';
  const rel = `https://github.com/kubescape/kubescape/releases/download/v${version}`;
  if (!fs.existsSync(bin)) {
    // The SHA-256 the release's checksums.sha256 lists for the file, unless the
    // repo pins one. Release download URLs, unlike the GitHub API, have no rate limit.
    let want = env.SHA256;
    if (!want) {
      const sums = run('curl', ['-fsSL', '--retry', '2', `${rel}/checksums.sha256`], { cwd: undefined });
      if (sums.status !== 0) {
        fail(`could not read kubescape release v${version} from GitHub (is it a release, and is the network up?). Or install kubescape ${version} and set HARNESS_KUBESCAPE_BIN`);
      }
      const line = (sums.stdout || '').split('\n').find((l) => l.trim().split(/\s+/)[1] === name);
      want = line ? line.trim().split(/\s+/)[0] : '';
      if (!/^[0-9a-f]{64}$/.test(want)) fail(`kubescape v${version}'s checksums.sha256 lists no ${name}: set HARNESS_KUBESCAPE_SHA256 to the file's checksum`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.download.${process.pid}`);
    log(`Downloading kubescape ${version} (${name}) into ${dir} (once)`);
    const d = run('curl', ['-fsSL', '--retry', '2', '-o', tmp, `${rel}/${name}`], { cwd: undefined });
    if (d.status !== 0) {
      fs.rmSync(tmp, { force: true });
      fail(env.SHA256 ? `could not read kubescape release v${version} from GitHub (${rel}/${name}). Or install kubescape ${version} and set HARNESS_KUBESCAPE_BIN` : `could not download ${rel}/${name}`);
    }
    const got = crypto.createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
    if (got !== want) {
      fs.rmSync(tmp, { force: true });
      fail(`kubescape ${version} download failed its SHA-256 check (got ${got}, ${env.SHA256 ? 'HARNESS_KUBESCAPE_SHA256 is' : 'checksums.sha256 lists'} ${want})`);
    }
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, bin);
  } else if (env.SHA256) {
    const got = crypto.createHash('sha256').update(fs.readFileSync(bin)).digest('hex');
    if (got !== env.SHA256) fail(`${bin} does not match HARNESS_KUBESCAPE_SHA256 (it is ${got}): check the pin against the repo's CI, or delete ${dir} to download again`);
  }
  const v = versionOf(bin);
  if (v !== version) fail(`${bin} reports kubescape '${v}', not ${version}: delete ${dir} and re-run`);
}

const scope = env.CONTROLS ? ['control', env.CONTROLS.split(/\s+/).filter(Boolean).join(',')]
  : ['framework', ...(env.FRAMEWORKS ? env.FRAMEWORKS.split(/\s+/).filter(Boolean) : ['all'])];
const base = {
  version, version_from: versionFrom, binary: binFrom,
  frameworks: scope[0] === 'framework' ? scope.slice(1).join(' ') : undefined,
  controls: scope[0] === 'control' ? scope[1] : undefined,
  files, severity_threshold: env.SEVERITY, compliance_threshold: env.COMPLIANCE ? Number(env.COMPLIANCE) : undefined,
};
const notes = [];
if (unmatched.length) notes.push(`no file matches ${unmatched.join(', ')}`);
// Kubescape scans on without an exceptions or controls-config file it can't
// find, so say so rather than let a typo widen what fails.
args.forEach((a, i) => {
  const m = /^--(exceptions|controls-config)(?:=(.*))?$/.exec(a);
  const f = m && (m[2] !== undefined ? m[2] : args[i + 1]);
  if (f && !fs.existsSync(path.resolve(env.WORK_DIR, f))) notes.push(`--${m[1]} ${f} not found in the work dir: Kubescape scans without it`);
});
if (!files.length) {
  summary({ status: 'pass', ...base, total_ms: Date.now() - start, note: [...notes, 'nothing to scan'].join('; ') });
  process.exit(0);
}

// ── kubescape scan ───────────────────────────────────────────────────────────
// Exit 0: under every threshold. 1: a threshold crossed (the report is written),
// or an error (no report).
const a = ['scan', ...scope, ...files, '--format', 'json', '--output', env.FULL_REPORT, '--keep-local',
  ...(env.SEVERITY !== 'none' ? ['--severity-threshold', env.SEVERITY] : []),
  ...(env.COMPLIANCE ? ['--compliance-threshold', env.COMPLIANCE] : []), ...args];
log(`kubescape ${a.join(' ').split(env.FULL_REPORT).join('.har/artifacts/k8s-posture/kubescape.json')}`);
const r = run(bin, a, { env: { ...process.env, KS_CLIENT: 'har' } });
fs.writeFileSync(env.RUN_LOG, `$ kubescape ${a.join(' ')}\n(exit ${r.status})\n${r.stderr || ''}${r.stdout || ''}`);
const errLine = ((r.stderr || '') + (r.stdout || '')).split('\n').map((l) => l.trim()).filter((l) => /^Error:/.test(l)).pop() || '';
let rep = null;
try { rep = JSON.parse(fs.readFileSync(env.FULL_REPORT, 'utf8')); } catch { /* no report */ }
if (![0, 1].includes(r.status) || !rep || !rep.summaryDetails) {
  const why = errLine || (r.error ? String(r.error) : '') || ((r.stderr || '').trim().split('\n').pop() || '');
  fail(`kubescape exited ${r.status} without a report${why ? ': ' + why.replace(/^Error:\s*/, '').slice(0, 400) : ''}, see .har/artifacts/k8s-posture/kubescape.log`, base);
}

const sd = rep.summaryDetails;
const controls = sd.controls || {};
const stat = (c) => (c.statusInfo && c.statusInfo.status) || (typeof c.status === 'string' ? c.status : c.status && c.status.status);
const resources = new Map((rep.resources || []).map((x) => {
  const src = x.source || {};
  const file = src.path ? path.relative(env.WORK_DIR, path.join(src.path, src.relativePath || '')) : (src.relativePath || undefined);
  const id = String(x.resourceID || '').split('/');
  return [x.resourceID, { resource: id.slice(-2).join('/'), file }];
}));
const failedRes = {};
for (const res of rep.results || []) {
  for (const c of res.controls || []) {
    const s = (c.status && c.status.status) || c.status;
    if (s !== 'failed') continue;
    (failedRes[c.controlID] = failedRes[c.controlID] || []).push(resources.get(res.resourceID) || { resource: res.resourceID });
  }
}
const sevOrder = { Critical: 0, High: 1, Medium: 2, Low: 3 };
const failed = Object.entries(controls).filter(([, c]) => stat(c) === 'failed')
  .map(([id, c]) => ({ id, name: c.name, severity: c.severity || '', failed_resources: (c.ResourceCounters || {}).failedResources,
    resources: (failedRes[id] || []).slice(0, 5) }))
  .sort((x, y) => (sevOrder[x.severity] ?? 9) - (sevOrder[y.severity] ?? 9) || x.id.localeCompare(y.id));
const bySev = {};
for (const f of failed) { const k = f.severity.toLowerCase() || 'unknown'; bySev[k] = (bySev[k] || 0) + 1; }
const frameworkScores = Object.fromEntries((sd.frameworks || []).map((f) => [f.name, Math.round((f.complianceScore ?? 0) * 100) / 100]));
const score = Math.round((sd.complianceScore ?? 0) * 100) / 100;
fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ compliance_score: score, framework_scores: frameworkScores, failed_controls: failed }, null, 2) + '\n');
const reasonOf = () => {
  const why = [];
  if (/severity threshold/i.test(errLine)) {
    const at = failed.filter((f) => (sevOrder[f.severity] ?? 9) <= ({ critical: 0, high: 1, medium: 2, low: 3 })[env.SEVERITY]).length;
    why.push(`${at} failed control${at === 1 ? '' : 's'} at ${env.SEVERITY} severity or above`);
  }
  if (/compliance-score is below/i.test(errLine)) why.push(`compliance score ${score} below ${env.COMPLIANCE}`);
  return why.length ? why.join(', ') : (errLine.replace(/^Error:\s*/, '') || 'kubescape exited 1');
};
summary({
  status: r.status === 1 ? 'fail' : 'pass',
  ...base,
  options: args.length ? args : undefined,
  total_ms: Date.now() - start,
  compliance_score: score,
  framework_scores: frameworkScores,
  failed_controls_count: failed.length,
  failed_by_severity: bySev,
  reason: r.status === 1 ? reasonOf() : undefined,
  failed_controls: failed.length ? failed.slice(0, 50) : undefined,
  note: notes.length ? notes.join('; ') : undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "k8s-posture failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
