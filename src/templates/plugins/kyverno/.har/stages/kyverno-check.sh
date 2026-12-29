#!/usr/bin/env bash
# Kyverno policy check for an agent slot.
# Runs the repo's Kyverno policy tests (`kyverno test` on its kyverno-test.yaml
# folders) and, when set, `kyverno apply` of its policies to its manifests, at
# the Kyverno version the repo's CI pins, and writes a JSON results report.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/kyverno-check.sh <agent-id>
#
# Prerequisite: kyverno on PATH (or HARNESS_KYVERNO_BIN) at
# HARNESS_KYVERNO_VERSION, or network access once: the stage then downloads
# that release into ~/.cache/har/kyverno and checks its SHA-256 against the
# release's checksums.txt (or HARNESS_KYVERNO_SHA256).
# Test folders come from HARNESS_KYVERNO_TESTS (default: every folder holding a
# kyverno-test.yaml), the apply step from HARNESS_KYVERNO_POLICIES and
# HARNESS_KYVERNO_RESOURCES, copied from CI. See: ./.har/stages/KYVERNO.md.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: kyverno-check.sh <agent-id>}}"
# ponytail: 1.19.2 is the last release that still runs kyverno.io/v1 ClusterPolicy,
# which most repos use; 1.20 refuses it. Move to 1.20+ once repos have migrated.
DEFAULT_VERSION="1.19.2"
VERSION="${HARNESS_KYVERNO_VERSION:-$DEFAULT_VERSION}"
VERSION="${VERSION#v}"
SHA256="${HARNESS_KYVERNO_SHA256:-}"
KYVERNO_BIN="${HARNESS_KYVERNO_BIN:-}"
TESTS_SET="${HARNESS_KYVERNO_TESTS:-}"
POLICIES_SET="${HARNESS_KYVERNO_POLICIES:-}"
RESOURCES_SET="${HARNESS_KYVERNO_RESOURCES:-}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/har/kyverno"

log() { echo "==> [kyverno-check agent-$AGENT_ID] $*" >&2; }
die() { echo "Error: $*" >&2; exit 1; }

# Split like a shell does, so the quotes CI commands use group words and are
# not part of them, and no glob expands. xargs reads the quotes.
split_args() {
  printf '%s' "$2" | xargs printf '%s\n' 2>/dev/null ||
    die "$1 has an unmatched quote (got '$2')."
}
TEST_ARGS_LINES="$(split_args HARNESS_KYVERNO_TEST_ARGS "${HARNESS_KYVERNO_TEST_ARGS:-}")"
APPLY_ARGS_LINES="$(split_args HARNESS_KYVERNO_APPLY_ARGS "${HARNESS_KYVERNO_APPLY_ARGS:-}")"

# ── Preflight ─────────────────────────────────────────────────────────────────
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "HARNESS_KYVERNO_VERSION must be a release number such as $DEFAULT_VERSION (got '${HARNESS_KYVERNO_VERSION:-}')."
# kyverno test -o json and apply --output-format arrived in 1.15.0.
IFS=. read -r V_MAJOR V_MINOR _ <<< "$VERSION"
[ "$V_MAJOR" -gt 1 ] || [ "$V_MINOR" -ge 15 ] ||
  die "HARNESS_KYVERNO_VERSION=$VERSION is older than 1.15.0, the first Kyverno CLI with JSON output, which this stage reads. Set 1.15.0 or later: $DEFAULT_VERSION runs the same kyverno.io/v1 policies, and tell the person their CI pins an old Kyverno."
