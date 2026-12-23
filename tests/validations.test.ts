import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { computeWorktreeSnapshot } from '../src/core/change-batch';
import { ensureCommitBindingsIgnored, listCommitBindings } from '../src/core/commit-bindings';
import {
  attachCommit,
  ensureValidationsIgnored,
  findPassingFullValidation,
  findValidation,
  listValidations,
  recordValidation,
  resolveValidationCheckoutDir,
  updateValidationFactoryRun,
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
    expect(fs.existsSync(path.join(dir, '.har', 'validations', `${record.treeHash}.json`))).toBe(
      true,
    );
    expect(findValidation(dir, record.treeHash)).toMatchObject({
      status: 'pass',
      full: true,
      agentId: 1,
    });
  });

  it('a later pass of the same hash is a new factory run, and the record points at it', () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');

    const failed = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'fail', full: true });
    const passed = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });

    expect(passed.treeHash).toBe(failed.treeHash);
    expect(passed.validationId).not.toBe(failed.validationId);
    expect(findValidation(dir, passed.treeHash)).toMatchObject({
      status: 'pass',
      validationId: passed.validationId,
    });
    expect(listValidations(dir)).toHaveLength(1);
  });

  it('a re-verify keeps the commit and the session refs of the tree', () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    // Validations and commit bindings ignored up front: recording them must not change the tree.
    ensureValidationsIgnored(dir);
    ensureCommitBindingsIgnored(dir);
    const first = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
    const session = { agentTool: 'claude_code', sessionId: 's-1', from: new Date().toISOString(), to: null, ranVerify: true };
    updateValidationFactoryRun(dir, dir, first.treeHash, { sessions: [session] });
    attachCommit(dir, first.treeHash, 'a'.repeat(40));

    const second = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });

    expect(second.validationId).not.toBe(first.validationId);
    expect(second.commitSha).toBe('a'.repeat(40));
    expect(second.sessions).toEqual([expect.objectContaining({ sessionId: 's-1' })]);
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

  it('attachCommit binds no commit when the tree\'s latest verify failed (#605)', () => {
    const dir = initRepo();
    ensureValidationsIgnored(dir);
    ensureCommitBindingsIgnored(dir);
    const passed = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
    expect(attachCommit(dir, passed.treeHash, 'a'.repeat(40))?.runId).toBe(passed.runId);
    const failed = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'fail', full: true });
    expect(failed.treeHash).toBe(passed.treeHash);
    expect(attachCommit(dir, failed.treeHash, 'b'.repeat(40))).toBeUndefined();
    expect(listCommitBindings(dir).map((row) => row.commitSha)).toEqual(['a'.repeat(40)]);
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
