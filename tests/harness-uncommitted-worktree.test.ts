import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import {
  getHarnessDir,
  harnessHome,
  readManifest,
  resolveHarnessRoot,
} from '../src/harness/manifest';
import { readStageRegistry } from '../src/harness/stages';
import { resolveHarPath, resolveRepoFilePath, scopeRoot } from '../src/harness/line-scope';
import { harnessExists } from '../src/harness/parser';
import { runDoctor } from '../src/harness/doctor';
import { applyPlugin } from '../src/harness/plugins';
import { checkCommitGate } from '../src/core/hooks';
import { recordValidation, findValidation } from '../src/core/validations';
import { computeWorktreeSnapshot } from '../src/core/change-batch';
import { GUARD_COMMAND } from '../src/core/claude-hooks';
import {
  formatUncommittedHarnessNote,
  splitUncommittedHarnessDirs,
} from '../src/core/worktree-untracked';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/**
 * A main checkout whose `.har/` was scaffolded but never committed, plus a
 * linked worktree named like a HAR slot. Git leaves the harness out of the slot.
 */
function makeUncommittedHarness(name: string, opts: { commitHarness?: boolean } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
  const main = path.join(base, 'main');
  fs.mkdirSync(main);
  fs.writeFileSync(
    path.join(main, 'package.json'),
    JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
  );
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 'test@example.com');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'commit.gpgsign', 'false');
  git(main, 'add', 'package.json');
  git(main, 'commit', '-q', '-m', 'init');
  scaffoldHarnessBoilerplate(main, { force: true, profile: 'cli' });
  if (opts.commitHarness) {
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'harness');
  }

  const slot = path.join(base, 'slot');
  git(main, 'worktree', 'add', '-q', '-b', 'main-abcd-har-agent-1-wxyz', slot);
  return { main, slot };
}

describe('uncommitted harness inside worktree slots', () => {
  it('serves the slot from the main checkout harness, keeping the slot as the checkout', () => {
    const { main, slot } = makeUncommittedHarness('har-uncommitted-map');
    fs.mkdirSync(path.join(slot, 'src'));

    expect(fs.existsSync(path.join(slot, '.har'))).toBe(false);
    expect(harnessHome(slot)).toBe(main);
    expect(getHarnessDir(slot)).toBe(path.join(main, '.har'));
    // The checkout stays the slot: work dir, git and validations key off it.
    expect(resolveHarnessRoot(slot)).toBe(slot);
    expect(resolveHarnessRoot(path.join(slot, 'src'))).toBe(slot);

    expect(readManifest(slot)?.profile).toBe('cli');
    expect(harnessExists(slot)).toBe(true);
    expect(readStageRegistry(slot).stages.map((s) => s.id)).toEqual(
      readStageRegistry(main).stages.map((s) => s.id),
    );

    // Team stage scripts and line files resolve to main too; non-harness repo files stay in the slot.
    expect(resolveHarPath(slot, 'stages/typecheck.sh')).toBe(path.join(main, '.har', 'stages', 'typecheck.sh'));
    expect(scopeRoot(slot, 'team')).toBe(main);
    expect(resolveRepoFilePath(slot, '.har/lines.json')).toBe(path.join(main, '.har', 'lines.json'));
    expect(resolveRepoFilePath(slot, 'src/app.ts')).toBe(path.join(slot, 'src', 'app.ts'));

    // The main checkout itself is unchanged.
    expect(harnessHome(main)).toBe(main);
  });

  it('keeps a committed harness per slot', () => {
    const { main, slot } = makeUncommittedHarness('har-committed-slot', { commitHarness: true });
    expect(fs.existsSync(path.join(slot, '.har', 'manifest.json'))).toBe(true);
    expect(harnessHome(slot)).toBe(slot);
    expect(getHarnessDir(slot)).toBe(path.join(slot, '.har'));
    expect(getHarnessDir(main)).toBe(path.join(main, '.har'));
  });

  it('never falls back to a committed harness from a worktree whose branch predates it', () => {
    // Review of #551: a committed harness plus `git worktree add` on an older branch.
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-committed-old-branch-')));
    const main = path.join(base, 'main');
    fs.mkdirSync(main);
    fs.writeFileSync(path.join(main, 'package.json'), '{"name":"test-app","version":"1.0.0"}\n');
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'config', 'user.email', 'test@example.com');
    git(main, 'config', 'user.name', 'Test');
    git(main, 'config', 'commit.gpgsign', 'false');
    git(main, 'add', 'package.json');
    git(main, 'commit', '-q', '-m', 'init');
    git(main, 'branch', 'old-feature');
    scaffoldHarnessBoilerplate(main, { force: true, profile: 'cli' });
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'harness');
    const wt = path.join(base, 'wt');
    git(main, 'worktree', 'add', '-q', wt, 'old-feature');

    expect(fs.existsSync(path.join(wt, '.har'))).toBe(false);
    expect(harnessHome(wt)).toBe(wt);
    expect(harnessExists(wt)).toBe(false);
    expect(() => applyPlugin(wt, 'playwright', { skipCi: true })).toThrow();
    expect(git(main, 'status', '--porcelain')).toBe('');
  });

  it('stops falling back once the harness is staged in the main checkout', () => {
    const { main, slot } = makeUncommittedHarness('har-uncommitted-staged');
    expect(harnessHome(slot)).toBe(main);
    git(main, 'add', '.har');
    expect(harnessHome(slot)).toBe(slot);
  });

  it('runs doctor in the slot against the main checkout harness', () => {
    const { main, slot } = makeUncommittedHarness('har-uncommitted-doctor');
    const inSlot = runDoctor(slot);
    expect(inSlot.contract).not.toBe('none');
    expect(inSlot.findings).toEqual(runDoctor(main).findings);
  });

  it('applies a plugin from the slot: harness files go to main, project files stay in the slot', () => {
    const { main, slot } = makeUncommittedHarness('har-uncommitted-plugin');
    applyPlugin(slot, 'playwright', { skipCi: true });

    expect(fs.existsSync(path.join(main, '.har', 'stages', 'browser-e2e.sh'))).toBe(true);
    expect(readStageRegistry(main).stages.some((s) => s.id === 'browser-e2e')).toBe(true);
    expect(fs.existsSync(path.join(slot, 'playwright.config.js'))).toBe(true);
    expect(fs.existsSync(path.join(slot, '.har'))).toBe(false);
    expect(runDoctor(main).findings.filter((f) => f.check === 'stage-files')).toEqual([]);
  });

  it('writes validations to the main checkout, leaving the slot without a .har/', () => {
    const { main, slot } = makeUncommittedHarness('har-uncommitted-validations');
    fs.writeFileSync(path.join(slot, 'a.txt'), 'change\n');
    const before = computeWorktreeSnapshot(slot).treeHash;

    const record = recordValidation({ checkoutDir: slot, harnessRoot: main, status: 'pass', full: true });

    expect(fs.existsSync(path.join(slot, '.har'))).toBe(false);
    expect(fs.existsSync(path.join(main, '.har', 'validations', `${record.treeHash}.json`))).toBe(true);
    expect(findValidation(slot, record.treeHash)?.status).toBe('pass');
    // Recording does not perturb the tree hash it keys.
    expect(computeWorktreeSnapshot(slot).treeHash).toBe(before);
    expect(git(slot, 'status', '--porcelain')).toBe('?? a.txt\n');
  });

  it('enforces the commit gate in the slot instead of silently passing', () => {
    const { main, slot } = makeUncommittedHarness('har-uncommitted-gate');
    fs.writeFileSync(path.join(slot, 'a.txt'), 'unverified\n');
    git(slot, 'add', '-A');

    const blocked = checkCommitGate(slot);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.messages.join('\n')).toContain('commit blocked');

    recordValidation({ checkoutDir: slot, harnessRoot: main, status: 'pass', full: true });
    expect(checkCommitGate(slot).exitCode).toBe(0);
  });
});

