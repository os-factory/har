#!/usr/bin/env bash
# Brakeman Rails security scan for an agent slot.
# Runs Brakeman on the Rails app(s) in the agent work dir the way the repo's CI
# does, and writes a JSON findings report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/rails-sast.sh <agent-id>
#
# Prerequisite: the repo's own Brakeman (bin/brakeman, or brakeman on PATH) at
# the version its Gemfile.lock pins, or Docker (the stage installs that Brakeman
# once into ~/.cache/har/brakeman and runs it in the official ruby image).
# Brakeman reads config/brakeman.yml and config/brakeman.ignore from the app, as
# in CI; HARNESS_BRAKEMAN_* in .har/harness.env copy the rest of the CI setup.
# See: ./.har/stages/BRAKEMAN.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: rails-sast.sh <agent-id>}}"
DEFAULT_VERSION="8.1.1"
DEFAULT_RUBY="3.4"
RUBY_VERSION="${HARNESS_BRAKEMAN_RUBY:-$DEFAULT_RUBY}"
RUBY_IMAGE="ruby:${RUBY_VERSION}-slim"
BRAKEMAN_BIN="${HARNESS_BRAKEMAN_BIN:-}"
REPORT_ONLY="${HARNESS_BRAKEMAN_REPORT_ONLY:-0}"
MEMORY_MB="${HARNESS_BRAKEMAN_MEMORY_MB:-2048}"
PATHS="${HARNESS_BRAKEMAN_PATHS:-.}"
read -ra EXTRA_ARGS <<<"${HARNESS_BRAKEMAN_ARGS:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/brakeman"

log() { echo "==> [rails-sast agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# ── Preflight ─────────────────────────────────────────────────────────────────
if [ -n "${HARNESS_BRAKEMAN_VERSION:-}" ] && ! [[ "$HARNESS_BRAKEMAN_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  die "HARNESS_BRAKEMAN_VERSION must be a release number such as $DEFAULT_VERSION (got '$HARNESS_BRAKEMAN_VERSION')."
fi
[[ "$RUBY_VERSION" =~ ^3\.[0-9]+$ ]] ||
  die "HARNESS_BRAKEMAN_RUBY must be a Ruby version such as $DEFAULT_RUBY (got '$RUBY_VERSION')."
{ [[ "$MEMORY_MB" =~ ^[0-9]+$ ]] && [ "$MEMORY_MB" -ge 256 ]; } ||
  die "HARNESS_BRAKEMAN_MEMORY_MB must be a number of megabytes, 256 or more (got '$MEMORY_MB')."
case "$REPORT_ONLY" in
  0|1) ;;
  *) die "HARNESS_BRAKEMAN_REPORT_ONLY must be 0 or 1 (got '$REPORT_ONLY')." ;;
esac
for a in ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}; do
  case "$a" in
    -o|--output|--output=*|-f|--format|--format=*|--separate-models|--no-separate-models|-z|--exit-on-warn|-h|--help|-v|--version|-I|--interactive-ignore|-d|--debug)
      die "HARNESS_BRAKEMAN_ARGS cannot set $a: the stage sets the output and report itself." ;;
    -p|--path|--path=*)
      die "HARNESS_BRAKEMAN_ARGS cannot set $a: put the app folders in HARNESS_BRAKEMAN_PATHS." ;;
  esac
done

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/rails-sast"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
SCAN_LOG="$ARTIFACT_DIR/brakeman.log"
rm -f "$REPORT_PATH" "$SCAN_LOG" "$ARTIFACT_DIR"/.part-*.json

