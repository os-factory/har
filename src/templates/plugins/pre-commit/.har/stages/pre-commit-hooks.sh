#!/usr/bin/env bash
# pre-commit check for an agent slot.
# Runs the hooks in the repo's .pre-commit-config.yaml on the slot's work dir
# the way CI runs them (`pre-commit run --all-files`), plus on the new files
# the agent has not committed yet, and fails when a hook fails or rewrites a
# file. Each failing hook is reported with its id, the files it changed and
# its output.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/pre-commit-hooks.sh <agent-id>
#
# Prerequisite: pre-commit (pipx install pre-commit, or uv tool install
# pre-commit), or uvx or pipx to run a pinned version, and the tools the
# repo's `language: system` hooks call.
# See: ./.har/stages/PRE-COMMIT.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"

AGENT_ID="${1:-${AGENT_ID:?Usage: pre-commit-hooks.sh <agent-id>}}"
# Split like a shell does, so quotes in a CI command group words. xargs reads them.
ARGS_LINES="$(printf '%s' "${HARNESS_PRE_COMMIT_ARGS:-}" | xargs printf '%s\n' 2>/dev/null)" ||
  { echo "Error: HARNESS_PRE_COMMIT_ARGS has an unmatched quote (got '${HARNESS_PRE_COMMIT_ARGS:-}')." >&2; exit 1; }

ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/pre-commit-hooks"
mkdir -p "$ARTIFACT_DIR"
REPORT_PATH="$ARTIFACT_DIR/report.json"
rm -f "$REPORT_PATH" "$ARTIFACT_DIR"/*.log

WORK_DIR="$WORK_DIR" AGENT_ID="$AGENT_ID" ARTIFACT_DIR="$ARTIFACT_DIR" REPORT_PATH="$REPORT_PATH" ARGS_LINES="$ARGS_LINES" \
node - <<'JS' && STAGE_EXIT=0 || STAGE_EXIT=$?
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const env = process.env;
const W = env.WORK_DIR;
const A = env.ARTIFACT_DIR;
const log = (m) => process.stderr.write(`==> [pre-commit-hooks agent-${env.AGENT_ID}] ${m}\n`);
const start = Date.now();
const scope = {};
const done = (o) => {
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({ ...scope, ...o }, null, 2) + '\n');
  process.stdout.write(JSON.stringify({
    stageId: 'pre-commit-hooks', kind: 'test', agent_id: Number(env.AGENT_ID), ...scope, ...o,
    total_ms: Date.now() - start,
    artifacts: [{ path: '.har/artifacts/pre-commit-hooks', kind: 'directory' }],
  }, null, 2) + '\n');
  process.exitCode = o.status === 'pass' ? 0 : 1;
};
const error = (msg) => { done({ status: 'error', error: msg }); process.exit(1); };
const git = (args) => spawnSync('git', args, { cwd: W, encoding: 'utf8', maxBuffer: 256 << 20 });
const which = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;

// ── Settings ─────────────────────────────────────────────────────────────────
const version = env.HARNESS_PRE_COMMIT_VERSION || '4.7.0';
if (!/^\d+\.\d+\.\d+$/.test(version)) error(`HARNESS_PRE_COMMIT_VERSION must be a release number such as 4.7.0 (got '${version}')`);
const config = env.HARNESS_PRE_COMMIT_CONFIG || ['.pre-commit-config.yaml', '.pre-commit-config.yml'].find((c) => fs.existsSync(path.join(W, c))) || '.pre-commit-config.yaml';
if (path.isAbsolute(config) || config.split(/[\\/]/).includes('..')) error(`HARNESS_PRE_COMMIT_CONFIG '${config}' must be a path inside the repo`);
if (!fs.existsSync(path.join(W, config))) {
  error(`no pre-commit config at ${config}${env.HARNESS_PRE_COMMIT_CONFIG ? ' (HARNESS_PRE_COMMIT_CONFIG)' : ''}: add .pre-commit-config.yaml or set HARNESS_PRE_COMMIT_CONFIG to the config CI runs`);
}
const args = (env.ARGS_LINES || '').split('\n').filter(Boolean);
if (args[0] === 'run') args.shift();
for (const a of args) {
  if (/^(-a|--all-files|--files|--from-ref|--source|-s|--to-ref|--origin|-o|--color|-c|--config|--help|-h)(=|$)/.test(a)) {
    error(`HARNESS_PRE_COMMIT_ARGS cannot set ${a}: the stage picks the files, the config (HARNESS_PRE_COMMIT_CONFIG) and the output itself`);
  }
}
const scopeSet = env.HARNESS_PRE_COMMIT_FILES || 'all';
if (!/^(all|changed)$/.test(scopeSet)) error(`HARNESS_PRE_COMMIT_FILES takes all or changed (got '${scopeSet}')`);
const skip = (env.HARNESS_PRE_COMMIT_SKIP || '').split(',').map((s) => s.trim()).filter(Boolean);
Object.assign(scope, { config, files_scope: scopeSet, ...(args.length ? { args } : {}), ...(skip.length ? { skipped_hooks: skip } : {}) });

// pre-commit on PATH, else a pinned version run by uvx or pipx. A set version prefers the pinned run.
const pinned = which('uvx') ? ['uvx', '--from', `pre-commit==${version}`, 'pre-commit']
  : which('pipx') ? ['pipx', 'run', '--spec', `pre-commit==${version}`, 'pre-commit'] : null;
const pc = (env.HARNESS_PRE_COMMIT_VERSION && pinned) || (which('pre-commit') ? ['pre-commit'] : pinned);
if (!pc) error('pre-commit is not installed, and neither uvx nor pipx is there to run it. Install it with `pipx install pre-commit` or `uv tool install pre-commit`, see .har/stages/PRE-COMMIT.md');
const v = spawnSync(pc[0], [...pc.slice(1), '--version'], { cwd: W, encoding: 'utf8' });
if (v.status !== 0) error(`${pc.join(' ')} --version failed: ${`${v.stderr || ''}${v.stdout || ''}`.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
Object.assign(scope, { pre_commit: pc.join(' '), pre_commit_version: (v.stdout.match(/\d+\.\d+\.\d+/) || [null])[0] });

// ── Snapshot the files a hook could rewrite ──────────────────────────────────
const lsDiff = (ref) => (git(['diff', '--name-only', '-z', ref]).stdout || '').split('\0').filter(Boolean);
const lsFiles = (extra) => (git(['ls-files', '-z', ...extra]).stdout || '').split('\0').filter(Boolean);
const hash = (f) => { try { return crypto.createHash('sha1').update(fs.readFileSync(path.join(W, f))).digest('hex'); } catch { return null; } };
// Modified tracked files and untracked files, hashed; everything else is clean against the index.
const dirty = () => new Map(lsFiles(['-m', '-o', '--exclude-standard']).map((f) => [f, hash(f)]));
const before = dirty();
const untracked = lsFiles(['-o', '--exclude-standard']).filter((f) => fs.existsSync(path.join(W, f)));

// ── Run the hooks ────────────────────────────────────────────────────────────
const runEnv = { ...process.env, ...(skip.length ? { SKIP: skip.join(',') } : {}) };
let runs = [['--all-files'], ...(untracked.length ? [['--files', ...untracked]] : [])];
// The files this change touched: those that differ from where the slot branched off the base branch, plus new untracked ones.
const head = (git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).stdout || '').trim();
const base = [head, 'origin/main', 'origin/master', 'main', 'master'].find((b) => b && git(['rev-parse', '--verify', '--quiet', `${b}^{commit}`]).status === 0);
const mb = base ? (git(['merge-base', base, 'HEAD']).stdout || '').trim() : '';
const changedFiles = [...new Set([...(mb ? lsDiff(mb) : []), ...before.keys()])].filter((f) => fs.existsSync(path.join(W, f)));
if (scopeSet === 'changed') {
  if (!base) error('HARNESS_PRE_COMMIT_FILES=changed needs a base branch to compare with: none of origin/HEAD, origin/main, origin/master, main or master exists');
  Object.assign(scope, { compare_branch: base, changed_files_checked: changedFiles.length });
  if (!changedFiles.length) { done({ status: 'pass', reason: `no file differs from ${base}, so there is nothing for the hooks to check` }); process.exit(0); }
  runs = [['--files', ...changedFiles]];
}
const hooks = new Map();
let logText = '';
for (const files of runs) {
  const n = files.length - 1;
  const label = files[0] === '--all-files' ? 'all tracked files' : scopeSet === 'changed' ? `${n} changed file${n === 1 ? '' : 's'}` : `${n} new untracked file${n === 1 ? '' : 's'}`;
  log(`pre-commit run on ${label}`);
  const cmd = [...pc.slice(1), 'run', '--color', 'never', '-c', config, ...args, ...files];
  const r = spawnSync(pc[0], cmd, { cwd: W, encoding: 'utf8', env: runEnv, maxBuffer: 256 << 20 });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  logText += `$ ${pc[0]} ${cmd.slice(0, cmd.length - files.length + 1).join(' ')}${files[0] === '--files' ? ` <${n} files>` : ''}\n${out}\n`;
  fs.writeFileSync(path.join(A, 'pre-commit.log'), logText);
  const unexpected = /^An (unexpected )?error has occurred: [\s\S]*/m.exec(out);
  if (unexpected) {
    const msg = unexpected[0].split('\n').map((l) => l.trim()).filter((l) => l && !/^Check the log at/.test(l)).slice(0, 8).join(' | ');
    error(`pre-commit stopped before the hooks ran on ${label}: ${msg.slice(0, 700)}. See .har/artifacts/pre-commit-hooks/pre-commit.log`);
  }
  // A hook line is "<name>....<status>", with "- hook id", "- exit code" and output after a failure.
  const lines = out.split('\n');
  let cur = null;
  for (const line of lines) {
    const m = /^(.+?)\.{3,}(?:\([^)]*\))?(Passed|Failed|Skipped)$/.exec(line);
    if (m) {
      const name = m[1];
      const prev = hooks.get(name);
      cur = { name, status: m[2], output: [] };
      if (!prev || prev.status !== 'Failed') hooks.set(name, prev && prev.status === 'Passed' && m[2] === 'Skipped' ? prev : cur);
      else cur = prev;
      continue;
    }
    if (!cur || cur.status !== 'Failed') continue;
    let d;
    if ((d = /^- hook id: (.+)$/.exec(line))) cur.id = d[1];
    else if ((d = /^- exit code: (-?\d+)$/.exec(line))) cur.exit_code = Number(d[1]);
    else if (/^- files were modified by this hook$/.test(line)) cur.modified_files = true;
    else if (line.trim() || cur.output.length) cur.output.push(line);
  }
  if (r.status !== 0 && ![...hooks.values()].some((h) => h.status === 'Failed')) {
    error(`pre-commit exited ${r.status} with no failing hook on ${label}: ${out.trim().split('\n').slice(-4).join(' | ').slice(0, 600)}. See .har/artifacts/pre-commit-hooks/pre-commit.log`);
  }
}

