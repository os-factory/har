import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { scaffoldHarnessBoilerplate } from '../../src/harness/generator';
import { personalHarRoot } from '../../src/harness/line-scope';
import { findLaunchingCheckout, owningCheckout } from '../../src/harness/slot-owner';
import { getSlotRegistryPath, resolveSlotRegistryContext } from '../../src/core/slot-registry';
import { createRun, listRuns } from '../../src/core/runs';
import { resolveHarnessRoot } from '../../src/harness/manifest';
import { listWorkingTrees } from '../../src/utils/git-checkout';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function writeSlot(owner: string, agentId: number, slot: string): void {
  const file = getSlotRegistryPath(owner, agentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      agentId,
      projectName: 'test-app',
      mode: 'worktree',
      workDir: slot,
      worktreePath: slot,
      branch: path.basename(slot),
      createdAt: new Date().toISOString(),
      status: 'active',
    }),
  );
}

/**
 * A committed harness repo with a user-owned linked worktree (`feature`), and
 * a HAR slot launched from each: `mainSlot` from the main checkout and
 * `featureSlot` from the feature worktree.
 */
function makeLayout(): { main: string; feature: string; mainSlot: string; featureSlot: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-slot-owner-')));
  const main = path.join(base, 'main');
  fs.mkdirSync(path.join(main, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(main, 'package.json'), '{"name":"test-app","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(main, 'pkg', 'index.js'), '\n');
  scaffoldHarnessBoilerplate(main, { force: true, profile: 'cli' });
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 'test@example.com');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'commit.gpgsign', 'false');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');

  const feature = path.join(base, 'feature');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', feature);
  const mainSlot = path.join(base, 'main-har-agent-1-aaaa');
  git(main, 'worktree', 'add', '-q', '-b', 'main-slot', mainSlot);
  const featureSlot = path.join(base, 'feature-har-agent-2-bbbb');
  git(feature, 'worktree', 'add', '-q', '-b', 'feature-slot', featureSlot);

  writeSlot(main, 1, mainSlot);
  writeSlot(feature, 2, featureSlot);
  return { main, feature, mainSlot, featureSlot };
}

describe('listWorkingTrees', () => {
  it('lists the main working tree and every linked worktree from any of them', () => {
    const { main, feature, mainSlot, featureSlot } = makeLayout();
    const expected = [main, feature, mainSlot, featureSlot].sort();
    expect(listWorkingTrees(main).sort()).toEqual(expected);
    expect(listWorkingTrees(featureSlot).sort()).toEqual(expected);
  });

  it('is empty outside git', () => {
    expect(listWorkingTrees(fs.mkdtempSync(path.join(os.tmpdir(), 'har-nogit-')))).toEqual([]);
  });
});

describe('findLaunchingCheckout', () => {
  it('maps a slot launched from the main checkout to the main checkout', () => {
    const { main, mainSlot } = makeLayout();
    expect(findLaunchingCheckout(mainSlot)).toBe(main);
  });

  it('maps a slot launched from a user linked worktree to that worktree, not the main checkout', () => {
    const { feature, featureSlot } = makeLayout();
    expect(findLaunchingCheckout(featureSlot)).toBe(feature);
    expect(findLaunchingCheckout(path.join(featureSlot, 'pkg'))).toBe(path.join(feature, 'pkg'));
  });

  it('is undefined outside a registered slot', () => {
    const { main, feature } = makeLayout();
    expect(findLaunchingCheckout(main)).toBeUndefined();
    expect(findLaunchingCheckout(feature)).toBeUndefined();
    expect(owningCheckout(feature)).toBe(main);
  });
});

describe('slot state resolves to the launching checkout', () => {
  it('reads the slot registry from the user worktree that launched the slot', () => {
    const { feature, featureSlot } = makeLayout();
    const ctx = resolveSlotRegistryContext(featureSlot, 2);
    expect(ctx?.harnessRoot).toBe(feature);
    expect(ctx?.session.workDir).toBe(featureSlot);
  });

  it('keeps personal .har/local/ in the launching worktree', () => {
    const { feature, featureSlot } = makeLayout();
    expect(personalHarRoot(featureSlot)).toBe(feature);
  });

  it('writes run records from inside a slot to the launching checkout', () => {
    const { main, feature, mainSlot, featureSlot } = makeLayout();
    expect(resolveHarnessRoot(featureSlot)).toBe(feature);
    expect(resolveHarnessRoot(mainSlot)).toBe(main);

    const run = createRun({ repoPath: featureSlot, agentId: 2 }, { stageId: 'verify', kind: 'verify', agentId: 2 });
    expect(run.harnessRoot).toBe(feature);
    expect(fs.existsSync(path.join(featureSlot, '.har', 'runs'))).toBe(false);
    expect(listRuns(feature).map((r) => r.runId)).toEqual([run.runId]);
    expect(listRuns(featureSlot).map((r) => r.runId)).toEqual([run.runId]);
    expect(listRuns(main)).toEqual([]);
  });
});