[ -z "$SHA256" ] || [[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] ||
  die "HARNESS_KYVERNO_SHA256 must be the 64-character SHA-256 of the kyverno-cli release file for this machine (got '$SHA256')."
if [ -n "${POLICIES_SET// /}" ] && [ -z "${RESOURCES_SET// /}" ]; then
  die "HARNESS_KYVERNO_POLICIES is set but HARNESS_KYVERNO_RESOURCES is not: kyverno apply needs both, copy them from the repo's CI, see .har/stages/KYVERNO.md."
fi
if [ -z "${POLICIES_SET// /}" ] && [ -n "${RESOURCES_SET// /}" ]; then
  die "HARNESS_KYVERNO_RESOURCES is set but HARNESS_KYVERNO_POLICIES is not: kyverno apply needs both, copy them from the repo's CI, see .har/stages/KYVERNO.md."
fi

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

# ── Paths, expanded in the work dir as CI's shell does (unmatched globs drop) ─
# expand <setting> <value>: prints "+<match>" per match and "-<setting>: <pattern>"
# per pattern that matches nothing (it runs in a subshell, so it can't set vars).
expand() {
  local name="$1" value="$2" pattern m matched out=""
  set -f
  for pattern in $value; do
    case "$pattern" in
      /*|..|../*|*/../*|*/..) die "$name entry '$pattern' must be inside the repo." ;;
      *'**'*) die "$name entry '$pattern' uses **, which the stage's shell (bash 3.2) does not expand: name the folder instead, Kyverno reads folders recursively." ;;
    esac
    set +f
    matched=0
    while IFS= read -r m; do
      if [ -n "$m" ]; then out="$out+$m"$'\n'; matched=1; fi
    done < <(cd "$WORK_DIR" && shopt -s nullglob && for f in $pattern; do [ -e "$f" ] && printf '%s\n' "$f"; done)
    set -f
    if [ "$matched" = 0 ]; then out="$out-$name: $pattern"$'\n'; fi
  done
  set +f
  printf '%s' "$out"
}

matches() { printf '%s\n' "$1" | sed -n 's/^+//p'; }
misses() { printf '%s\n' "$1" | sed -n 's/^-//p'; }
# The test file name: kyverno-test.yaml, or the one --file-name gives.
TEST_FILE="kyverno-test.yaml"
prev=""
while IFS= read -r a; do
  case "$prev" in -f|--file-name) TEST_FILE="$a" ;; esac
  case "$a" in --file-name=*) TEST_FILE="${a#--file-name=}" ;; esac
  prev="$a"
done <<< "$TEST_ARGS_LINES"
case "$TEST_FILE" in */*|'') die "--file-name in HARNESS_KYVERNO_TEST_ARGS must be a file name such as test.yaml (got '$TEST_FILE')." ;; esac
TESTS_FROM="HARNESS_KYVERNO_TESTS"
TESTS_X=""
if [ "$TESTS_SET" = "none" ]; then
  TESTS_LINES=""
elif [ -n "${TESTS_SET// /}" ]; then
  TESTS_X="$(expand HARNESS_KYVERNO_TESTS "$TESTS_SET")"
  TESTS_LINES="$(matches "$TESTS_X")"
else
  # Every folder holding the test file that git tracks or would track, so node_modules and other
  # ignored folders stay out. The index still lists a file deleted in the work
  # dir, so keep only files that exist.
  TESTS_FROM="found"
  TESTS_LINES="$(cd "$WORK_DIR" && git ls-files --cached --others --exclude-standard 2>/dev/null |
    while IFS= read -r f; do [ "${f##*/}" = "$TEST_FILE" ] && [ -f "$f" ] && printf '%s\n' "${f%"$TEST_FILE"}"; done |
    sed -E 's#/$##; s#^$#.#' | sort -u || true)"
fi
POLICIES_X="$(expand HARNESS_KYVERNO_POLICIES "$POLICIES_SET")"
RESOURCES_X="$(expand HARNESS_KYVERNO_RESOURCES "$RESOURCES_SET")"
POLICIES_LINES="$(matches "$POLICIES_X")"
RESOURCES_LINES="$(matches "$RESOURCES_X")"
UNMATCHED="$(misses "$TESTS_X"; misses "$POLICIES_X"; misses "$RESOURCES_X")"

