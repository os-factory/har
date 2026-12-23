import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import {
  HARNESS_ONLY_COMMIT_MESSAGE,
  checkCommitGate,
  formatVerifiedTreeMessage,
  isHarnessOnboardingPath,
  getHooksStatus,
  installHooks,
  isAgentWorktree,
  recordCommitAssociation,
  uninstallHooks,
} from '../src/core/hooks';
import { recordValidation, findValidation } from '../src/core/validations';
import { listGateSkips } from '../src/core/gate-skips';
import { resolveHarnessRoot } from '../src/harness/manifest';
import { ensureVerifyLine } from '../src/harness/verification';

function sh(cwd: string, command: string, env: NodeJS.ProcessEnv = {}): string {
  return execSync(command, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  }).trim();
}

function initRepo(gate?: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-hooks-'));
  sh(dir, 'git init -q -b main');
  sh(dir, 'git config user.email har@test.local');
  sh(dir, 'git config user.name har');
  fs.mkdirSync(path.join(dir, '.har'));
  fs.writeFileSync(path.join(dir, '.har', '.gitignore'), 'runs/\nvalidations/\n');
  fs.writeFileSync(
    path.join(dir, '.har', 'stages.json'),
    JSON.stringify({ version: '1', stages: [], ...(gate ? { commitGate: gate } : {}) }),
  );
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  sh(dir, 'git add -A');
  sh(dir, 'git commit -q -m init');
  return dir;
}

function addAgentWorktree(dir: string, id = 1): string {
  const worktree = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-hooks-wt-')), 'wt');
  sh(dir, `git worktree add -q "${worktree}" -b har-agent-${id}`);
  return worktree;
}

