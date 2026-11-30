import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { computeWorktreeSnapshot } from '../src/core/change-batch';
import { listCommitBindings } from '../src/core/commit-bindings';
import {
  attachCommit,
  findPassingFullValidation,
  findSlotValidation,
  findValidation,
  listTreeValidations,
  listValidations,
  recordValidation,
  resolveValidationCheckoutDir,
} from '../src/core/validations';

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-val-'));
  sh(dir, 'git init -q -b main');
  sh(dir, 'git config user.email har@test.local');
  sh(dir, 'git config user.name har');
  fs.mkdirSync(path.join(dir, '.har'));
  fs.writeFileSync(path.join(dir, '.har', '.gitignore'), 'runs/\nvalidations/\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  sh(dir, 'git add -A');
  sh(dir, 'git commit -q -m init');
  return dir;
}

describe('validation store', () => {
  it('records a validation keyed by the worktree tree hash', () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');

    const record = recordValidation({
      checkoutDir: dir,
      harnessRoot: dir,
      status: 'pass',
      full: true,
      agentId: 1,
    });

    const snapshot = computeWorktreeSnapshot(dir);
    expect(record.treeHash).toBe(snapshot.treeHash);
    expect(record.changedFiles).toEqual([{ path: 'a.txt', status: 'M' }]);
    expect(fs.existsSync(path.join(dir, '.har', 'validations', `${record.treeHash}.agent-1.json`))).toBe(
      true,
    );
    expect(findValidation(dir, record.treeHash)).toMatchObject({
      status: 'pass',
      full: true,
      agentId: 1,
    });
  });

  it('a later pass upgrades an earlier fail for the same hash', () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');

    const failed = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'fail', full: true });
    const passed = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });

    expect(passed.treeHash).toBe(failed.treeHash);
    expect(passed.validationId).toBe(failed.validationId);
    expect(passed.createdAt).toBe(failed.createdAt);
    expect(findValidation(dir, passed.treeHash)?.status).toBe('pass');
    expect(listValidations(dir)).toHaveLength(1);
  });

  it('dual-writes to checkout and harness root when they differ', () => {
    const dir = initRepo();
    const worktree = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'har-val-wt-')), 'wt');
    sh(dir, `git worktree add -q "${worktree}" -b har-agent-1`);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'agent change\n');

    const record = recordValidation({
      checkoutDir: worktree,
      harnessRoot: dir,
      status: 'pass',
      full: true,
      agentId: 1,
    });

    expect(findValidation(worktree, record.treeHash)).toBeDefined();
    expect(findValidation(dir, record.treeHash)).toBeDefined();
  });

  it('attachCommit sets commitSha on both copies and survives re-validation', () => {
    const dir = initRepo();
    const worktree = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'har-val-wt2-')), 'wt');
    sh(dir, `git worktree add -q "${worktree}" -b har-agent-1`);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'agent change\n');

    const record = recordValidation({
      checkoutDir: worktree,
      harnessRoot: dir,
      status: 'pass',
      full: true,
    });

    sh(worktree, 'git add -A');
    sh(worktree, 'git commit -q -m change');
    const commitSha = sh(worktree, 'git rev-parse HEAD');
    const commitTree = sh(worktree, 'git rev-parse HEAD^{tree}');
    expect(commitTree).toBe(record.treeHash);

    const updated = attachCommit(worktree, commitTree, commitSha, { message: 'change' });
    expect(updated?.commitSha).toBe(commitSha);
    expect(findValidation(dir, commitTree)?.commitSha).toBe(commitSha);
    expect(listCommitBindings(dir).map((row) => row.commitSha)).toContain(commitSha);
  });

  it('returns undefined for unknown hashes and skips invalid files in list', () => {
    const dir = initRepo();
    expect(findValidation(dir, 'f'.repeat(40))).toBeUndefined();
    expect(attachCommit(dir, 'f'.repeat(40), 'abc')).toBeUndefined();

    fs.mkdirSync(path.join(dir, '.har', 'validations'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.har', 'validations', 'garbage.json'), 'not json');
    expect(listValidations(dir)).toEqual([]);
  });

  it('findPassingFullValidation requires a pass + full record for the current tree', () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');

    expect(findPassingFullValidation({ checkoutDir: dir })).toBeUndefined();

    recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: false });
    expect(findPassingFullValidation({ checkoutDir: dir })).toBeUndefined();

    recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'fail', full: true });
    expect(findPassingFullValidation({ checkoutDir: dir })).toBeUndefined();

    const passed = recordValidation({
      checkoutDir: dir,
      harnessRoot: dir,
      status: 'pass',
      full: true,
    });
    expect(findPassingFullValidation({ checkoutDir: dir })?.validationId).toBe(passed.validationId);

    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed again\n');
    expect(findPassingFullValidation({ checkoutDir: dir })).toBeUndefined();
  });

  describe('two slots verifying the same tree (#190)', () => {
    const RUN_1 = '11111111-0000-4000-8000-000000000001';
    const RUN_2 = '22222222-0000-4000-8000-000000000002';

    function twoSlots() {
      const dir = initRepo();
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'har-val-slots-'));
      const wt1 = path.join(parent, 'wt1');
      const wt2 = path.join(parent, 'wt2');
      sh(dir, `git worktree add -q "${wt1}" -b har-agent-1`);
      sh(dir, `git worktree add -q "${wt2}" -b har-agent-2`);
      fs.writeFileSync(path.join(wt1, 'a.txt'), 'same change\n');
      fs.writeFileSync(path.join(wt2, 'a.txt'), 'same change\n');
      return { dir, wt1, wt2 };
    }

    it('keeps each slot its own record in the shared harness root', () => {
      const { dir, wt1, wt2 } = twoSlots();
      const first = recordValidation({ checkoutDir: wt1, harnessRoot: dir, status: 'pass', full: true, agentId: 1, runId: RUN_1 });
      const second = recordValidation({ checkoutDir: wt2, harnessRoot: dir, status: 'fail', full: true, agentId: 2, runId: RUN_2 });

      expect(second.treeHash).toBe(first.treeHash);
      expect(second.validationId).not.toBe(first.validationId);
      expect(findSlotValidation(dir, first.treeHash, 1)).toMatchObject({ runId: RUN_1, status: 'pass', workDir: path.resolve(wt1) });
      expect(findSlotValidation(dir, first.treeHash, 2)).toMatchObject({ runId: RUN_2, status: 'fail', workDir: path.resolve(wt2) });
      expect(listTreeValidations(dir, first.treeHash).map((r) => r.agentId).sort()).toEqual([1, 2]);
      expect(listValidations(dir)).toHaveLength(2);
    });

    it("lets a pass for the tree speak for it even after another slot's later fail", () => {
      const { dir, wt1, wt2 } = twoSlots();
      const passed = recordValidation({ checkoutDir: wt1, harnessRoot: dir, status: 'pass', full: true, agentId: 1 });
      recordValidation({ checkoutDir: wt2, harnessRoot: dir, status: 'fail', full: true, agentId: 2 });

      expect(findValidation(dir, passed.treeHash)?.validationId).toBe(passed.validationId);
      expect(findValidation(wt2, passed.treeHash)?.status).toBe('fail');
      expect(findPassingFullValidation({ checkoutDir: wt2, harnessRoot: dir, agentId: 2 })?.validationId).toBe(
        passed.validationId,
      );
    });

    it("complete prefers the slot's own pass over another slot's", () => {
      const { dir, wt1, wt2 } = twoSlots();
      recordValidation({ checkoutDir: wt1, harnessRoot: dir, status: 'pass', full: true, agentId: 1 });
      const own = recordValidation({ checkoutDir: wt2, harnessRoot: dir, status: 'pass', full: true, agentId: 2 });

      expect(findPassingFullValidation({ checkoutDir: wt2, harnessRoot: dir, agentId: 2 })?.validationId).toBe(own.validationId);
    });

    it("a no-worktree slot never adopts another slot's mirrored record", () => {
      const dir = initRepo();
      const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'har-val-nowt-')), 'wt');
      sh(dir, `git worktree add -q "${wt}" -b har-agent-2`);
      fs.writeFileSync(path.join(wt, 'a.txt'), 'same change\n');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'same change\n');

      const mirrored = recordValidation({ checkoutDir: wt, harnessRoot: dir, status: 'pass', full: true, agentId: 2 });
      const inPlace = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'fail', full: true, agentId: 1 });

      expect(inPlace.treeHash).toBe(mirrored.treeHash);
      expect(inPlace.validationId).not.toBe(mirrored.validationId);
      expect(findSlotValidation(dir, mirrored.treeHash, 2)?.status).toBe('pass');
    });

    it('reads and migrates a legacy <tree>.json record of the same slot', () => {
      const dir = initRepo();
      fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
      const { treeHash } = computeWorktreeSnapshot(dir);
      const legacy = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'fail', full: true });
      const legacyFile = path.join(dir, '.har', 'validations', `${treeHash}.json`);
      fs.writeFileSync(legacyFile, `${JSON.stringify({ ...legacy, agentId: 1 }, null, 2)}\n`);

      expect(findSlotValidation(dir, treeHash, 1)?.validationId).toBe(legacy.validationId);
      expect(findSlotValidation(dir, treeHash, 2)).toBeUndefined();
      expect(findValidation(dir, treeHash)?.validationId).toBe(legacy.validationId);

      const other = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true, agentId: 2 });
      expect(other.validationId).not.toBe(legacy.validationId);
      expect(fs.existsSync(legacyFile)).toBe(true);

      const upgraded = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true, agentId: 1 });
      expect(upgraded.validationId).toBe(legacy.validationId);
      expect(fs.existsSync(legacyFile)).toBe(false);
      expect(listValidations(dir)).toHaveLength(2);
    });
  });

  it('prefers the worktree root over a nested harness workDir', () => {
    const dir = initRepo();
    const nested = path.join(dir, 'control');
    fs.mkdirSync(nested, { recursive: true });

    expect(
      resolveValidationCheckoutDir({
        worktreePath: dir,
        workDir: nested,
        harnessRoot: nested,
      }),
    ).toBe(dir);
  });
});
