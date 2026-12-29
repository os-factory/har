#!/usr/bin/env bash
# OpenGrep code scan for an agent slot.
# Runs OpenGrep on the agent work dir with the rules, options and version the
# repo's CI uses, and writes a JSON findings report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/opengrep-scan.sh <agent-id>
#
# Prerequisite: opengrep on PATH (or HARNESS_OPENGREP_BIN) at
# HARNESS_OPENGREP_VERSION, or network access once: the stage then downloads
# that release into ~/.cache/har/opengrep and checks its SHA-256 against the one
# GitHub records for the release file (or HARNESS_OPENGREP_SHA256).
# The rules come from HARNESS_OPENGREP_CONFIG (and HARNESS_OPENGREP_RULES_REPO),
# copied from CI. See: ./.har/stages/OPENGREP.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: opengrep-scan.sh <agent-id>}}"
DEFAULT_VERSION="2.2.0"
VERSION="${HARNESS_OPENGREP_VERSION:-$DEFAULT_VERSION}"
VERSION="${VERSION#v}"
SHA256="${HARNESS_OPENGREP_SHA256:-}"
OPENGREP_BIN="${HARNESS_OPENGREP_BIN:-}"
CONFIG="${HARNESS_OPENGREP_CONFIG:-}"
RULES_REPO="${HARNESS_OPENGREP_RULES_REPO:-}"
RULES_PATH="${HARNESS_OPENGREP_RULES_PATH:-}"
PATHS="${HARNESS_OPENGREP_PATHS:-.}"
REPORT_ONLY="${HARNESS_OPENGREP_REPORT_ONLY:-0}"
# Split like a shell does, so the quotes CI commands use (--exclude '*/migrations/*')
# group words and are not part of them, and no glob expands. xargs reads the quotes.
ARGS_LINES="$(printf '%s' "${HARNESS_OPENGREP_ARGS:-}" | xargs printf '%s\n' 2>/dev/null)" ||
  { echo "Error: HARNESS_OPENGREP_ARGS has an unmatched quote (got '${HARNESS_OPENGREP_ARGS:-}')." >&2; exit 1; }
EXTRA_ARGS=()
while IFS= read -r a; do
  if [ -n "$a" ]; then EXTRA_ARGS+=("$a"); fi
done <<<"$ARGS_LINES"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/opengrep"

log() { echo "==> [opengrep-scan agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_OPENGREP_VERSION must be a release number such as $DEFAULT_VERSION (got '${HARNESS_OPENGREP_VERSION:-}')."
[ -z "$SHA256" ] || [[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] ||
  die "HARNESS_OPENGREP_SHA256 must be the 64-character SHA-256 of the opengrep file for this machine (got '$SHA256')."
case "$REPORT_ONLY" in
  0|1) ;;
  *) die "HARNESS_OPENGREP_REPORT_ONLY must be 0 or 1 (got '$REPORT_ONLY')." ;;
esac
[ -n "${CONFIG// /}" ] ||
  die "HARNESS_OPENGREP_CONFIG is not set. Copy the --config values the repo's CI passes (rule files or folders, or a registry name), see .har/stages/OPENGREP.md."
[ -z "$RULES_REPO" ] || [ -n "$RULES_PATH" ] ||
  die "HARNESS_OPENGREP_RULES_REPO needs HARNESS_OPENGREP_RULES_PATH: the folder CI checks the rules out into (its checkout path:, such as .opengrep-rules)."
[ -z "$RULES_PATH" ] || [ -n "$RULES_REPO" ] ||
  die "HARNESS_OPENGREP_RULES_PATH needs HARNESS_OPENGREP_RULES_REPO."
for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "$a" in
    -c|-f|--config|--config=*)
      die "HARNESS_OPENGREP_ARGS cannot set $a: put the rule sources in HARNESS_OPENGREP_CONFIG." ;;
    --error|--no-error)
      die "HARNESS_OPENGREP_ARGS cannot set $a: findings fail the stage, and HARNESS_OPENGREP_REPORT_ONLY=1 reports them without failing (for a CI step with no --error)." ;;
    -o|--output|--output=*|--json|--json-output|--json-output=*|--sarif|--sarif-output|--sarif-output=*|--text|--text-output|--text-output=*|--emacs|--emacs-output|--emacs-output=*|--vim|--vim-output|--vim-output=*|--junit-xml|--junit-xml-output|--junit-xml-output=*|--gitlab-sast|--gitlab-sast-output|--gitlab-sast-output=*|--gitlab-secrets|--gitlab-secrets-output|--gitlab-secrets-output=*|--incremental-output|-a|--autofix|--dryrun|--test|--validate|--help|--help=*|--version|--x-ls|--x-ls-long)
      die "HARNESS_OPENGREP_ARGS cannot set $a: the stage sets the output and report itself." ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/opengrep-scan"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/opengrep.log"
