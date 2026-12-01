import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import {
  checkCommitGate,
  formatVerifiedTreeMessage,
  getHooksStatus,
  installHooks,
  isAgentWorktree,
  recordCommitAssociation,
  uninstallHooks,
} from '../src/core/hooks';
import { recordValidation, findValidation } from '../src/core/validations';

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
      expect(checkCommitGate(worktree).exitCode).toBe(0);
    } finally {
      delete process.env.HAR_SKIP_GATE;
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

  it('refuses when core.hooksPath is set unless --force', () => {
    const dir = initRepo();
    sh(dir, 'git config core.hooksPath .husky');
    expect(() => installHooks({ repoPath: dir })).toThrow(/core\.hooksPath/);
    const forced = installHooks({ repoPath: dir, force: true, harInvocation: 'har' });
    expect(forced.hooksDir).toBe(path.join(dir, '.husky'));
  });

  it('under husky, the printed snippets reach workers that exist, and status sees them', () => {
    const dir = initRepo();
    // husky v9: core.hooksPath points at .husky/_, the user's hooks live in .husky/<name>.
    fs.mkdirSync(path.join(dir, '.husky', '_'), { recursive: true });
    sh(dir, 'git config core.hooksPath .husky/_');

    let message = '';
    try {
      installHooks({ repoPath: dir, harInvocation: 'har' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/core\.hooksPath/);
    expect(message).toContain('$(git rev-parse --git-common-dir)/hooks/har-pre-commit');
    expect(message).toContain('$(git rev-parse --git-common-dir)/hooks/har-post-commit');

    // The snippet's target resolves, from the checkout, to a worker HAR wrote.
    const worker = sh(dir, 'printf %s "$(git rev-parse --git-common-dir)/hooks/har-pre-commit"');
    expect(fs.existsSync(path.resolve(dir, worker))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'har-post-commit'))).toBe(true);

    // Paste the blocks into husky's own hooks, as the message says.
    const block = (name: string) => {
      const start = message.indexOf('# >>> har commit gate', message.indexOf(`${name}:`));
      const end = message.indexOf('# <<< har commit gate <<<', start) + '# <<< har commit gate <<<'.length;
      return message.slice(start, end).replace(/^ {2}/gm, '');
    };
    fs.writeFileSync(path.join(dir, '.husky', 'pre-commit'), `${block('pre-commit')}\n`);
    fs.writeFileSync(path.join(dir, '.husky', 'post-commit'), `${block('post-commit')}\n`);
    const status = getHooksStatus(dir);
    expect(status.preCommitInstalled).toBe(true);
    expect(status.postCommitInstalled).toBe(true);
  });
});