describe('checkCommitGate', () => {
  it('allows when nothing is staged beyond HEAD', () => {
    const dir = initRepo();
    expect(checkCommitGate(dir).exitCode).toBe(0);
  });

  it('blocks unverified staged changes in an agent worktree', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'changed\n');
    sh(worktree, 'git add -A');

    const result = checkCommitGate(worktree);
    expect(result.exitCode).toBe(1);
    expect(result.messages.join('\n')).toContain('commit blocked');
    expect(result.messages.join('\n')).toContain('har env verify');
  });

  it('names the files that differ from the last passing full verify (BE-4058)', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'changed\n');
    // The slot's install wrote a lockfile; verify hashed the working tree with it.
    fs.writeFileSync(path.join(worktree, 'package-lock.json'), '{}\n');
    recordValidation({ checkoutDir: worktree, harnessRoot: worktree, status: 'pass', full: true });
    sh(worktree, 'git add a.txt');

    const text = checkCommitGate(worktree).messages.join('\n');
    expect(text).toContain('commit blocked');
    expect(text).toMatch(/The last passing full verify \(tree [0-9a-f]{8}\) differs from this commit in:/);
    expect(text).toContain('package-lock.json (verified, not in this commit)');
    expect(text).not.toContain('a.txt');
  });

  it("never compares the main checkout with another slot's verify", () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'slot-only.txt'), 'slot\n');
    // Written in the slot and mirrored to the main checkout.
    recordValidation({ checkoutDir: worktree, harnessRoot: dir, status: 'pass', full: true });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    sh(dir, 'git add a.txt');

    const unrelated = checkCommitGate(dir).messages.join('\n');
    expect(unrelated).not.toContain('slot-only.txt');
    expect(unrelated).not.toContain('The last passing full verify');

    recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
    fs.writeFileSync(path.join(dir, 'late.txt'), 'x\n');
    sh(dir, 'git add late.txt');
    expect(checkCommitGate(dir).messages.join('\n')).toContain('late.txt (not in the verified tree)');
  });

  it('warns (exit 0) in the main checkout under default worktrees scope', () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    sh(dir, 'git add -A');

    const result = checkCommitGate(dir);
    expect(result.exitCode).toBe(0);
    expect(result.messages.join('\n')).toContain('warning');
  });

  it('blocks in the main checkout with scope=all', () => {
    const dir = initRepo({ scope: 'all' });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    sh(dir, 'git add -A');
    expect(checkCommitGate(dir).exitCode).toBe(1);
  });

  it('allows a batch with a passing full validation', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'verified change\n');
    const record = recordValidation({
      checkoutDir: worktree,
      harnessRoot: dir,
      status: 'pass',
      full: true,
      runId: '93892f28-0000-4000-8000-000000000000',
    });
    sh(worktree, 'git add -A');

    const result = checkCommitGate(worktree);
    expect(result.exitCode).toBe(0);
    // Both ids, labelled: the validation id is the Factory run id the proof and traces carry.
    expect(result.messages).toEqual([
      `har: tree ${record.treeHash.slice(0, 8)} verified — Factory run ${record.validationId.slice(0, 8)} (proof), verify run 93892f28 ✓`,
    ]);
  });

  it('formats the pass line with whichever ids the validation has', () => {
    expect(formatVerifiedTreeMessage('810a0e26ffff', { validationId: '8ec3a247aaaa', runId: '93892f28bbbb' })).toBe(
      'har: tree 810a0e26 verified — Factory run 8ec3a247 (proof), verify run 93892f28 ✓',
    );
    expect(formatVerifiedTreeMessage('810a0e26ffff', { validationId: '8ec3a247aaaa' })).toBe(
      'har: tree 810a0e26 verified — Factory run 8ec3a247 (proof) ✓',
    );
    expect(formatVerifiedTreeMessage('810a0e26ffff', {})).toBe('har: tree 810a0e26 verified ✓');
  });

  it('rejects fail and partial validations with specific messages', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);

    fs.writeFileSync(path.join(worktree, 'a.txt'), 'failed change\n');
    recordValidation({ checkoutDir: worktree, harnessRoot: dir, status: 'fail', full: true });
    sh(worktree, 'git add -A');
    expect(checkCommitGate(worktree).messages.join('\n')).toContain('FAILED');

    fs.writeFileSync(path.join(worktree, 'a.txt'), 'partial change\n');
    recordValidation({ checkoutDir: worktree, harnessRoot: dir, status: 'pass', full: false });
    sh(worktree, 'git add -A');
    const partial = checkCommitGate(worktree);
    expect(partial.exitCode).toBe(1);
    expect(partial.messages.join('\n')).toContain('partial verify');
    // No verify line here: running one would not be a verify, so the gate does not offer it.
    expect(partial.messages.join('\n')).not.toContain('--pipeline verify');
    ensureVerifyLine(worktree);
    expect(checkCommitGate(worktree).messages.join('\n')).toContain('har pipeline gate full --pipeline verify --agent');
  });

  it('partial staging of a verified batch is blocked', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'change one\n');
    fs.writeFileSync(path.join(worktree, 'b.txt'), 'change two\n');
    recordValidation({ checkoutDir: worktree, harnessRoot: dir, status: 'pass', full: true });

    sh(worktree, 'git add a.txt');
    expect(checkCommitGate(worktree).exitCode).toBe(1);
  });

  it('respects HAR_SKIP_GATE, disabled gate, warn mode, and non-harness repos', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'changed\n');
    sh(worktree, 'git add -A');

    process.env.HAR_SKIP_GATE = '1';
    try {
      // BE-3893: a skip needs a reason.
      expect(checkCommitGate(worktree).exitCode).toBe(1);
      process.env.HAR_SKIP_GATE_REASON = 'hotfix';
      expect(checkCommitGate(worktree).exitCode).toBe(0);
    } finally {
      delete process.env.HAR_SKIP_GATE;
      delete process.env.HAR_SKIP_GATE_REASON;
    }

    const disabled = initRepo({ enabled: false });
    fs.writeFileSync(path.join(disabled, 'a.txt'), 'changed\n');
    sh(disabled, 'git add -A');
    expect(checkCommitGate(disabled).exitCode).toBe(0);

    const warnRepo = initRepo({ mode: 'warn', scope: 'all' });
    fs.writeFileSync(path.join(warnRepo, 'a.txt'), 'changed\n');
    sh(warnRepo, 'git add -A');
    const warned = checkCommitGate(warnRepo);
    expect(warned.exitCode).toBe(0);
    expect(warned.messages.length).toBeGreaterThan(0);

    const plain = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-hooks-plain-'));
    sh(plain, 'git init -q');
    expect(checkCommitGate(plain).exitCode).toBe(0);
  });

  it('skips the gate during a merge', () => {
    const dir = initRepo({ scope: 'all' });
    sh(dir, 'git checkout -q -b feature');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'feature\n');
    sh(dir, 'git add -A && git commit -q -m feature');
    sh(dir, 'git checkout -q main');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'main\n');
    sh(dir, 'git add -A && git commit -q -m main');
    try {
      sh(dir, 'git merge feature');
    } catch {
      // conflict expected
    }

    const result = checkCommitGate(dir);
    expect(result.exitCode).toBe(0);
    expect(result.messages.join('\n')).toContain('merge/rebase');
  });
});