DOCKER_OK=0
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then DOCKER_OK=1; fi

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" SCAN_LOG="$SCAN_LOG" ARTIFACT_DIR="$ARTIFACT_DIR" \
PATHS="$PATHS" BRAKEMAN_BIN="$BRAKEMAN_BIN" VERSION_SET="${HARNESS_BRAKEMAN_VERSION:-}" DEFAULT_VERSION="$DEFAULT_VERSION" \
RUBY_VERSION="$RUBY_VERSION" RUBY_IMAGE="$RUBY_IMAGE" RUBY_SET="${HARNESS_BRAKEMAN_RUBY:-}" CACHE_DIR="$CACHE_DIR" \
DOCKER_OK="$DOCKER_OK" REPORT_ONLY="$REPORT_ONLY" MEMORY_MB="$MEMORY_MB" \
EXTRA_ARGS="$(printf '%s\n' ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"})" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const env = process.env;
const extraArgs = (env.EXTRA_ARGS || '').split('\n').filter(Boolean);
const log = (m) => process.stderr.write(`==> [rails-sast agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'rails-sast', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/rails-sast', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, ...extra }); process.exit(1); };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 << 20, ...opts });

// ── Apps: each HARNESS_BRAKEMAN_PATHS entry is one Rails app, as in CI ───────
const apps = env.PATHS.split(/\s+/).filter(Boolean).map((p) => p.replace(/\/+$/, '') || '.');
for (const a of apps) {
  if (path.isAbsolute(a) || a.split('/').includes('..')) fail(`HARNESS_BRAKEMAN_PATHS entry '${a}' must be a folder inside the repo`);
  if (!fs.existsSync(path.join(env.WORK_DIR, a))) fail(`HARNESS_BRAKEMAN_PATHS entry '${a}' not found in the work dir`);
}

// ── Version: the one CI runs, from the app's Gemfile.lock ───────────────────
const lockVersion = (app) => {
  const lock = path.join(env.WORK_DIR, app, 'Gemfile.lock');
  if (!fs.existsSync(lock)) return '';
  const m = fs.readFileSync(lock, 'utf8').match(/^ {4}brakeman \((\d+\.\d+\.\d+)\)$/m);
  return m ? m[1] : '';
};
const locked = [...new Set(apps.map(lockVersion).filter(Boolean))];
if (!env.VERSION_SET && locked.length > 1) {
  fail(`the apps pin different Brakeman versions (${locked.join(', ')}): set HARNESS_BRAKEMAN_VERSION, or run one stage per app`);
}
const version = env.VERSION_SET || locked[0] || env.DEFAULT_VERSION;
const versionFrom = env.VERSION_SET ? 'HARNESS_BRAKEMAN_VERSION' : locked[0] ? 'Gemfile.lock' : 'default';

// ── Runner: the repo's or an installed Brakeman at that version, else Docker ─
const versionOf = (cmd) => {
  const r = run(cmd, ['--version'], { timeout: 120000 });
  const out = (r.stdout || '') + (r.stderr || '');
  const m = out.match(/brakeman (\d+\.\d+\.\d+)/);
  if (r.status === 0 && m) return m[1];
  // A brakeman missing from PATH is expected; a set or repo Brakeman that fails is worth a line.
  if (!(r.error && r.error.code === 'ENOENT' && cmd === 'brakeman' && !env.BRAKEMAN_BIN)) {
    const why = r.error ? r.error.message : (out.split('\n').find((l) => l.trim()) || `exit ${r.status}`);
    log(`${cmd} --version failed: ${why.trim().slice(0, 300)}`);
  }
  return '';
};
let runner = '';
let bin = '';
const candidates = env.BRAKEMAN_BIN ? [env.BRAKEMAN_BIN]
  : [...(fs.existsSync(path.join(env.WORK_DIR, 'bin/brakeman')) ? ['bin/brakeman'] : []), 'brakeman'];
for (const c of candidates) {
  const v = versionOf(c.startsWith('bin/') ? path.join(env.WORK_DIR, c) : c);
  if (!v) continue;
  if (v !== version) { log(`${c} is Brakeman ${v}, not ${version} (${versionFrom}): ${c === candidates[candidates.length - 1] ? 'trying Docker' : 'trying the next'}`); continue; }
  if (env.RUBY_SET) { log(`HARNESS_BRAKEMAN_RUBY is set: using Docker`); break; }
  runner = 'native'; bin = c.startsWith('bin/') ? path.join(env.WORK_DIR, c) : c; break;
}
if (!runner && env.DOCKER_OK === '1') runner = 'docker';
const base = { runner: runner || 'none', version, version_from: versionFrom, apps };
if (!runner) {
  process.stderr.write(`Error: Brakeman ${version} not found and Docker is not running.
  Start Docker (the stage then runs Brakeman ${version} in ${env.RUBY_IMAGE})
  Or install the repo's gems (bundle install, which gives bin/brakeman), or gem install brakeman -v ${version}
  and set HARNESS_BRAKEMAN_BIN in .har/harness.env when it is not on PATH
  Then re-run: ./.har/stages/rails-sast.sh ${env.AGENT_ID}\n`);
  process.exit(1);
}

// Docker: install Brakeman once into the HAR cache, then mount it read-only.
// The gem bundles its dependencies except racc, which Ruby 3.2+ already ships.
const uid = process.getuid ? process.getuid() + ':' + process.getgid() : '0:0';
const mount = (src, dst, ro) => ['--mount', `type=bind,src=${src},dst=${dst}${ro ? ',readonly' : ''}`];
const libDir = path.join(env.CACHE_DIR, `${version}-${env.RUBY_VERSION}-slim`);
if (runner === 'docker' && !fs.existsSync(path.join(libDir, '.complete'))) {
  fs.mkdirSync(env.CACHE_DIR, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(env.CACHE_DIR, '.install.'));
  log(`Installing Brakeman ${version} for Ruby ${env.RUBY_VERSION} into ${libDir} (once, about 15 MB)`);
  const r = run('docker', ['run', '--rm', '--user', uid, '-e', 'HOME=/tmp', '--memory', '1024m', '--memory-swap', '1024m',
    ...mount(tmp, '/target'), env.RUBY_IMAGE,
    'gem', 'install', 'brakeman', '-v', version, '--install-dir', '/target', '--no-document', '--ignore-dependencies'], { cwd: undefined });
  if (r.status !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.writeFileSync(env.SCAN_LOG, (r.stdout || '') + (r.stderr || '') + (r.error ? String(r.error) : ''));
    fail(`could not install Brakeman ${version} for Ruby ${env.RUBY_VERSION} (gem needs network access to rubygems.org), see .har/artifacts/rails-sast/brakeman.log`, base);
  }
  fs.writeFileSync(path.join(tmp, '.complete'), '');
  // Two slots installing at once: the first rename wins, the other copy is dropped.
  try { fs.renameSync(tmp, libDir); } catch { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// --ensure-latest asks rubygems.org, so only then does the scan get a network.
const needsNetwork = extraArgs.includes('--ensure-latest');
const command = (app, out) => {
  const args = ['-q', '--no-pager', '--no-color', '-f', 'json', ...extraArgs];
  if (runner === 'native') return [bin, [...args, '-o', out, app]];
  return ['docker', ['run', '--rm', ...(needsNetwork ? [] : ['--network', 'none']), '--user', uid,
    '--memory', env.MEMORY_MB + 'm', '--memory-swap', env.MEMORY_MB + 'm', '--cpus', '2', '-e', 'HOME=/tmp',
    ...mount(libDir, '/opt/brakeman', true), ...mount(env.WORK_DIR, '/src', true), ...mount(env.ARTIFACT_DIR, '/out'),
    '-w', '/src', env.RUBY_IMAGE, 'sh', '-c', 'GEM_PATH=/opt/brakeman:$(gem env gempath) exec /opt/brakeman/bin/brakeman "$@"', 'brakeman',
    ...args, '-o', '/out/' + path.basename(out), app]];
};

log(`brakeman ${version} (${runner}${runner === 'docker' ? ', Ruby ' + env.RUBY_VERSION : ', ' + bin}, version from ${versionFrom}) on ${apps.join(' ')}${extraArgs.length ? ', args: ' + extraArgs.join(' ') : ''}`);

// Brakeman's exit codes (lib/brakeman.rb). Its own exit code decides, so the
// app's config/brakeman.yml and the CI flags (--no-exit-on-warn, -w2,
// --ensure-ignore-notes...) count exactly as they do in CI.
const CODES = {
  3: 'security warnings found', 4: 'no Rails application found', 5: 'not the latest Brakeman (--ensure-latest)',
  6: 'unknown check name (-t / -x)', 7: 'Brakeman could not parse some files', 8: 'ignore entries without a note (--ensure-ignore-notes)',
  9: 'obsolete ignore entries (--ensure-no-obsolete-ignore-entries)',
};
const warnings = [];
const ignored = [];
const errors = [];
const obsolete = [];
const perApp = [];
let scanLog = '';
let failure = '';
let failed = '';
for (const app of apps) {
  const out = path.join(env.ARTIFACT_DIR, `.part-${process.pid}-${perApp.length}.json`);
  const [cmd, args] = command(app, out);
  const r = run(cmd, args);
  scanLog += `### brakeman ${app} (exit ${r.status})\n` + (r.stdout || '') + (r.stderr || '') + (r.error ? String(r.error) + '\n' : '');
  let rep = null;
  try { rep = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* no report: tool error */ }
  fs.rmSync(out, { force: true });
  const prefix = (f) => (app === '.' ? f : `${app}/${f}`);
  if (r.status === 137) { failure = `brakeman ran out of memory (HARNESS_BRAKEMAN_MEMORY_MB=${env.MEMORY_MB}): raise it in .har/harness.env`; break; }
  if (r.status === 4) { failure = `${app}: no Rails application found (Brakeman looks for app/ and config/). Set HARNESS_BRAKEMAN_PATHS to the app folder, or add --force to HARNESS_BRAKEMAN_ARGS as CI does`; break; }
  if (r.status === 6) { failure = `${app}: ${CODES[6]}, see .har/artifacts/rails-sast/brakeman.log`; break; }
  if (![0, 3, 5, 7, 8, 9].includes(r.status) || !rep) {
    failure = `${app}: brakeman exited ${r.status ?? r.error ?? r.signal}, see .har/artifacts/rails-sast/brakeman.log`; break;
  }
  for (const w of rep.warnings || []) warnings.push({ ...w, file: prefix(w.file) });
  for (const w of rep.ignored_warnings || []) ignored.push({ ...w, file: prefix(w.file) });
  for (const e of rep.errors || []) errors.push({ app, ...e });
  for (const o of rep.obsolete || []) obsolete.push({ app, fingerprint: o });
  perApp.push({ app, exit: r.status, rails: rep.scan_info?.rails_version, warnings: (rep.warnings || []).length, ignored: (rep.ignored_warnings || []).length, errors: (rep.errors || []).length });
  if (r.status !== 0 && !failed) failed = `${app}: ${CODES[r.status]}`;
}
fs.writeFileSync(env.SCAN_LOG, scanLog);
fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ apps: perApp, warnings, ignored_warnings: ignored, errors, obsolete }, null, 2) + '\n');
if (failure) fail(failure, base);