# ── Artifact directory (the slot's work dir, one per slot) ──────────────────────────
ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/kyverno-check"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
RUN_LOG="$ARTIFACT_DIR/kyverno.log"
rm -f "$REPORT_PATH" "$RUN_LOG"

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" REPORT_PATH="$REPORT_PATH" RUN_LOG="$RUN_LOG" \
VERSION="$VERSION" VERSION_SET="${HARNESS_KYVERNO_VERSION:-}" SHA256="$SHA256" KYVERNO_BIN="$KYVERNO_BIN" \
CACHE_DIR="$CACHE_DIR" TESTS_LINES="$TESTS_LINES" TESTS_FROM="$TESTS_FROM" TESTS_SET="$TESTS_SET" TEST_FILE="$TEST_FILE" \
POLICIES_LINES="$POLICIES_LINES" RESOURCES_LINES="$RESOURCES_LINES" APPLY_SET="${POLICIES_SET// /}" \
UNMATCHED="$UNMATCHED" TEST_ARGS_LINES="$TEST_ARGS_LINES" APPLY_ARGS_LINES="$APPLY_ARGS_LINES" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const env = process.env;
const lines = (s) => (s || '').split('\n').filter(Boolean);
const log = (m) => process.stderr.write(`==> [kyverno-check agent-${env.AGENT_ID}] ${m}\n`);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const start = Date.now();
const version = env.VERSION;
const versionFrom = env.VERSION_SET ? 'HARNESS_KYVERNO_VERSION' : 'default';
const summary = (o) => {
  process.stdout.write(JSON.stringify({
    stageId: 'kyverno-check', kind: 'test', agent_id: Number(env.AGENT_ID), ...o,
    artifacts: [{ path: '.har/artifacts/kyverno-check', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const fail = (msg, extra = {}) => { summary({ status: 'error', error: msg, version, version_from: versionFrom, ...extra }); process.exit(1); };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: env.WORK_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 << 20, ...opts });

// ── Options as CI passes them; the stage sets the output format itself ───────
const options = (raw, sub, drop, dropWithValue, refuse) => {
  const kept = [];
  const ignored = [];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (i === 0 && (a === 'test' || a === 'apply')) {
      if (a !== sub) fail(`HARNESS_KYVERNO_${sub.toUpperCase()}_ARGS starts with kyverno ${a}: copy only the kyverno ${sub} step's options`);
      continue;
    }
    const flag = a.split('=')[0];
    if (refuse.includes(flag)) fail(`HARNESS_KYVERNO_${sub.toUpperCase()}_ARGS cannot use ${flag}: the stage checks files in the repo, not a live cluster`);
    if (dropWithValue.includes(a)) { ignored.push(`${a} ${raw[i + 1] || ''}`.trim()); i++; continue; }
    if (drop.includes(flag) || dropWithValue.includes(flag)) { ignored.push(a); continue; }
    kept.push(a);
  }
  return { kept, ignored };
};
const testOpts = options(lines(env.TEST_ARGS_LINES), 'test',
  ['--remove-color', '--fail-only'], ['-o', '--output-format'], []);
const applyOpts = options(lines(env.APPLY_ARGS_LINES), 'apply',
  ['--remove-color', '-p', '--policy-report', '-t', '--table'], ['--output-format'], ['-c', '--cluster', '--kubeconfig', '--context']);

// Kyverno reads folders recursively, so a folder inside another listed one
// would run its tests twice: keep the outermost.
const outermost = (dirs) => {
  const norm = [...new Set(dirs.map((d) => path.normalize(d).replace(/\/$/, '') || '.'))].sort();
  return norm.filter((d) => !norm.some((o) => o !== d && (o === '.' || d.startsWith(o + '/'))));
};
const testDirs = outermost(lines(env.TESTS_LINES));
const policies = lines(env.POLICIES_LINES);
const resources = lines(env.RESOURCES_LINES);
const unmatched = lines(env.UNMATCHED);
const applyOn = Boolean(env.APPLY_SET);
const base = { version, version_from: versionFrom };

if (!testDirs.length && !applyOn) {
  const why = env.TESTS_SET === 'none'
    ? 'HARNESS_KYVERNO_TESTS is none and HARNESS_KYVERNO_POLICIES is not set'
    : env.TESTS_FROM === 'found'
      ? `the repo has no ${env.TEST_FILE} and HARNESS_KYVERNO_POLICIES is not set`
      : `no folder matches HARNESS_KYVERNO_TESTS (${unmatched.join(', ')}) and HARNESS_KYVERNO_POLICIES is not set`;
  fail(`nothing to check: ${why}. Copy the folders the repo's CI passes to kyverno test, or its kyverno apply paths, see .har/stages/KYVERNO.md`);
}
if (applyOn && (!policies.length || !resources.length)) {
  fail(`no path matches ${!policies.length ? 'HARNESS_KYVERNO_POLICIES' : 'HARNESS_KYVERNO_RESOURCES'} (${unmatched.join(', ')}), so kyverno apply has nothing to read`);
}

// ── Kyverno binary at the CI version ─────────────────────────────────────────
const versionOf = (cmd) => {
  const r = run(cmd, ['version'], { timeout: 60000 });
  const m = ((r.stdout || '') + (r.stderr || '')).match(/Version:\s*v?(\d+\.\d+\.\d+)/);
  if (r.status === 0 && m) return m[1];
  if (!(r.error && r.error.code === 'ENOENT' && cmd === 'kyverno' && !env.KYVERNO_BIN)) {
    log(`${cmd} version failed: ${(r.error ? r.error.message : ((r.stderr || r.stdout || '').trim().split('\n')[0]) || `exit ${r.status}`).slice(0, 300)}`);
  }
  return '';
};
let bin = '';
let binFrom = '';
for (const c of env.KYVERNO_BIN ? [env.KYVERNO_BIN] : ['kyverno']) {
  const v = versionOf(c);
  if (v && v !== version) log(`${c} is Kyverno ${v}, not ${version} (${versionFrom}): using the release download`);
  if (v === version) { bin = c; binFrom = c === 'kyverno' ? 'PATH' : 'HARNESS_KYVERNO_BIN'; }
}
if (!bin) {
  const plat = { 'darwin/arm64': 'darwin_arm64', 'darwin/x64': 'darwin_x86_64', 'linux/x64': 'linux_x86_64', 'linux/arm64': 'linux_arm64' }[`${process.platform}/${process.arch}`];
  if (!plat) fail(`no Kyverno CLI release file for ${process.platform}/${process.arch}: install kyverno ${version} and set HARNESS_KYVERNO_BIN`);
  const name = `kyverno-cli_v${version}_${plat}.tar.gz`;
  const dir = path.join(env.CACHE_DIR, version);
  bin = path.join(dir, 'kyverno');
  binFrom = 'download';
  if (!fs.existsSync(bin)) {
    // The SHA-256 the release's checksums.txt lists for the archive, unless the
    // repo pins one. Release download URLs, unlike the GitHub API, have no rate limit.
    const rel = `https://github.com/kyverno/kyverno/releases/download/v${version}`;
    let want = env.SHA256;
    if (!want) {
      const sums = run('curl', ['-fsSL', '--retry', '2', `${rel}/checksums.txt`], { cwd: undefined });
      if (sums.status !== 0) {
        fail(`could not read Kyverno release v${version} from GitHub (is it a release, and is the network up?). Or install kyverno ${version} and set HARNESS_KYVERNO_BIN`);
      }
      const line = (sums.stdout || '').split('\n').find((l) => l.trim().split(/\s+/)[1] === name);
      want = line ? line.trim().split(/\s+/)[0] : '';
      if (!/^[0-9a-f]{64}$/.test(want)) fail(`Kyverno v${version}'s checksums.txt lists no ${name}: set HARNESS_KYVERNO_SHA256 to the file's checksum`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(dir, '.download.'));
    const tgz = path.join(tmp, name);
    log(`Downloading Kyverno ${version} (${name}) into ${dir} (once)`);
    const d = run('curl', ['-fsSL', '--retry', '2', '-o', tgz, `${rel}/${name}`], { cwd: undefined });
    if (d.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(env.SHA256 ? `could not read Kyverno release v${version} from GitHub (${rel}/${name}). Or install kyverno ${version} and set HARNESS_KYVERNO_BIN` : `could not download ${rel}/${name}`);
    }
    const got = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
    if (got !== want) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fail(`Kyverno ${version} download failed its SHA-256 check (got ${got}, ${env.SHA256 ? 'HARNESS_KYVERNO_SHA256 is' : 'checksums.txt lists'} ${want})`);
    }
    const x = run('tar', ['-xzf', tgz, '-C', tmp, 'kyverno'], { cwd: undefined });
    if (x.status !== 0) { fs.rmSync(tmp, { recursive: true, force: true }); fail(`could not unpack ${name}: ${(x.stderr || '').trim()}`); }
    fs.renameSync(path.join(tmp, 'kyverno'), bin);
    fs.rmSync(tmp, { recursive: true, force: true });
  } else if (env.SHA256) {
    log(`HARNESS_KYVERNO_SHA256 is checked on download; ${bin} was downloaded before, delete ${dir} to check it again`);
  }
  const v = versionOf(bin);
  if (v !== version) fail(`${bin} reports Kyverno '${v}', not ${version}: delete ${dir} and re-run`);
}
base.binary = binFrom;

// ── Shared reading of Kyverno's output ───────────────────────────────────────
const logParts = [];
const errorsOf = (r) => [...new Set(((r.stdout || '') + '\n' + (r.stderr || '')).split('\n')
  .map((l) => l.trim()).filter((l) => /^Error:/.test(l) && !/^Error: \d+ tests? failed$/.test(l))
  .map((l) => l.replace(/^Error:\s*/, '').slice(0, 300)))];
const warningsOf = (r) => ((r.stdout || '') + '\n' + (r.stderr || '')).split('\n')
  .map((l) => l.trim()).filter((l) => /^Warning:/.test(l)).map((l) => l.replace(/^Warning:\s*/, ''));
const LEGACY = /removed execution of legacy kyverno\.io policy types/;
const legacyHint = (errs) => errs.some((e) => LEGACY.test(e))
  ? `. Kyverno ${version} no longer runs kyverno.io/v1 policies (ClusterPolicy, Policy): set HARNESS_KYVERNO_VERSION to the version the repo's CI pins, 1.19.2 is the last release that runs them`
  : '';
const record = (args, r) => logParts.push(`$ kyverno ${args.join(' ')}\n(exit ${r.status})\n${r.stdout || ''}${r.stderr || ''}${r.error ? String(r.error) + '\n' : ''}`);
const failures = [];
const toolErrors = [];
const warnings = [];
const report = {};
const out = { ...base };

// ── kyverno test ─────────────────────────────────────────────────────────────
if (testDirs.length) {
  const args = ['test', ...testDirs, ...testOpts.kept, '--remove-color', '-o', 'json'];
  log(`kyverno ${version} (${binFrom}) test on ${plural(testDirs.length, 'folder')}${testOpts.kept.length ? ', options: ' + testOpts.kept.join(' ') : ''}`);
  const r = run(bin, args);
  record(args, r);
  if (r.status === null) fail(`kyverno test did not finish (${r.error || r.signal}), see .har/artifacts/kyverno-check/kyverno.log`, base);
  // Each test file's results follow its "Loading test" line as a JSON array.
  const files = [];
  let cur = null;
  let buf = null;
  for (const l of (r.stdout || '').split('\n')) {
    const m = l.match(/^Loading test\s*(.*?)\s*\(\s*(.+?)\s*\)\s*\.\.\.\s*$/);
    if (m) { cur = { file: m[2], name: m[1] || undefined, rows: [] }; files.push(cur); continue; }
    if (buf === null && l.trim() === '[') { buf = [l]; continue; }
    if (buf !== null) {
      buf.push(l);
      if (l.trim() === ']') {
        try { const rows = JSON.parse(buf.join('\n')); if (cur && Array.isArray(rows)) cur.rows.push(...rows); } catch { /* not results */ }
        buf = null;
      }
    }
  }
  const rows = files.flatMap((f) => f.rows.map((x) => ({ ...x, test_file: f.file })));
  const failed = rows.filter((x) => String(x.RESULT).toLowerCase() === 'fail');
  failures.push(...failed.map((x) => ({
    step: 'test', test_file: x.test_file, policy: x.POLICY, rule: x.RULE || undefined, resource: x.RESOURCE, result: x.RESULT, reason: x.REASON,
  })));
  const errs = errorsOf(r);
  warnings.push(...warningsOf(r));
  // A file that breaks the run is the last one loaded, with no results.
  const last = files[files.length - 1];
  const stoppedAt = errs.length && last && !last.rows.length ? last.file : '';
  if (r.status !== 0 && !failed.length) {
    toolErrors.push(`kyverno test exited ${r.status} without a failing test${stoppedAt ? ` at ${stoppedAt}` : ''}${errs.length ? ': ' + errs.join('; ') : ''}${legacyHint(errs)}`);
  } else if (errs.length) {
    toolErrors.push(`kyverno test: ${errs.join('; ')}${legacyHint(errs)}`);
  }
  const empty = files.filter((f) => !f.rows.length && f.file !== stoppedAt).map((f) => f.file);
  report.test = files;
  Object.assign(out, {
    tests_from: env.TESTS_FROM,
    test_folders: testDirs,
    test_files: files.length,
    tests_run: rows.length,
    tests_failed: failed.length,
    test_files_without_results: empty.length ? empty : undefined,
  });
}

// ── kyverno apply ────────────────────────────────────────────────────────────
if (applyOn) {
  const args = ['apply', ...policies, ...resources.flatMap((p) => ['--resource', p]), ...applyOpts.kept, '--policy-report', '--output-format', 'json', '--remove-color'];
  log(`kyverno ${version} (${binFrom}) apply of ${plural(policies.length, 'policy path')} to ${plural(resources.length, 'resource path')}${applyOpts.kept.length ? ', options: ' + applyOpts.kept.join(' ') : ''}`);
  const r = run(bin, args);
  record(args, r);
  if (r.status === null) fail(`kyverno apply did not finish (${r.error || r.signal}), see .har/artifacts/kyverno-check/kyverno.log`, base);
  let rep = null;
  for (const l of (r.stdout || '').split('\n')) {
    if (!l.startsWith('{')) continue;
    try { const p = JSON.parse(l); if (p && p.summary) { rep = p; break; } } catch { /* not the report */ }
  }
  const errs = errorsOf(r);
  warnings.push(...warningsOf(r));
  const results = (rep && rep.results) || [];
  const bad = results.filter((x) => x.result === 'fail' || x.result === 'error');
  failures.push(...bad.map((x) => ({
    step: 'apply', policy: x.policy, rule: x.rule || undefined,
    resource: (x.resources || []).map((o) => [o.kind, o.namespace, o.name].filter(Boolean).join('/')).join(', '),
    result: x.result, message: String(x.message || '').replace(/\s+/g, ' ').slice(0, 300),
  })));
  if (!rep) {
    toolErrors.push(`kyverno apply exited ${r.status} without a policy report${errs.length ? ': ' + errs.join('; ') : ''}${legacyHint(errs)}`);
  } else if (r.status !== 0 && !bad.length) {
    toolErrors.push(`kyverno apply exited ${r.status} with no failing result${errs.length ? ': ' + errs.join('; ') : ''}`);
  }
  report.apply = rep;
  const s = (rep && rep.summary) || {};
  Object.assign(out, {
    apply_policies: policies,
    apply_resources: resources,
    apply_summary: rep ? { pass: s.pass || 0, fail: s.fail || 0, warn: s.warn || 0, error: s.error || 0, skip: s.skip || 0 } : undefined,
    apply_exit: r.status,
  });
}

fs.writeFileSync(env.RUN_LOG, logParts.join('\n'));
fs.writeFileSync(env.REPORT_PATH, JSON.stringify(report, null, 2) + '\n');

const uniqueWarnings = [...new Set(warnings)];
const deprecated = uniqueWarnings.filter((w) => /deprecated/i.test(w)).length;
const notes = [];
if (unmatched.length) notes.push(`no path matches ${unmatched.join(', ')}`);
const ignored = [...testOpts.ignored, ...applyOpts.ignored];
if (ignored.length) notes.push(`output options ignored (the stage writes JSON): ${ignored.join(' ')}`);
if (out.test_files === 0 && !toolErrors.length) notes.push(`no ${env.TEST_FILE} under ${testDirs.join(', ')}, so no policy test ran`);
if (out.test_files_without_results) notes.push(`${plural(out.test_files_without_results.length, 'test file')} ran no test: ${out.test_files_without_results.join(', ')}`);
if (deprecated) notes.push(`${plural(deprecated, 'policy file')} use${deprecated === 1 ? 's' : ''} a deprecated Kyverno policy type, see warnings`);
const tf = failures.filter((f) => f.step === 'test').length;
const af = failures.filter((f) => f.step === 'apply').length;
const status = toolErrors.length && !failures.length ? 'error' : failures.length ? 'fail' : 'pass';
summary({
  status,
  ...out,
  options: testOpts.kept.length || applyOpts.kept.length ? { test: testOpts.kept.length ? testOpts.kept : undefined, apply: applyOpts.kept.length ? applyOpts.kept : undefined } : undefined,
  total_ms: Date.now() - start,
  failures_count: failures.length,
  reason: status === 'fail' ? [tf && `${plural(tf, 'policy test')} failed`, af && `${plural(af, 'policy result')} failed in kyverno apply`].filter(Boolean).join(' and ') : undefined,
  error: status === 'error' ? toolErrors.join('; ') + ', see .har/artifacts/kyverno-check/kyverno.log' : undefined,
  tool_errors: status === 'fail' && toolErrors.length ? toolErrors : undefined,
  failures: failures.slice(0, 50),
  warnings: uniqueWarnings.length ? uniqueWarnings.slice(0, 20) : undefined,
  note: notes.length ? notes.join('; ') : undefined,
});
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "kyverno-check failed, see $REPORT_PATH and $RUN_LOG"
  exit 1
fi
log "Done"
exit 0