describe('checkCommitGate on the harness-only commit onboarding asks for', () => {
  function stageOnboardingFiles(dir: string, extra: Record<string, string> = {}): void {
    fs.mkdirSync(path.join(dir, '.har', 'stages'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HARNESS_PROJECT_NAME=demo\n');
    fs.writeFileSync(path.join(dir, '.har', 'stages', 'api-health.sh'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Agents\n');
    fs.appendFileSync(path.join(dir, '.gitignore'), '.env.agent.*\n');
    fs.mkdirSync(path.join(dir, '.claude', 'skills', 'har-wt'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'skills', 'har-wt', 'SKILL.md'), 'skill\n');
    for (const [file, content] of Object.entries(extra)) fs.writeFileSync(path.join(dir, file), content);
    sh(dir, 'git add -A');
  }

  it('gives one short line instead of the full warning in the main checkout (warn)', () => {
    const dir = initRepo({ mode: 'warn' });
    stageOnboardingFiles(dir);
    const result = checkCommitGate(dir);
    expect(result.exitCode).toBe(0);
    expect(result.messages).toEqual([HARNESS_ONLY_COMMIT_MESSAGE]);
  });

  it('keeps the full warning once the commit also changes project code', () => {
    const dir = initRepo({ mode: 'warn' });
    stageOnboardingFiles(dir, { 'a.txt': 'changed\n' });
    const text = checkCommitGate(dir).messages.join('\n');
    expect(text).toContain('no passing verification for this exact change batch');
  });

  it('does not change block mode: still blocked in a slot and with scope=all', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    stageOnboardingFiles(worktree);
    expect(checkCommitGate(worktree).exitCode).toBe(1);

    const all = initRepo({ scope: 'all' });
    stageOnboardingFiles(all);
    expect(checkCommitGate(all).exitCode).toBe(1);
  });

  it('still warns in full for a harness-only change in a warn-mode slot', () => {
    const dir = initRepo({ mode: 'warn' });
    const worktree = addAgentWorktree(dir);
    stageOnboardingFiles(worktree);
    expect(checkCommitGate(worktree).messages.join('\n')).toContain('no passing verification');
  });

  it('names off among the ways to configure the gate', () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    sh(dir, 'git add -A');
    expect(checkCommitGate(dir).messages.join('\n')).toContain('--commit-gate off|warn|block');
  });

  it('classifies only onboarding paths as harness files', () => {
    const managed = new Set(['.claude/skills/har-wt/SKILL.md']);
    for (const file of ['.har/stages.json', 'AGENTS.md', '.gitignore', '.claude/skills/har-wt/SKILL.md']) {
      expect(isHarnessOnboardingPath(file, managed)).toBe(true);
    }
    for (const file of ['src/a.ts', 'docs/AGENTS.md', 'pkg/.gitignore', '.claude/skills/mine/SKILL.md', '.harness/x']) {
      expect(isHarnessOnboardingPath(file, managed)).toBe(false);
    }
  });
});

describe('isAgentWorktree', () => {
  it('detects har-agent-N branches', () => {
    const dir = initRepo();
    expect(isAgentWorktree(dir)).toBe(false);
    const worktree = addAgentWorktree(dir, 3);
    expect(isAgentWorktree(worktree)).toBe(true);
  });

  it('detects current suffixed HAR session branches', () => {
    const dir = initRepo();
    sh(dir, 'git checkout -q -b main-ab12-har-agent-3-z9x8');
    expect(isAgentWorktree(dir)).toBe(true);
  });
});

describe('install/uninstall/status', () => {
  it('installs marked blocks, chains existing hooks, and uninstalls cleanly', () => {
    const dir = initRepo();
    const hooksDir = path.join(dir, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, 'pre-commit'), '#!/bin/sh\necho existing-hook\n', {
      mode: 0o755,
    });

    const result = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(result.preCommit).toBe('appended');
    expect(result.postCommit).toBe('created');

    const preCommit = fs.readFileSync(path.join(hooksDir, 'pre-commit'), 'utf8');
    expect(preCommit).toContain('echo existing-hook');
    expect(preCommit).toContain('har commit gate');
    expect(fs.existsSync(path.join(hooksDir, 'har-pre-commit'))).toBe(true);

    // reinstall is idempotent
    expect(installHooks({ repoPath: dir, harInvocation: 'har' }).preCommit).toBe('updated');
    const status = getHooksStatus(dir);
    expect(status.preCommitInstalled).toBe(true);
    expect(status.postCommitInstalled).toBe(true);
    expect(status.effectiveMode).toBe('warn');

    const removed = uninstallHooks(dir);
    expect(removed.removed).toBe(true);
    const after = fs.readFileSync(path.join(hooksDir, 'pre-commit'), 'utf8');
    expect(after).toContain('echo existing-hook');
    expect(after).not.toContain('har commit gate');
    expect(fs.existsSync(path.join(hooksDir, 'post-commit'))).toBe(false);
    expect(fs.existsSync(path.join(hooksDir, 'har-pre-commit'))).toBe(false);
  });

  it('with core.hooksPath set, installs the workers, wires nothing, and returns every block to add', () => {
    const dir = initRepo();
    sh(dir, 'git config core.hooksPath .githooks');
    const result = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(result.wiring).toBe('manual');
    expect(result.preCommit).toBeUndefined();
    expect(result.manualHooks?.map((h) => h.hook)).toEqual(['pre-commit', 'post-commit']);
    expect(result.huskyDir).toBeUndefined();
    expect(fs.existsSync(path.join(dir, '.githooks'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'har-pre-commit'))).toBe(true);
    expect(getHooksStatus(dir)).toMatchObject({ wiring: 'none', preCommitInstalled: false });

    const forced = installHooks({ repoPath: dir, force: true, harInvocation: 'har' });
    expect(forced.wiring).toBe('hooks-dir');
    expect(forced.hooksDir).toBe(path.join(dir, '.githooks'));
    expect(getHooksStatus(dir)).toMatchObject({ wiring: 'hooks-dir', preCommitInstalled: true });
  });

  it('under husky, the returned blocks reach workers that exist, and status sees them', () => {
    const dir = initRepo();
    // husky v9: core.hooksPath points at .husky/_, the user's hooks live in .husky/<name>.
    // .husky/_ is generated by `husky` on install, so it may not exist yet.
    sh(dir, 'git config core.hooksPath .husky/_');
    fs.mkdirSync(path.join(dir, '.husky'));

    const result = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(result.wiring).toBe('manual');
    expect(result.huskyDir).toBe(path.join(dir, '.husky'));
    const block = (name: string) => result.manualHooks?.find((h) => h.hook === name)?.block ?? '';
    expect(block('pre-commit')).toContain('$(git rev-parse --git-common-dir)/hooks/har-pre-commit');
    expect(block('post-commit')).toContain('$(git rev-parse --git-common-dir)/hooks/har-post-commit');

    // The block's target resolves, from the checkout, to a worker HAR wrote.
    const worker = sh(dir, 'printf %s "$(git rev-parse --git-common-dir)/hooks/har-pre-commit"');
    expect(fs.existsSync(path.resolve(dir, worker))).toBe(true);

    // Paste the blocks into husky's own hooks.
    fs.writeFileSync(path.join(dir, '.husky', 'pre-commit'), `${block('pre-commit')}\n`);
    fs.writeFileSync(path.join(dir, '.husky', 'post-commit'), `${block('post-commit')}\n`);
    const status = getHooksStatus(dir);
    expect(status).toMatchObject({ wiring: 'managed', preCommitInstalled: true, postCommitInstalled: true });
    expect(status.hookFiles['pre-commit']).toBe(path.join(dir, '.husky', 'pre-commit'));
  });

  it('--managed adds an idempotent block to husky\'s tracked hooks, and uninstall takes it out', () => {
    const dir = initRepo();
    sh(dir, 'git config core.hooksPath .husky/_');
    fs.mkdirSync(path.join(dir, '.husky'));
    fs.writeFileSync(path.join(dir, '.husky', 'pre-commit'), 'npx lint-staged\n', { mode: 0o644 });
    fs.chmodSync(path.join(dir, '.husky', 'pre-commit'), 0o644);

    const result = installHooks({ repoPath: dir, managed: true, harInvocation: 'har' });
    expect(result).toMatchObject({
      wiring: 'managed',
      hooksDir: path.join(dir, '.husky'),
      preCommit: 'appended',
      postCommit: 'created',
    });
    expect(result.commitMsg).toBeUndefined();
    const preCommit = fs.readFileSync(path.join(dir, '.husky', 'pre-commit'), 'utf8');
    expect(preCommit.startsWith('npx lint-staged\n')).toBe(true);
    // A tracked hook keeps its git mode; husky runs it with sh.
    expect(fs.statSync(path.join(dir, '.husky', 'pre-commit')).mode & 0o777).toBe(0o644);
    expect(preCommit).toContain('[ -x "$(git rev-parse --git-common-dir)/hooks/har-pre-commit" ]');
    // Nothing goes into husky's generated shims, or into .git/hooks.
    expect(fs.existsSync(path.join(dir, '.husky', '_'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-commit'))).toBe(false);

    expect(installHooks({ repoPath: dir, managed: true, harInvocation: 'har' }).preCommit).toBe('updated');
    expect(fs.readFileSync(path.join(dir, '.husky', 'pre-commit'), 'utf8')).toBe(preCommit);
    expect(getHooksStatus(dir)).toMatchObject({
      wiring: 'managed',
      preCommitInstalled: true,
      postCommitInstalled: true,
    });

    const removed = uninstallHooks(dir);
    expect(removed.removed).toBe(true);
    expect(removed.managedFiles).toEqual([
      path.join(dir, '.husky', 'pre-commit'),
      path.join(dir, '.husky', 'post-commit'),
    ]);
    // Byte for byte what it was, so uninstall leaves no diff in a tracked file.
    expect(fs.readFileSync(path.join(dir, '.husky', 'pre-commit'), 'utf8')).toBe('npx lint-staged\n');
    expect(fs.existsSync(path.join(dir, '.husky', 'post-commit'))).toBe(false);
    expect(getHooksStatus(dir).wiring).toBe('none');
  });

  it('--managed refuses without a husky directory, before writing anything', () => {
    const dir = initRepo();
    const install = () => installHooks({ repoPath: dir, managed: true, harInvocation: 'har' });
    expect(install).toThrow(/no \.husky\/ directory/);
    sh(dir, 'git config core.hooksPath .githooks');
    expect(install).toThrow(/not a husky directory/);
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'har-pre-commit'))).toBe(false);
  });

  it('a husky block is a no-op in a clone without HAR, and runs the workers in a linked worktree', () => {
    const dir = initRepo();
    sh(dir, 'git config core.hooksPath .husky/_');
    fs.mkdirSync(path.join(dir, '.husky'));
    installHooks({ repoPath: dir, managed: true, harInvocation: 'har' });
    // husky v9's shim, reduced to what matters: run the user's hook with sh -e.
    const shim = (root: string) => {
      fs.mkdirSync(path.join(root, '.husky', '_'), { recursive: true });
      for (const hook of ['pre-commit', 'post-commit']) {
        const script = `#!/bin/sh\nsh -e ".husky/${hook}" "$@"\n`;
        fs.writeFileSync(path.join(root, '.husky', '_', hook), script, { mode: 0o755 });
      }
    };
    sh(dir, 'git add .husky && git commit -q --no-verify -m husky');

    const clone = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-hooks-clone-'));
    sh(clone, `git clone -q "${dir}" .`);
    sh(clone, 'git config user.email har@test.local && git config user.name har && git config core.hooksPath .husky/_');
    shim(clone);
    fs.writeFileSync(path.join(clone, 'a.txt'), 'no har here\n');
    sh(clone, 'git add a.txt && git commit -q -m plain');

    // A linked worktree reaches the main checkout's workers through --git-common-dir.
    const worktree = addAgentWorktree(dir);
    shim(worktree);
    for (const hook of ['har-pre-commit', 'har-post-commit']) {
      const script = `#!/bin/sh\necho ${hook} >> "${dir}/ran.log"\n`;
      fs.writeFileSync(path.join(dir, '.git', 'hooks', hook), script, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'from the worktree\n');
    sh(worktree, 'git add a.txt && git commit -q -m wt');
    const ran = fs.readFileSync(path.join(dir, 'ran.log'), 'utf8').trim().split('\n');
    expect(ran).toEqual(['har-pre-commit', 'har-post-commit']);
  });

  it('a worker whose baked har is gone falls back to har on PATH', () => {
    const dir = initRepo();
    installHooks({ repoPath: dir, harInvocation: '"/nonexistent/node" "/nonexistent/har/dist/index.js"' });
    const bin = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-hooks-bin-'));
    fs.writeFileSync(path.join(bin, 'har'), '#!/bin/sh\necho "path-har $*"\n', { mode: 0o755 });
    const worker = path.join(dir, '.git', 'hooks', 'har-pre-commit');
    const out = sh(dir, `"${worker}"`, { PATH: `${bin}:${process.env.PATH}` });
    expect(out).toBe('path-har hooks check');
  });
});

describe('end-to-end git commit with installed hooks', () => {
  const cli = path.resolve(__dirname, '..', 'dist', 'index.js');
  const hasBuild = fs.existsSync(cli);
  const invocation = `"${process.execPath}" "${cli}"`;
  const maybeIt = hasBuild ? it : it.skip;

  maybeIt('blocks unverified commits in an agent worktree, allows verified ones, records commitSha', () => {
    const dir = initRepo();
    installHooks({ repoPath: dir, harInvocation: invocation });
    const worktree = addAgentWorktree(dir);

    fs.writeFileSync(path.join(worktree, 'a.txt'), 'unverified\n');
    sh(worktree, 'git add -A');
    expect(() => sh(worktree, 'git commit -q -m blocked')).toThrow(/commit blocked/);

    // --no-verify bypasses
    sh(worktree, 'git commit -q --no-verify -m bypassed');

    fs.writeFileSync(path.join(worktree, 'a.txt'), 'verified\n');
    const record = recordValidation({
      checkoutDir: worktree,
      harnessRoot: dir,
      status: 'pass',
      full: true,
    });
    sh(worktree, 'git add -A');
    sh(worktree, 'git commit -q -m verified', { HAR_CONTROL_DISABLED: 'true' });

    const commitSha = sh(worktree, 'git rev-parse HEAD');
    expect(findValidation(worktree, record.treeHash)?.commitSha).toBe(commitSha);
    expect(findValidation(dir, record.treeHash)?.commitSha).toBe(commitSha);
  });

  maybeIt('HAR_SKIP_GATE=1 bypasses the gate', () => {
    const dir = initRepo();
    installHooks({ repoPath: dir, harInvocation: invocation });
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'skipped\n');
    sh(worktree, 'git add -A');
    expect(() => sh(worktree, 'git commit -q -m skipped', { HAR_SKIP_GATE: '1' })).toThrow(/HAR_SKIP_GATE=1 needs a reason/);
    sh(worktree, 'git commit -q -m skipped', { HAR_SKIP_GATE: '1', HAR_SKIP_GATE_REASON: 'release hotfix' });
    const skipped = sh(worktree, 'git rev-parse HEAD');

    // BE-3893: both ways past the gate leave a record; a gated commit leaves none.
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'no verify\n');
    sh(worktree, 'git add -A && git commit -q --no-verify -m nv');
    const noVerify = sh(worktree, 'git rev-parse HEAD');
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'verified\n');
    recordValidation({ checkoutDir: worktree, harnessRoot: dir, status: 'pass', full: true });
    sh(worktree, 'git add -A && git commit -q -m gated', { HAR_CONTROL_DISABLED: 'true' });

    const skips = listGateSkips(resolveHarnessRoot(worktree));
    const byVia = (a: { via: string }, b: { via: string }) => a.via.localeCompare(b.via);
    expect(skips.map(({ commitSha, via, reason }) => ({ commitSha, via, reason })).sort(byVia)).toEqual([
      { commitSha: noVerify, via: 'no-verify', reason: undefined },
      { commitSha: skipped, via: 'skip-env', reason: 'release hotfix' },
    ]);
  });
});

describe('recordCommitAssociation', () => {
  it('attaches the commit sha to the matching validation', async () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'change\n');
    const record = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m change');

    const result = await recordCommitAssociation(dir);
    expect(result.attached).toBe(true);
    expect(findValidation(dir, record.treeHash)?.commitSha).toBe(sh(dir, 'git rev-parse HEAD'));
  });
});
