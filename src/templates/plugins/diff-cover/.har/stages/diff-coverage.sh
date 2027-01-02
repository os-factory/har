#!/usr/bin/env bash
# Diff coverage check for an agent slot (Codecov's patch check, run locally).
# Runs the repo's tests with coverage, then diff-cover measures the lines this
# change adds or edits against the base branch, and fails when their coverage
# is below the target. The target comes from HARNESS_DIFF_COVER_TARGET, else
# the patch status in the repo's codecov.yml, else Codecov's default (auto).
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/diff-coverage.sh <agent-id>
#
# Prerequisite: diff-cover (pipx install diff-cover, or uv tool install
# diff-cover), or uvx or pipx to run a pinned version, and whatever the repo's
# tests need.
# See: ./.har/stages/DIFF-COVER.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: diff-coverage.sh <agent-id>}}"

log() { echo "==> [diff-coverage agent-$AGENT_ID] $*" >&2; }

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/diff-coverage"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
rm -f "$REPORT_PATH" "$ARTIFACT_DIR"/*.log "$ARTIFACT_DIR"/*.json "$ARTIFACT_DIR"/*.lcov

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" ARTIFACT_DIR="$ARTIFACT_DIR" REPORT_PATH="$REPORT_PATH" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const env = process.env;
const W = env.WORK_DIR;
const A = env.ARTIFACT_DIR;
const rel = (p) => path.relative(W, p) || '.';
const log = (m) => process.stderr.write(`==> [diff-coverage agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const scope = {};
const result = {};
const done = (o) => {
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ ...scope, ...result, ...o }, null, 2) + '\n');
  const { files, ...short } = result;
  process.stdout.write(JSON.stringify({
    stageId: 'diff-coverage', kind: 'test', agent_id: Number(env.AGENT_ID), ...scope, ...short, ...o,
    files: files && files.length ? files.slice(0, 20) : undefined, total_ms: Date.now() - start,
    artifacts: [{ path: '.har/artifacts/diff-coverage', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const error = (msg) => { done({ status: 'error', error: msg }); process.exit(1); };
const exists = (p) => fs.existsSync(path.join(W, p));
const git = (args) => spawnSync('git', args, { cwd: W, encoding: 'utf8' });

// ── Settings ─────────────────────────────────────────────────────────────────
const pct = (v) => (v === undefined || v === null || v === '' ? null : String(v).trim().replace(/%$/, ''));
const targetSet = pct(env.HARNESS_DIFF_COVER_TARGET);
if (targetSet !== null && targetSet !== 'auto' && !(/^\d+(\.\d+)?$/.test(targetSet) && Number(targetSet) <= 100)) {
  error(`HARNESS_DIFF_COVER_TARGET must be a percentage from 0 to 100, such as 80, or auto (got '${env.HARNESS_DIFF_COVER_TARGET}')`);
}

// ── The repo's Codecov config: coverage.status.patch and ignore ───────────────
// A small reader for the few keys used here, so the stage needs no YAML library.
const CONFIGS = ['', 'dev/', '.github/'].flatMap((d) => ['codecov.yml', '.codecov.yml', 'codecov.yaml', '.codecov.yaml'].map((f) => d + f));
const configPath = CONFIGS.find(exists) || null;
function readCodecov(text) {
  const lines = text.split('\n').map((raw) => raw.replace(/\s+#.*$/, '').replace(/\t/g, '  ')).filter((l) => l.trim() && !/^\s*#/.test(l));
  const indent = (l) => l.match(/^ */)[0].length;
  const scalar = (v) => v.trim().replace(/^["']|["']$/g, '');
  // The block under `key:` found inside lines[from..to), at any deeper indent than `under` (-1: top level).
  const child = (from, to, key, under) => {
    for (let i = from; i < to; i++) {
      const l = lines[i];
      if (indent(l) <= under) break;
      const m = l.match(/^(\s*)([\w.-]+|"[^"]+"|'[^']+'):\s*(.*)$/);
      if (!m || scalar(m[2]) !== key || (under < 0 && m[1].length)) continue;
      const ind = m[1].length;
      let end = i + 1;
      while (end < to && indent(lines[end]) > ind) end++;
      return { i, end, ind, value: m[3].trim() };
    }
    return null;
  };
  const keys = (blk) => {
    const out = [];
    let ind = null;
    for (let i = blk.i + 1; i < blk.end; i++) {
      const m = lines[i].match(/^(\s*)([\w.-]+|"[^"]+"|'[^']+'):\s*(.*)$/);
      if (!m) continue;
      if (ind === null) ind = m[1].length;
      if (m[1].length === ind) out.push(scalar(m[2]));
    }
    return out;
  };
  const cfg = { patch: 'unset', ignore: [] };
  const cov = child(0, lines.length, 'coverage', -1);
  const status = cov && child(cov.i + 1, cov.end, 'status', cov.ind);
  if (status && /^(false|off|no)$/i.test(status.value)) cfg.patch = 'off';
  const patch = status && child(status.i + 1, status.end, 'patch', status.ind);
  if (patch) {
    if (/^(false|off|no)$/i.test(patch.value)) cfg.patch = 'off';
    else if (/^(true|on|yes|)$/i.test(patch.value)) {
      const names = keys(patch);
      const name = names.includes('default') ? 'default' : names[0];
      cfg.patch = 'on';
      if (name) {
        const s = child(patch.i + 1, patch.end, name, patch.ind);
        const val = (k) => { const b = child(s.i + 1, s.end, k, s.ind); return b ? scalar(b.value) : undefined; };
        cfg.status = name;
        cfg.statuses = names;
        cfg.target = val('target');
        cfg.threshold = val('threshold');
        cfg.informational = /^(true|yes|on)$/i.test(val('informational') || '');
      }
    }
  }
  // flag_management.default_rules.statuses: a list item `- type: patch` with its own target.
  const fm = cfg.patch === 'unset' && child(0, lines.length, 'flag_management', -1);
  const rules = fm && child(fm.i + 1, fm.end, 'default_rules', fm.ind);
  const sts = rules && child(rules.i + 1, rules.end, 'statuses', rules.ind);
  if (sts) {
    const items = [];
    for (let i = sts.i + 1; i < sts.end; i++) {
      const m = lines[i].match(/^(\s*)-\s*(.*)$/);
      if (m) items.push({});
      const kv = (m ? m[2] : lines[i]).match(/^\s*([\w.-]+):\s*(.*)$/);
      if (kv && items.length) items[items.length - 1][kv[1]] = scalar(kv[2]);
    }
    const item = items.find((x) => x.type === 'patch');
    if (item) {
      cfg.patch = 'on';
      cfg.status = item.name || 'flag_management patch';
      cfg.target = item.target;
      cfg.threshold = item.threshold;
      cfg.informational = /^(true|yes|on)$/i.test(item.informational || '');
    }
  }
  const ign = child(0, lines.length, 'ignore', -1);
  if (ign) {
    const inline = ign.value.match(/^\[(.*)\]$/);
    if (inline) cfg.ignore = inline[1].split(',').map(scalar).filter(Boolean);
    else for (let i = ign.i + 1; i < ign.end; i++) { const m = lines[i].match(/^\s*-\s*(.+)$/); if (m) cfg.ignore.push(scalar(m[1])); }
  }
  return cfg;
}
const codecov = configPath ? readCodecov(fs.readFileSync(path.join(W, configPath), 'utf8')) : null;

// Target: the setting, else codecov.yml's patch status, else Codecov's default (auto).
let target = 'auto', targetFrom = 'default', threshold = 0, blocking = true, note = null;
if (targetSet !== null) { target = targetSet; targetFrom = 'HARNESS_DIFF_COVER_TARGET'; }
else if (codecov) {
  targetFrom = configPath;
  if (codecov.patch === 'off') { blocking = false; note = `${configPath} turns Codecov's patch check off`; }
  if (codecov.target !== undefined) target = pct(codecov.target);
  if (codecov.threshold !== undefined) threshold = Number(pct(codecov.threshold)) || 0;
  if (codecov.informational) { blocking = false; note = `the patch check in ${configPath} is informational`; }
  if (target !== 'auto' && !/^\d+(\.\d+)?$/.test(target)) error(`${configPath} sets patch target '${codecov.target}', which is neither a percentage nor auto. Set HARNESS_DIFF_COVER_TARGET, see .har/stages/DIFF-COVER.md`);
}
Object.assign(scope, { target_from: targetFrom, codecov_status: codecov && codecov.status ? codecov.status : undefined });

// ── Base branch ──────────────────────────────────────────────────────────────
let compare = env.HARNESS_DIFF_COVER_COMPARE_BRANCH || '';
if (!compare) {
  const head = git(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']).stdout.trim();
  compare = [head, 'origin/main', 'origin/master', 'main', 'master'].find((b) => b && git(['rev-parse', '-q', '--verify', `${b}^{commit}`]).status === 0) || '';
}
if (!compare) error('no base branch to compare with: no origin/HEAD, origin/main, origin/master, main or master. Set HARNESS_DIFF_COVER_COMPARE_BRANCH to the branch pull requests merge into, see .har/stages/DIFF-COVER.md');
if (git(['rev-parse', '-q', '--verify', `${compare}^{commit}`]).status !== 0) error(`HARNESS_DIFF_COVER_COMPARE_BRANCH '${compare}' is not a branch or commit in this repo`);
scope.compare_branch = compare;

// ── The coverage command ─────────────────────────────────────────────────────
let command = env.HARNESS_DIFF_COVER_COMMAND || '';
let commandFrom = command ? 'HARNESS_DIFF_COVER_COMMAND' : 'default';
if (!command) {
  let scripts = {};
  try { scripts = JSON.parse(fs.readFileSync(path.join(W, 'package.json'), 'utf8')).scripts || {}; } catch {}
  const script = ['test:coverage', 'coverage', 'test:cov', 'test-coverage'].find((s) => scripts[s]);
  const py = env.PYTHON_BIN || 'python3';
  if (script) command = `npm run ${script}`;
  else if (exists('go.mod')) command = `${env.GO_BIN || 'go'} test -coverprofile=coverage.out ./...`;
  else if ((exists('pyproject.toml') || exists('setup.py') || exists('pytest.ini') || exists('setup.cfg')) &&
    spawnSync(py, ['-c', 'import pytest_cov'], { cwd: W }).status === 0) command = `${py} -m pytest --cov --cov-report=xml`;
  else error('no coverage command: set HARNESS_DIFF_COVER_COMMAND to the command the repo\'s CI runs to write its coverage report, see .har/stages/DIFF-COVER.md');
}
Object.assign(scope, { command, command_from: commandFrom });

// diff-cover on PATH, else a pinned version run by uvx or pipx. A set version prefers the pinned run.
const which = (bin) => spawnSync('bash', ['-c', `command -v ${bin}`]).status === 0;
const version = env.HARNESS_DIFF_COVER_VERSION || '12.1.3';
if (!/^\d+(\.\d+)*$/.test(version)) error(`HARNESS_DIFF_COVER_VERSION must be a version such as 12.1.3 (got '${version}')`);
const pinned = which('uvx') ? ['uvx', '--from', `diff-cover==${version}`, 'diff-cover']
  : which('pipx') ? ['pipx', 'run', '--spec', `diff-cover==${version}`, 'diff-cover'] : null;
const dcCmd = (env.HARNESS_DIFF_COVER_VERSION && pinned) || (which('diff-cover') ? ['diff-cover'] : pinned);
if (!dcCmd) error('diff-cover is not installed, and neither uvx nor pipx is there to run it. Install it with `pipx install diff-cover` or `uv tool install diff-cover`, see .har/stages/DIFF-COVER.md');
const dcVersion = spawnSync(dcCmd[0], [...dcCmd.slice(1), '--version'], { cwd: W, encoding: 'utf8' });
if (dcVersion.status !== 0) error(`${dcCmd.join(' ')} --version failed: ${`${dcVersion.stderr || ''}`.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
Object.assign(scope, { diff_cover: dcCmd.join(' '), diff_cover_version: (dcVersion.stdout.match(/[\d.]+/) || [null])[0] });

// ── Coverage reports ─────────────────────────────────────────────────────────
const SKIP = new Set(['.git', 'node_modules', '.har', '.venv', 'venv', '.tox', 'vendor', '.gradle', '.idea']);
function walk(dir, depth, out) {
  if (depth > 8) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(p, depth + 1, out); } else out.push(p);
  }
  return out;
}
const head = (p) => { try { const b = Buffer.alloc(400); const f = fs.openSync(p, 'r'); const n = fs.readSync(f, b, 0, 400, 0); fs.closeSync(f); return b.toString('utf8', 0, n); } catch { return ''; } };
const kindOf = (p) => {
  const h = head(p);
  if (/^mode: (set|count|atomic)/.test(h)) return 'go';
  if (/^(TN:|SF:)/m.test(h)) return 'lcov';
  if (/<coverage[\s>]/.test(h) && /line-rate|lines-valid/.test(h)) return 'cobertura';
  if (/<coverage[\s>]/.test(h) && /clover/i.test(h)) return 'clover';
  if (/<report[\s>]/.test(h) && /jacoco|JACOCO/.test(h)) return 'jacoco';
  return null;
};
const NAMES = /(^|\/)(lcov\.info|[^/]*\.lcov|coverage\.xml|cobertura[^/]*\.xml|clover\.xml|jacoco[^/]*\.xml|coverage\.(out|txt)|cover\.out|[^/]*\.coverprofile|profile\.cov|c\.out)$/;
// A report counts only when this run wrote it: new, or changed since this snapshot.
const mtime = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return null; } };
const setReports = env.HARNESS_DIFF_COVER_REPORTS ? env.HARNESS_DIFF_COVER_REPORTS.split(/\s+/).filter(Boolean).map((r) => path.resolve(W, r)) : null;
const snapshot = new Map((setReports || walk(W, 0, []).filter((p) => NAMES.test(rel(p)))).map((p) => [p, mtime(p)]));
const fresh = (p) => mtime(p) !== null && (!snapshot.has(p) || snapshot.get(p) !== mtime(p));
log(`${command} (log: .har/artifacts/diff-coverage/coverage.log)`);
const covLog = path.join(A, 'coverage.log');
const fd = fs.openSync(covLog, 'w');
fs.writeSync(fd, `$ ${command}\n`);
const run = spawnSync('bash', ['-c', command], { cwd: W, stdio: ['ignore', fd, fd] });
fs.closeSync(fd);
const runExit = run.status === null ? 1 : run.status;
if (runExit !== 0) {
  // The run's own error lines (a failing test, a build error), else the end of the log.
  const logLines = fs.readFileSync(covLog, 'utf8').replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const errs = [...new Set(logLines.filter((l) => /^(FAIL\b|--- FAIL|Error:|\w*Error:|E\s{2,}|FAILED\b|✗|×|\[ERROR\])/.test(l)))];
  const tail = (errs.length ? errs.slice(0, 4) : logLines.slice(-6)).join(' | ');
  error(runExit === 127
    ? `the coverage command was not found: ${command}. Install what it needs, or set HARNESS_DIFF_COVER_COMMAND, see .har/artifacts/diff-coverage/coverage.log`
    : `the coverage command failed (exit ${runExit}) before diff coverage could be measured: ${tail.slice(0, 500)}. See .har/artifacts/diff-coverage/coverage.log`);
}

let reports;
if (setReports) {
  reports = setReports;
  const missing = reports.filter((r) => !fresh(r));
  if (missing.length) error(`the coverage command did not write ${missing.map(rel).join(', ')} (HARNESS_DIFF_COVER_REPORTS). See .har/artifacts/diff-coverage/coverage.log`);
} else {
  reports = walk(W, 0, []).filter((p) => NAMES.test(rel(p)) && fresh(p) && kindOf(p));
  if (!reports.length) error('the coverage command wrote no coverage report (LCOV, Cobertura, Clover, JaCoCo XML or a Go cover profile). Make it write one, or set HARNESS_DIFF_COVER_REPORTS, see .har/stages/DIFF-COVER.md');
}
const unknown = reports.filter((r) => !kindOf(r));
if (unknown.length) error(`${unknown.map(rel).join(', ')} is not an LCOV, Cobertura, Clover, JaCoCo XML or Go cover profile report`);

// Go cover profiles name files by import path: convert them to LCOV with repo paths.
const modules = walk(W, 0, []).filter((p) => path.basename(p) === 'go.mod').map((p) => {
  const m = fs.readFileSync(p, 'utf8').match(/^module\s+(\S+)/m);
  return m ? { mod: m[1], dir: path.dirname(p) } : null;
}).filter(Boolean).sort((a, b) => b.mod.length - a.mod.length);
const goToLcov = (p) => {
  const files = new Map();
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^(.+\.go):(\d+)\.\d+,(\d+)\.\d+ \d+ (\d+)$/);
    if (!m) continue;
    const mod = modules.find((x) => m[1].startsWith(x.mod + '/'));
    const file = mod ? path.join(mod.dir, m[1].slice(mod.mod.length + 1)) : path.resolve(W, m[1]);
    if (!files.has(file)) files.set(file, new Map());
    const hits = files.get(file);
    for (let l = Number(m[2]); l <= Number(m[3]); l++) hits.set(l, Math.max(hits.get(l) || 0, Number(m[4])));
  }
  let out = '';
  for (const [file, hits] of files) {
    out += `SF:${file}\n`;
    for (const [l, n] of [...hits].sort((a, b) => a[0] - b[0])) out += `DA:${l},${n}\n`;
    out += `LF:${hits.size}\nLH:${[...hits.values()].filter((n) => n > 0).length}\nend_of_record\n`;
  }
  const dest = path.join(A, rel(p).replace(/[\\/]/g, '_') + '.lcov');
  fs.writeFileSync(dest, out);
  return dest;
};
const inputs = reports.map((r) => (kindOf(r) === 'go' ? goToLcov(r) : r));
result.reports = reports.map(rel);

// Overall line coverage of the reports, the stand-in for the base commit's coverage when the target is auto.
function lineTotals(p) {
  const t = fs.readFileSync(p, 'utf8');
  const k = kindOf(p);
  const sum = (re) => [...t.matchAll(re)].reduce((s, m) => s + Number(m[1]), 0);
  if (k === 'lcov') return { valid: sum(/^LF:(\d+)/gm), covered: sum(/^LH:(\d+)/gm) };
  if (k === 'cobertura') {
    const v = t.match(/<coverage[^>]*\blines-valid="(\d+)"/), c = t.match(/<coverage[^>]*\blines-covered="(\d+)"/);
    if (v && c) return { valid: Number(v[1]), covered: Number(c[1]) };
    const r = t.match(/<coverage[^>]*\bline-rate="([\d.]+)"/);
    return r ? { valid: 1000, covered: Math.round(Number(r[1]) * 1000) } : { valid: 0, covered: 0 };
  }
  if (k === 'clover') {
    const m = t.match(/<project[\s\S]*?<metrics[^>]*\bstatements="(\d+)"[^>]*\bcoveredstatements="(\d+)"/);
    return m ? { valid: Number(m[1]), covered: Number(m[2]) } : { valid: 0, covered: 0 };
  }
  if (k === 'jacoco') {
    const all = [...t.matchAll(/<counter type="LINE" missed="(\d+)" covered="(\d+)"\/>/g)];
    const last = all[all.length - 1];
    return last ? { valid: Number(last[1]) + Number(last[2]), covered: Number(last[2]) } : { valid: 0, covered: 0 };
  }
  return { valid: 0, covered: 0 };
}

// ── diff-cover ───────────────────────────────────────────────────────────────
const exclude = [];
for (const g of (codecov ? codecov.ignore : [])) {
  const p = g.replace(/^\^/, '').replace(/\$$/, '').replace(/^\.?\//, '');
  exclude.push(p);
  if (!/[*?]/.test(p) && !/\.\w+$/.test(p)) exclude.push(p.replace(/\/$/, '') + '/*');
}
if (exclude.length) result.excluded = exclude;
const jsonPath = path.join(A, 'diff-cover.json');
const args = [...inputs, `--compare-branch=${compare}`, '--include-untracked', '--branch-coverage', `--format=json:${jsonPath}`, ...(exclude.length ? ['--exclude', ...exclude] : [])];
log(`diff-cover against ${compare} (log: .har/artifacts/diff-coverage/diff-cover.log)`);
const dc = spawnSync(dcCmd[0], [...dcCmd.slice(1), ...args], { cwd: W, encoding: 'utf8' });
fs.writeFileSync(path.join(A, 'diff-cover.log'), `$ ${dcCmd.join(' ')} ${args.join(' ')}\n${dc.stdout || ''}${dc.stderr || ''}`);
let data = null;
try { data = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch {}
if (!data) {
  const why = `${dc.stderr || ''}`.trim().split('\n').filter((l) => l.trim() && !/^\s|^Traceback|^The above/.test(l)).slice(-2).join(' ');
  error(`diff-cover failed (exit ${dc.status}): ${why.slice(0, 400) || 'see the log'}. See .har/artifacts/diff-coverage/diff-cover.log`);
}

const measured = data.total_num_lines || 0;
const missing = data.total_num_violations || 0;
const files = Object.entries(data.src_stats || {}).map(([file, s]) => ({
  file, percent_covered: s.percent_covered, missing_lines: s.violation_lines || [],
})).sort((a, b) => b.missing_lines.length - a.missing_lines.length);
const diffCoverage = measured ? Math.round(((measured - missing) / measured) * 1000) / 10 : null;
Object.assign(result, { diff_coverage: diffCoverage, changed_lines_measured: measured, changed_lines_missing: missing, files });

let goal = target;
if (target === 'auto') {
  const t = inputs.map(lineTotals).reduce((a, b) => ({ valid: a.valid + b.valid, covered: a.covered + b.covered }), { valid: 0, covered: 0 });
  result.project_coverage = t.valid ? Math.round((t.covered / t.valid) * 1000) / 10 : null;
  goal = result.project_coverage;
}
const effective = goal === null ? null : Math.max(0, Number(goal) - threshold);
Object.assign(result, { target: target === 'auto' ? 'auto' : Number(target), threshold: threshold || undefined, effective_target: effective, blocking });

const missingText = files.filter((f) => f.missing_lines.length).slice(0, 3)
  .map((f) => `${f.file} line${f.missing_lines.length === 1 ? '' : 's'} ${f.missing_lines.slice(0, 8).join(', ')}${f.missing_lines.length > 8 ? ', ...' : ''}`).join('; ');
const targetText = target === 'auto'
  ? `the project's ${effective}% (target auto${threshold ? `, threshold ${threshold}%` : ''} from ${targetFrom})`
  : `the target ${effective}%${threshold ? ` (${target}% less threshold ${threshold}%)` : ''} from ${targetFrom}`;

if (!measured) {
  done({ status: 'pass', reason: `no changed line against ${compare} is measured by the coverage report, so there is no diff coverage to check` });
} else if (effective === null) {
  error('the target is auto but the coverage reports have no line totals to take the project coverage from. Set HARNESS_DIFF_COVER_TARGET, see .har/stages/DIFF-COVER.md');
} else if (diffCoverage + 1e-9 < effective) {
  const reason = `diff coverage ${diffCoverage}% is below ${targetText}: ${missing} of ${measured} changed lines not covered: ${missingText}`;
  if (blocking) done({ status: 'fail', reason });
  else done({ status: 'pass', reason: `${note}, so this passes: ${reason}`, note });
} else {
  done({ status: 'pass', reason: `diff coverage ${diffCoverage}% meets ${targetText}: ${measured - missing} of ${measured} changed lines covered`, note: note || undefined });
}
JS

if [ "$STAGE_EXIT" != "0" ]; then
  log "diff coverage failed, see $REPORT_PATH"
  exit 1
fi
log "Done"
exit 0
