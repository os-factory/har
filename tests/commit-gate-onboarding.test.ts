import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { handleCommitGateOnboarding } from '../src/core/commit-gate-onboarding';
import { getHooksStatus } from '../src/core/hooks';
import { readStageRegistry } from '../src/harness/stages';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-gate-onboarding-'));
  git(dir, ['init', '-q', '-b', 'main']);
  fs.mkdirSync(path.join(dir, '.har'));
  fs.writeFileSync(
    path.join(dir, '.har', 'stages.json'),
    `${JSON.stringify({ version: '1', stages: [] }, null, 2)}\n`,
  );
  return dir;
}

describe('commit gate onboarding', () => {
  it('records the gate off, and installs nothing, when the preference is never (#541)', async () => {
    const dir = initRepo();
    await handleCommitGateOnboarding({
      repoPath: dir,
      install: 'never',
      mode: 'warn',
      scope: 'all',
    });

    // The committed config records the decision: never `enabled: true` without the hooks.
    expect(readStageRegistry(dir).commitGate).toEqual({
      enabled: false,
      mode: 'warn',
      scope: 'all',
      recordedBy: 'onboard',
    });
    expect(getHooksStatus(dir).preCommitInstalled).toBe(false);
  });

  it('leaves the config unchosen when nobody answered (no terminal, no preference)', async () => {
    const dir = initRepo();
    await handleCommitGateOnboarding({ repoPath: dir, install: 'prompt', mode: 'block', scope: 'worktrees' });

    expect(readStageRegistry(dir).commitGate).toBeUndefined();
    expect(getHooksStatus(dir).preCommitInstalled).toBe(false);
  });

  it('keeps a gate chosen earlier and installs its hooks in this clone', async () => {
    const dir = initRepo();
    const gate = { enabled: true, mode: 'block', scope: 'worktrees', recordedBy: 'onboard' };
    fs.writeFileSync(
      path.join(dir, '.har', 'stages.json'),
      `${JSON.stringify({ version: '1', stages: [], commitGate: gate }, null, 2)}\n`,
    );
    const installed = await handleCommitGateOnboarding({
      repoPath: dir,
      install: 'prompt',
      mode: 'warn',
      scope: 'all',
    });

    expect(installed).toBe(true);
    expect(readStageRegistry(dir).commitGate).toEqual(gate);
    expect(getHooksStatus(dir)).toMatchObject({ preCommitInstalled: true, postCommitInstalled: true });
  });

  it('installs repository-wide hooks for always', async () => {
    const dir = initRepo();
    await handleCommitGateOnboarding({
      repoPath: dir,
      install: 'always',
      mode: 'block',
      scope: 'worktrees',
    });

    expect(getHooksStatus(dir).preCommitInstalled).toBe(true);
    expect(getHooksStatus(dir).postCommitInstalled).toBe(true);
    // Installing is the answer: recorded so maintain never asks or overrides it (#588).
    expect(readStageRegistry(dir).commitGate).toEqual({
      enabled: true,
      mode: 'block',
      scope: 'worktrees',
      recordedBy: 'onboard',
    });
  });

  it('reports a gate that core.hooksPath keeps from running as not installed, without failing', async () => {
    const dir = initRepo();
    git(dir, ['config', 'core.hooksPath', '.husky/_']);
    const installed = await handleCommitGateOnboarding({
      repoPath: dir,
      install: 'always',
      mode: 'block',
      scope: 'worktrees',
    });

    expect(installed).toBe(false);
    expect(getHooksStatus(dir)).toMatchObject({ wiring: 'none', preCommitInstalled: false });
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'har-pre-commit'))).toBe(true);
  });
});