describe('launch readiness for an uncommitted harness', () => {
  it('reports the harness directory as shared, not missing from the slot', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'har-split-'));
    for (const dir of ['.har', 'docs/.har']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, dir, 'manifest.json'), '{}\n');
    }
    fs.mkdirSync(path.join(root, 'scratch/.har'), { recursive: true });
    const split = splitUncommittedHarnessDirs(
      ['.har/', 'docs/.har/', 'scratch/.har/', 'notes.txt', '.har/stages/new.sh'],
      root,
    );
    expect(split.harnessDirs).toEqual(['.har/', 'docs/.har/']);
    // A `.har/` without a manifest is not a harness slots would use, and untracked
    // files inside a committed harness really are absent from the slot.
    expect(split.paths).toEqual(['scratch/.har/', 'notes.txt', '.har/stages/new.sh']);
    expect(formatUncommittedHarnessNote(split.harnessDirs)).toContain("use the main checkout's copy");
    expect(formatUncommittedHarnessNote([])).toBeUndefined();
  });
});

describe('Claude worktree guard command', () => {
  function runGuard(projectDir: string): number {
    try {
      execFileSync('bash', ['-c', GUARD_COMMAND], {
        env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
        input: '{}',
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      return 0;
    } catch (err) {
      return (err as { status: number }).status;
    }
  }

  it('skips when neither the project nor its main checkout has a guard script', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-guard-none-'));
    expect(runGuard(dir)).toBe(0);
  });

  it("falls back to the main checkout's guard in a slot of an uncommitted harness", () => {
    const { main, slot } = makeUncommittedHarness('har-guard-slot');
    const script = path.join(main, '.har', 'hooks', 'claude-worktree-guard.sh');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, '#!/usr/bin/env bash\nexit 3\n', { mode: 0o755 });
    expect(fs.existsSync(path.join(slot, '.har'))).toBe(false);
    expect(runGuard(slot)).toBe(3);
  });

  it('runs the guard script when present and keeps its exit code', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-guard-'));
    const script = path.join(dir, '.har', 'hooks', 'claude-worktree-guard.sh');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, '#!/usr/bin/env bash\nexit 2\n', { mode: 0o755 });
    expect(runGuard(dir)).toBe(2);
  });
});