const findings = warnings.map((w) => ({
  type: w.warning_type, check: w.check_name, confidence: (w.confidence || '').toLowerCase(),
  file: w.file, line: w.line, message: w.message, code: w.code || undefined, fingerprint: w.fingerprint,
}));
const RANK = { high: 0, medium: 1, weak: 2 };
findings.sort((a, b) => (RANK[a.confidence] ?? 3) - (RANK[b.confidence] ?? 3));
const count = (xs, k) => xs.reduce((m, x) => ((m[x[k]] = (m[x[k]] || 0) + 1), m), {});
const reportOnly = env.REPORT_ONLY === '1';
const status = failed && !reportOnly ? (perApp.some((a) => a.exit === 7) && !warnings.length ? 'error' : 'fail') : 'pass';
summary({
  status,
  ...base,
  ruby: runner === 'docker' ? env.RUBY_VERSION : undefined,
  total_ms: Date.now() - start,
  extra_args: extraArgs.length ? extraArgs : undefined,
  report_only: reportOnly || undefined,
  results: perApp,
  findings_count: findings.length,
  ignored_count: ignored.length,
  by_confidence: count(findings, 'confidence'),
  by_type: count(findings, 'type'),
  parse_errors: errors.slice(0, 10).map((e) => e.error),
  obsolete_ignores: obsolete.length || undefined,
  findings: findings.slice(0, 50),
  reason: failed || undefined,
  note: reportOnly && failed ? `report only (HARNESS_BRAKEMAN_REPORT_ONLY=1): ${failed} does not fail the stage` : undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "rails-sast failed, see $REPORT_PATH and $SCAN_LOG"
  tail -5 "$SCAN_LOG" 2>/dev/null | sed 's/^/    /' >&2 || true
  exit 1
fi
log "Done"
exit 0
