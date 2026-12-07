import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { checkCommitGate } from '../src/core/hooks';
import { attachCommit, findValidation, recordValidation } from '../src/core/validations';
import { resolveRecordCheckout } from '../src/harness/manifest';

// A HAR slot of an uncommitted harness: git leaves `.har/` out of the session
// worktree. Its validation records and commit bindings go to the launching
// checkout, and the commit gate checks the slot against them, instead of the
// gate letting every commit through and verify leaving a stray `.har/`.

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Main checkout with one commit and a `.har/` that is not in git. */
function makeRepoWithUncommittedHarness(): { base: string; main: string } {
  const base = tempDir('har-uncommitted-');
  const main = path.join(base, 'main');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 'test@example.com');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(main, 'a.txt'), 'hello\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');

  const har = path.join(main, '.har');
  fs.mkdirSync(har);
  fs.writeFileSync(path.join(har, 'manifest.json'), '{}\n');
  fs.writeFileSync(path.join(har, 'stages.json'), JSON.stringify({ version: '1', stages: [] }));
  return { base, main };
}

/** A slot worktree, registered in the main checkout's registry like launch does. */
function launchSlot(main: string, base: string, agentId = 1): string {
  const slot = path.join(base, `app-har-agent-${agentId}-abcd`);
  git(main, 'worktree', 'add', '-q', '-b', `main-0000-har-agent-${agentId}-abcd`, slot);
  const slots = path.join(main, '.har', 'slots');
  fs.mkdirSync(slots, { recursive: true });
  fs.writeFileSync(
    path.join(slots, `agent-${agentId}.json`),
    JSON.stringify({
      version: 1,
      agentId,
      projectName: 'app',
      mode: 'worktree',
      workDir: slot,
      worktreePath: slot,
      status: 'active',
      createdAt: new Date().toISOString(),
    }),
  );
  return slot;
}

describe('records and commit gate in a slot of an uncommitted harness', () => {
  it('resolves the slot to the launching checkout, and leaves other checkouts alone', () => {
    const { base, main } = makeRepoWithUncommittedHarness();
    const slot = launchSlot(main, base);
    expect(fs.existsSync(path.join(slot, '.har'))).toBe(false);

    expect(resolveRecordCheckout(slot)).toBe(main);
    expect(resolveRecordCheckout(main)).toBe(main);

    // A worktree HAR did not create keeps its own (absent) state.
    const own = path.join(base, 'own');
    git(main, 'worktree', 'add', '-q', '-b', 'own', own);
    expect(resolveRecordCheckout(own)).toBe(own);
  });

  it('blocks an unverified commit in the slot', () => {
    const { base, main } = makeRepoWithUncommittedHarness();
    const slot = launchSlot(main, base);
    fs.writeFileSync(path.join(slot, 'a.txt'), 'changed\n');
    git(slot, 'add', '-A');

    const result = checkCommitGate(slot);
    expect(result.exitCode).toBe(1);
    expect(result.messages.join('\n')).toContain('commit blocked');
  });

  it('keeps validation records out of the slot, and the gate finds them after verify', () => {
    const { base, main } = makeRepoWithUncommittedHarness();
    const slot = launchSlot(main, base);
    fs.writeFileSync(path.join(slot, 'a.txt'), 'verified change\n');

    const record = recordValidation({ checkoutDir: slot, harnessRoot: main, status: 'pass', full: true });

    expect(fs.existsSync(path.join(slot, '.har'))).toBe(false);
    expect(fs.existsSync(path.join(main, '.har', 'validations', `${record.treeHash}.json`))).toBe(true);
    expect(findValidation(slot, record.treeHash)?.validationId).toBe(record.validationId);

    git(slot, 'add', '-A');
    const gate = checkCommitGate(slot);
    expect(gate.exitCode).toBe(0);
    expect(gate.messages.join('\n')).toContain(record.treeHash.slice(0, 8));
  });

  it('records the commit binding in the launching checkout, not the slot', () => {
    const { base, main } = makeRepoWithUncommittedHarness();
    const slot = launchSlot(main, base);
    fs.writeFileSync(path.join(slot, 'a.txt'), 'verified change\n');
    const record = recordValidation({ checkoutDir: slot, harnessRoot: main, status: 'pass', full: true });
    git(slot, 'add', '-A');
    git(slot, 'commit', '-q', '--no-verify', '-m', 'change');
    const sha = git(slot, 'rev-parse', 'HEAD');

    const updated = attachCommit(slot, record.treeHash, sha);

    expect(updated?.commitSha).toBe(sha);
    expect(fs.existsSync(path.join(slot, '.har'))).toBe(false);
    expect(findValidation(main, record.treeHash)?.commitSha).toBe(sha);
    const bindings = path.join(main, '.har', 'commit-bindings');
    expect(fs.readdirSync(bindings, { recursive: true }).map(String).some((f) => f.endsWith('.json'))).toBe(true);
    expect(git(slot, 'status', '--porcelain')).toBe('');
  });

  it('still lets commits through in a checkout with no harness anywhere', () => {
    const base = tempDir('har-noharness-');
    git(base, 'init', '-q', '-b', 'main');
    git(base, 'config', 'user.email', 'test@example.com');
    git(base, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(base, 'a.txt'), 'x\n');
    git(base, 'add', '-A');
    git(base, 'commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(base, 'a.txt'), 'y\n');
    git(base, 'add', '-A');
    expect(checkCommitGate(base)).toEqual({ exitCode: 0, messages: [] });
  });
});