describe('commit gate scope across worktrees', () => {
  /** A har stand-in whose `hooks check` always blocks, so a commit shows whether the gate ran. */
  function fakeHar(): string {
    const file = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-fake-')), 'har');
    fs.writeFileSync(
      file,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\n' +
        'if [ "$2" = "check" ]; then echo GATE-RAN >&2; exit 1; fi\nexit 0\n',
      { mode: 0o755 },
    );
    return `"${file}"`;
  }

  function tryCommit(cwd: string, label: string): string | undefined {
    fs.writeFileSync(path.join(cwd, 'a.txt'), `${label}\n`);
    sh(cwd, 'git add -A');
    try {
      sh(cwd, `git commit -q -m ${label}`);
      return undefined;
    } catch (err) {
      return String((err as { stderr?: string }).stderr ?? err);
    }
  }

  it('installing from a linked worktree gates only that worktree', () => {
    const dir = initRepo();
    const wt = addAgentWorktree(dir, 1);
    const other = addAgentWorktree(dir, 2);
    const invocation = fakeHar();

    const result = installHooks({ repoPath: wt, harInvocation: invocation });
    expect(result).toMatchObject({ scope: 'worktree', linkedWorktree: true });
    expect(result.hooksDir).toBe(path.join(dir, '.git', 'hooks'));

    expect(getHooksStatus(wt)).toMatchObject({ scope: 'worktree', preCommitInstalled: true, optedInWorktrees: [wt] });
    expect(getHooksStatus(dir)).toMatchObject({ scope: 'none', preCommitInstalled: false });
    expect(getHooksStatus(other)).toMatchObject({ scope: 'none', preCommitInstalled: false });

    expect(tryCommit(wt, 'gated')).toMatch(/GATE-RAN/);
    expect(tryCommit(other, 'free')).toBeUndefined();
    expect(tryCommit(dir, 'main-free')).toBeUndefined();

    const removed = uninstallHooks(wt);
    expect(removed).toMatchObject({ scope: 'worktree', removed: true, hooksRemoved: true });
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-commit'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'har-pre-commit'))).toBe(false);
    expect(tryCommit(wt, 'after-uninstall')).toBeUndefined();
  });

  it('keeps the shared hooks while another worktree is still opted in', () => {
    const dir = initRepo();
    const a = addAgentWorktree(dir, 1);
    const b = addAgentWorktree(dir, 2);
    installHooks({ repoPath: a, harInvocation: 'har' });
    installHooks({ repoPath: b, harInvocation: 'har' });

    const removed = uninstallHooks(a);
    expect(removed).toMatchObject({ removed: true, hooksRemoved: false, remaining: { allWorktrees: false, worktrees: [b] } });
    expect(getHooksStatus(a).scope).toBe('none');
    expect(getHooksStatus(b)).toMatchObject({ scope: 'worktree', preCommitInstalled: true });
  });

  it('installing from the main checkout gates every worktree; uninstall is symmetric', () => {
    const dir = initRepo();
    const wt = addAgentWorktree(dir, 1);
    const invocation = fakeHar();

    expect(installHooks({ repoPath: dir, harInvocation: invocation })).toMatchObject({
      scope: 'all-worktrees',
      linkedWorktree: false,
    });
    expect(getHooksStatus(wt)).toMatchObject({ scope: 'all-worktrees', preCommitInstalled: true });
    expect(tryCommit(wt, 'gated')).toMatch(/GATE-RAN/);

    // A worktree-scoped uninstall cannot silently drop a clone-wide gate.
    expect(uninstallHooks(wt)).toMatchObject({ removed: false, hooksRemoved: false, remaining: { allWorktrees: true } });
    expect(getHooksStatus(wt).preCommitInstalled).toBe(true);

    expect(uninstallHooks(dir)).toMatchObject({ scope: 'all-worktrees', removed: true, hooksRemoved: true });
    expect(getHooksStatus(wt)).toMatchObject({ scope: 'none', preCommitInstalled: false });
    expect(tryCommit(wt, 'free')).toBeUndefined();
  });

  it('--scope all-worktrees from a linked worktree is explicit and removable from there', () => {
    const dir = initRepo();
    const wt = addAgentWorktree(dir, 1);
    expect(installHooks({ repoPath: wt, scope: 'all-worktrees', harInvocation: 'har' }).scope).toBe('all-worktrees');
    expect(getHooksStatus(dir).scope).toBe('all-worktrees');
    expect(uninstallHooks(wt, { scope: 'all-worktrees' })).toMatchObject({ hooksRemoved: true });
    expect(getHooksStatus(dir).scope).toBe('none');
  });

  it('treats a pre-2.0 unconditional block as clone-wide and never narrows it on reinstall', () => {
    const dir = initRepo();
    const wt = addAgentWorktree(dir, 1);
    const hooksDir = path.join(dir, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(hooksDir, 'pre-commit'),
      '#!/bin/sh\n# >>> har commit gate (managed by `har hooks`) >>>\n' +
        '"$(git rev-parse --git-path hooks)/har-pre-commit" || exit 1\n# <<< har commit gate <<<\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(hooksDir, 'har-pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(getHooksStatus(dir).scope).toBe('legacy-all-worktrees');

    installHooks({ repoPath: wt, harInvocation: 'har' });
    expect(getHooksStatus(dir).scope).toBe('all-worktrees');
    expect(getHooksStatus(wt).preCommitInstalled).toBe(true);
  });

  it('leaves a core.hooksPath directory alone unless forced', () => {
    const dir = initRepo();
    const wt = addAgentWorktree(dir, 1);
    sh(dir, 'git config core.hooksPath .husky');
    expect(() => installHooks({ repoPath: wt })).toThrow(/core\.hooksPath[\s\S]*hooks\/har-pre-commit/);
    expect(fs.existsSync(path.join(dir, '.git', 'har-commit-gate-all'))).toBe(false);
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
    sh(worktree, 'git commit -q -m skipped', { HAR_SKIP_GATE: '1' });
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