rm -f "$REPORT_PATH" "$SCAN_LOG"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" ARTIFACT_DIR="$ARTIFACT_DIR" \
VERSION="$VERSION" VERSION_SET="${HARNESS_OPENGREP_VERSION:-}" SHA256="$SHA256" OPENGREP_BIN="$OPENGREP_BIN" \
CONFIG="$CONFIG" RULES_REPO="$RULES_REPO" RULES_PATH="$RULES_PATH" PATHS="$PATHS" REPORT_ONLY="$REPORT_ONLY" CACHE_DIR="$CACHE_DIR" \
EXTRA_ARGS="$(printf '%s\n' ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"})" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const env = process.env;
const extraArgs = (env.EXTRA_ARGS || '').split('\n').filter(Boolean);
const log = (m) => process.stderr.write(`==> [opengrep-scan agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const version = env.VERSION;
const versionFrom = env.VERSION_SET ? 'HARNESS_OPENGREP_VERSION' : 'default';
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'opengrep-scan', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/opengrep-scan', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, version, version_from: versionFrom, ...extra }); process.exit(1); };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
const inRepo = (p) => !path.isAbsolute(p) && !p.split('/').includes('..');

// ── Paths to scan, as CI passes them ─────────────────────────────────────────
const targets = env.PATHS.split(/\s+/).filter(Boolean);
for (const t of targets) {
  if (!inRepo(t)) fail(`HARNESS_OPENGREP_PATHS entry '${t}' must be inside the repo`);
  if (!fs.existsSync(path.join(env.WORK_DIR, t))) fail(`HARNESS_OPENGREP_PATHS entry '${t}' not found in the work dir`);
}

// ── Rules repo: CI checks one out next to the code; HAR keeps it in the cache ─
// and links it at CI's path during the scan only. OpenGrep names each rule
// after the path it was loaded from, so the same path keeps the rule IDs that
// nosemgrep comments and --exclude-rule name. Given as <git url>#<commit or tag>.
let rulesDir = '';
let rulesLink = '';
if (env.RULES_REPO) {
  const m = env.RULES_REPO.match(/^(https:\/\/\S+?)#([\w./-]+)$/);
  if (!m) fail(`HARNESS_OPENGREP_RULES_REPO must be <https git url>#<commit or tag>, the ref CI checks out (got '${env.RULES_REPO}')`);
  const rel = env.RULES_PATH.replace(/\/+$/, '');
  if (!rel || !inRepo(rel) || rel === '.') fail(`HARNESS_OPENGREP_RULES_PATH must be a folder inside the repo (got '${env.RULES_PATH}')`);
  rulesLink = path.join(env.WORK_DIR, rel);
  try { fs.lstatSync(rulesLink); fail(`HARNESS_OPENGREP_RULES_PATH '${rel}' already exists in the work dir`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const [, url, ref] = m;
  rulesDir = path.join(env.CACHE_DIR, 'rules', crypto.createHash('sha256').update(env.RULES_REPO).digest('hex').slice(0, 16));
  if (!fs.existsSync(path.join(rulesDir, '.complete'))) {
    fs.mkdirSync(path.dirname(rulesDir), { recursive: true });
    const tmp = fs.mkdtempSync(rulesDir + '.tmp.');
    log(`Fetching rules ${url} at ${ref} into ${rulesDir} (once)`);
    const c = run('git', ['clone', '-q', '--filter=blob:none', '--no-checkout', url, tmp], { cwd: undefined });
    const k = c.status === 0 ? run('git', ['-C', tmp, 'checkout', '-q', ref], { cwd: undefined }) : c;
    if (k.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(`could not fetch ${url} at ${ref}: ${((k.stderr || '') + (k.error || '')).trim().split('\n').pop()}`);
    }
    fs.writeFileSync(path.join(tmp, '.complete'), '');
    try { fs.renameSync(tmp, rulesDir); } catch { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  fs.mkdirSync(path.dirname(rulesLink), { recursive: true });
  fs.symlinkSync(rulesDir, rulesLink);
  process.on('exit', () => { try { fs.unlinkSync(rulesLink); } catch { /* already gone */ } });
}

// ── Rule sources: --config values as CI passes them ──────────────────────────
// A file or folder is read from the work dir (rules from the rules repo
// through its link); anything else (a registry name, auto, a URL, git+<url>)
// is passed through and needs the network.
const configs = [];
let usesNetwork = false;
for (const c of env.CONFIG.split(/\s+/).filter(Boolean)) {
  if (c === 'auto' || /^(p|r|s)\//.test(c) || /^(https?:|git\+)/.test(c)) {
    usesNetwork = true;
    configs.push(c);
  } else {
    if (!inRepo(c)) fail(`HARNESS_OPENGREP_CONFIG entry '${c}' must be a file or folder inside the repo, or a registry name`);
    if (!fs.existsSync(path.join(env.WORK_DIR, c))) fail(`HARNESS_OPENGREP_CONFIG entry '${c}' not found in the work dir${rulesLink ? ' or the rules repo' : ''}`);
    configs.push(c);
  }
}

// ── OpenGrep binary at the CI version ────────────────────────────────────────
const versionOf = (cmd) => {
  const r = run(cmd, ['--version'], { timeout: 120000 });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  if (r.status === 0 && /^\d+\.\d+\.\d+$/.test(out.split('\n').pop())) return out.split('\n').pop();
  if (!(r.error && r.error.code === 'ENOENT' && cmd === 'opengrep' && !env.OPENGREP_BIN)) {
    log(`${cmd} --version failed: ${(r.error ? r.error.message : out.split('\n')[0] || `exit ${r.status}`).slice(0, 300)}`);
  }
  return '';
};
let bin = '';
let binFrom = '';
for (const c of env.OPENGREP_BIN ? [env.OPENGREP_BIN] : ['opengrep']) {
  const v = versionOf(c);
  if (v && v !== version) log(`${c} is OpenGrep ${v}, not ${version} (${versionFrom}): using the release download`);
  if (v === version) { bin = c; binFrom = c === 'opengrep' ? 'PATH' : 'HARNESS_OPENGREP_BIN'; }
}
if (!bin) {
  const plat = `${process.platform}/${process.arch}`;
  const major = Number(version.split('.')[0]);
  const names = {
    'darwin/arm64': ['opengrep_osx_arm64'], 'darwin/x64': ['opengrep_osx_x86'],
    'linux/x64': major >= 2 ? ['opengrep_linux_x86'] : ['opengrep_manylinux_x86', 'opengrep_musllinux_x86'],
    'linux/arm64': major >= 2 ? ['opengrep_linux_aarch64'] : ['opengrep_manylinux_aarch64', 'opengrep_musllinux_aarch64'],
  }[plat];
  if (!names) fail(`no OpenGrep release file for ${plat}: install opengrep ${version} and set HARNESS_OPENGREP_BIN`);
  const dir = path.join(env.CACHE_DIR, version);
  bin = path.join(dir, 'opengrep');
  binFrom = 'download';
  if (!fs.existsSync(bin)) {
    // The SHA-256 GitHub records for the release file, unless the repo pins one.
    const api = run('curl', ['-fsSL', '--retry', '2', `https://api.github.com/repos/opengrep/opengrep/releases/tags/v${version}`], { cwd: undefined });
    let assets = [];
    try { assets = JSON.parse(api.stdout).assets || []; } catch { /* handled below */ }
    if (api.status !== 0 || !assets.length) {
      fail(`could not read OpenGrep release v${version} from GitHub (is it a release, and is the network up?). Or install opengrep ${version} and set HARNESS_OPENGREP_BIN`);
    }
    const asset = names.map((n) => assets.find((a) => a.name === n)).find(Boolean);
    if (!asset) fail(`OpenGrep v${version} has no ${names.join(' or ')} file`);
    const want = env.SHA256 || String(asset.digest || '').replace(/^sha256:/, '');
    if (!/^[0-9a-f]{64}$/.test(want)) fail(`GitHub records no SHA-256 for ${asset.name} in v${version}: set HARNESS_OPENGREP_SHA256 to the file's checksum`);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.download.${process.pid}`);
    log(`Downloading OpenGrep ${version} (${asset.name}, ${Math.round((asset.size || 0) / 1e6)} MB) into ${dir} (once)`);
    const d = run('curl', ['-fsSL', '--retry', '2', '-o', tmp, asset.browser_download_url], { cwd: undefined });
    if (d.status !== 0) { fs.rmSync(tmp, { force: true }); fail(`could not download ${asset.browser_download_url}`); }
    const got = crypto.createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
    if (got !== want) {
      fs.rmSync(tmp, { force: true });
      fail(`OpenGrep ${version} download failed its SHA-256 check (got ${got}, ${env.SHA256 ? 'HARNESS_OPENGREP_SHA256 is' : 'GitHub records'} ${want})`);
    }
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, bin);
  } else if (env.SHA256) {
    const got = crypto.createHash('sha256').update(fs.readFileSync(bin)).digest('hex');
    if (got !== env.SHA256) fail(`${bin} does not match HARNESS_OPENGREP_SHA256 (it is ${got}): check the pin against the repo's CI, or delete ${dir} to download again`);
  }
  const v = versionOf(bin);
  if (v !== version) fail(`${bin} reports OpenGrep '${v}', not ${version}: delete ${dir} and re-run`);
}
const base = { version, version_from: versionFrom, binary: binFrom, configs: env.CONFIG.split(/\s+/).filter(Boolean), paths: targets };

// ── Scan ──────────────────────────────────────────────────────────────────────
// --error makes findings exit 1; the exit code decides, as in CI.
log(`opengrep ${version} (${binFrom}) on ${targets.join(' ')} with ${base.configs.join(' ')}${extraArgs.length ? ', args: ' + extraArgs.join(' ') : ''}${usesNetwork ? ' (rules fetched over the network)' : ''}`);
const args = ['scan', ...configs.flatMap((c) => ['--config', c]), '--error', '--no-force-color', '--json-output=' + env.REPORT_PATH, ...extraArgs, ...targets];
const r = run(bin, args, { env: { ...process.env, SEMGREP_LOG_FILE: path.join(env.ARTIFACT_DIR, 'opengrep-debug.log') } });
fs.writeFileSync(env.SCAN_LOG, `$ opengrep ${args.join(' ')}\n(exit ${r.status})\n` + (r.stderr || '') + (r.stdout || '') + (r.error ? String(r.error) + '\n' : ''));
let rep = null;
try { rep = JSON.parse(fs.readFileSync(env.REPORT_PATH, 'utf8')); } catch { /* no report: tool error */ }

const CODES = {
  2: 'fatal error', 3: 'a target file could not be parsed', 4: 'a rule pattern could not be parsed',
  5: 'a rule file is not valid YAML', 7: 'no valid rule config could be loaded', 8: 'a rule names a language OpenGrep does not support',
};
const errs = (rep && rep.errors) || [];
const errLine = (e) => `${(Array.isArray(e.type) ? e.type[0] : e.type) || e.level || 'error'}${e.path ? ' in ' + e.path : ''}: ${String(e.message || '').split('\n')[0].slice(0, 200)}`;
if (r.status === null) fail(`opengrep did not finish (${r.error || r.signal}), see .har/artifacts/opengrep-scan/opengrep.log`, base);
if (![0, 1].includes(r.status) || !rep) {
  // With no report, OpenGrep names the problem on stderr: an "error" line, then the file and reason.
  const lines = (r.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l) => /^error\s/.test(l));
  const stderrWhy = at >= 0 ? lines.slice(at, at + 2).join(': ').replace(/^error\s+/, '').slice(0, 300) : '';
  const first = errs.length ? errs.filter((e) => e.level !== 'warn').slice(0, 3).map(errLine) : stderrWhy ? [stderrWhy] : [];
  fail(`opengrep exited ${r.status}: ${CODES[r.status] || 'unexpected exit'}${first.length ? ': ' + first.join('; ') : ''}, see .har/artifacts/opengrep-scan/opengrep.log`,
    { ...base, tool_errors: errs.slice(0, 10).map(errLine) });
}

// Findings silenced in the code (nosemgrep) are flagged is_ignored by some
// versions when SARIF is written; they never fail the scan and are counted apart.
const open = (rep.results || []).filter((x) => !(x.extra && x.extra.is_ignored));
const suppressed = (rep.results || []).length - open.length;
const RANK = { ERROR: 0, WARNING: 1, INFO: 2 };
const findings = open.map((x) => ({
  rule: x.check_id, severity: (x.extra && x.extra.severity) || '', file: x.path, line: x.start && x.start.line,
  message: String((x.extra && x.extra.message) || '').replace(/\s+/g, ' ').slice(0, 300),
})).sort((a, b) => (RANK[a.severity] ?? 3) - (RANK[b.severity] ?? 3));
const count = (xs, k) => xs.reduce((m, x) => ((m[x[k]] = (m[x[k]] || 0) + 1), m), {});
const byRule = Object.entries(count(findings, 'rule')).sort((a, b) => b[1] - a[1]).slice(0, 15);
const partial = errs.filter((e) => e.path);
const reportOnly = env.REPORT_ONLY === '1';
const failed = r.status === 1 ? `${findings.length} finding${findings.length === 1 ? '' : 's'}` : '';
summary({
  status: failed && !reportOnly ? 'fail' : 'pass',
  ...base,
  total_ms: Date.now() - start,
  extra_args: extraArgs.length ? extraArgs : undefined,
  report_only: reportOnly || undefined,
  files_scanned: ((rep.paths && rep.paths.scanned) || []).length,
  findings_count: findings.length,
  suppressed_count: suppressed,
  by_severity: count(findings, 'severity'),
  by_rule: Object.fromEntries(byRule),
  partially_scanned: partial.length ? partial.slice(0, 10).map(errLine) : undefined,
  findings: findings.slice(0, 50),
  reason: failed || undefined,
  note: reportOnly && failed ? `report only (HARNESS_OPENGREP_REPORT_ONLY=1): ${failed} do not fail the stage` : undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "opengrep-scan failed, see $REPORT_PATH and $SCAN_LOG"
  exit 1
fi
log "Done"
exit 0