// Files the hooks rewrote: newly dirty, or dirty before with other content now.
const after = dirty();
const changed = [...after].filter(([f, h]) => !before.has(f) || before.get(f) !== h).map(([f]) => f);
// Output lines that name a file this change touched come first: the base branch may already fail a hook elsewhere.
const mine = changedFiles;
const aboutMine = (l) => mine.some((f) => l.includes(f));
const list = [...hooks.values()].map((h) => {
  const lines = h.output.join('\n').trim().split('\n').filter((l) => l.trim());
  const own = lines.filter(aboutMine);
  return { ...h, output: lines.slice(0, 40).join('\n') || undefined, ...(own.length ? { lines_about_changed_files: own.slice(0, 40) } : {}) };
});
const failed = list.filter((h) => h.status === 'Failed');
const ran = list.filter((h) => h.status !== 'Skipped');
Object.assign(scope, {
  hooks_run: ran.length, hooks_passed: list.filter((h) => h.status === 'Passed').length, hooks_failed: failed.length,
  hooks_skipped: list.length - ran.length, untracked_files_checked: untracked.length,
  ...(changed.length ? { files_changed_by_hooks: changed } : {}),
  hooks: list,
});

if (!list.length) error(`pre-commit printed no hook result: is ${config} empty? See .har/artifacts/pre-commit-hooks/pre-commit.log`);
if (failed.length) {
  const brief = (h) => {
    const first = (h.lines_about_changed_files || (h.output || '').split('\n')).map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' / ');
    return `${h.id || h.name}${first ? ` (${first.slice(0, 200)})` : ''}`;
  };
  const rewrote = failed.filter((h) => h.modified_files).map((h) => h.id || h.name);
  const parts = failed.filter((h) => !h.modified_files).map(brief);
  if (rewrote.length) {
    parts.push(`${rewrote.join(', ')} rewrote ${changed.length} file${changed.length === 1 ? '' : 's'}${changed.length ? ` (${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', …' : ''})` : ''}`);
  }
  const fix = rewrote.length ? '. The rewrites stay in the work dir: review them, keep them and verify again' : '';
  done({ status: 'fail', reason: `${failed.length} of ${ran.length} pre-commit hook${ran.length === 1 ? '' : 's'} failed: ${parts.join('; ')}${fix}` });
} else if (!ran.length) {
  done({ status: 'pass', reason: `every pre-commit hook was skipped (${list.length}): none had files to check${skip.length ? ', or it is in HARNESS_PRE_COMMIT_SKIP' : ''}` });
} else {
  done({ status: 'pass', reason: `${ran.length} pre-commit hook${ran.length === 1 ? '' : 's'} passed${list.length > ran.length ? `, ${list.length - ran.length} skipped` : ''}` });
}
JS
exit "$STAGE_EXIT"
