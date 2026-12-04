import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import {
  findSessionWorktreeOwner,
  resolveCheckoutHarnessRoot,
  resolveHarnessRoot,
} from '../src/harness/manifest';
import { createRun, finishRun, listRuns } from '../src/core/runs';
import { resolveSlotRegistryContext } from '../src/core/slot-registry';
import type { HarSlotMode } from '../src/harness/schema';
import { noteSessionWorktreeRedirect } from '../src/cli/session-worktree-note';

// #558 / #331: whatever the cwd, a HAR slot's runs and state resolve to the
// main checkout's harness — including a harness in a monorepo subdirectory.

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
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

/** Committed main checkout with a root harness and a `control/` harness. */
function makeMonorepo(): { base: string; main: string } {
  const base = tempDir('har-558-');
  const main = path.join(base, 'main');
  fs.mkdirSync(path.join(main, 'control'), { recursive: true });
  for (const dir of [main, path.join(main, 'control')]) {
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","version":"1.0.0"}\n');
    scaffoldHarnessBoilerplate(dir, { force: true, profile: 'cli' });
  }
  git(main, 'init', '-q');
  git(main, 'config', 'user.email', 'test@example.com');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'commit.gpgsign', 'false');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');
  return { base, main };
}

function addWorktree(main: string, base: string, name: string): string {
  const dir = path.join(base, name);
  git(main, 'worktree', 'add', '-q', '-b', name, dir);
  return dir;
}

/** What launch writes to the main checkout's registry for a slot. */
function registerSlot(
  harnessRoot: string,
  agentId: number,
  mode: HarSlotMode,
  workDir: string,
  worktreePath?: string,
): void {
  const dir = path.join(harnessRoot, '.har', 'slots');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `agent-${agentId}.json`),
    JSON.stringify({
      version: 1,
      agentId,
      projectName: 'app',
      mode,
      workDir,
      ...(worktreePath ? { worktreePath } : {}),
      status: 'active',
      createdAt: new Date().toISOString(),
    }),
  );
}

function runFiles(harnessRoot: string): string[] {
  const dir = path.join(harnessRoot, '.har', 'runs');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.json'));
}

describe('state root from inside a HAR slot worktree (#558)', () => {
  it('writes a root-harness slot’s runs to the main checkout when cwd is the worktree', () => {
    const { base, main } = makeMonorepo();
    const slot = addWorktree(main, base, 'slot-3');
    registerSlot(main, 3, 'worktree', slot, slot);

    expect(resolveHarnessRoot(slot)).toBe(main);
    expect(resolveHarnessRoot(path.join(slot, '.har'))).toBe(main);
    expect(resolveCheckoutHarnessRoot(slot)).toBe(slot);
    expect(findSessionWorktreeOwner(slot)).toEqual({ harnessRoot: main, checkout: main, agentId: 3 });

    const run = createRun({ repoPath: slot, trigger: 'cli' }, { stageId: 'verify', kind: 'verify', agentId: 3 });
    finishRun(slot, run.runId, { status: 'pass' });

    expect(run.harnessRoot).toBe(main);
    expect(runFiles(main)).toHaveLength(1);
    expect(runFiles(slot)).toHaveLength(0);
    // Read from either side: status in the main checkout sees the verify.
    expect(listRuns(main).map((r) => r.runId)).toEqual([run.runId]);
    expect(listRuns(slot).map((r) => r.runId)).toEqual([run.runId]);
  });

  it('maps a subdirectory harness onto the same path in the main checkout', () => {
    const { base, main } = makeMonorepo();
    const slot = addWorktree(main, base, 'control-slot-1');
    const mainControl = path.join(main, 'control');
    const slotControl = path.join(slot, 'control');
    registerSlot(mainControl, 1, 'worktree', slotControl, slot);

    expect(resolveHarnessRoot(slotControl)).toBe(mainControl);
    expect(resolveHarnessRoot(path.join(slotControl, 'src'))).toBe(mainControl);
    // The root harness of that worktree is not a root slot: unchanged.
    expect(resolveHarnessRoot(slot)).toBe(slot);

    const run = createRun({ repoPath: slotControl, trigger: 'cli' }, { stageId: 'verify', agentId: 1 });
    expect(run.harnessRoot).toBe(mainControl);
    expect(runFiles(mainControl)).toHaveLength(1);
    expect(runFiles(slotControl)).toHaveLength(0);
  });

  it('finds the slot registry from the worktree, so complete works there (#331)', () => {
    const { base, main } = makeMonorepo();
    const slot = addWorktree(main, base, 'slot-2');
    registerSlot(main, 2, 'worktree', slot, slot);

    const context = resolveSlotRegistryContext(slot, 2);
    expect(context?.harnessRoot).toBe(main);
    expect(context?.session.workDir).toBe(slot);
  });
  it('prints one stderr note on the CLI, only for state commands from a slot worktree', () => {
    const { base, main } = makeMonorepo();
    const slot = addWorktree(main, base, 'slot-5');
    registerSlot(main, 5, 'worktree', slot, slot);
    const writes: string[] = [];
    const spy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      noteSessionWorktreeRedirect({ repo: main, _: ['env', 'verify'] });
      noteSessionWorktreeRedirect({ repo: slot, _: ['env', 'maintain'] });
      expect(writes).toEqual([]);
      noteSessionWorktreeRedirect({ repo: slot, _: ['env', 'verify'] });
      noteSessionWorktreeRedirect({ repo: slot, _: ['env', 'status'] });
    } finally {
      spy.mockRestore();
    }
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("slot 5's worktree");
    expect(writes[0]).toContain(main);
  });
});

describe('state root parity outside HAR slot worktrees', () => {
  it('keeps the main checkout and in-place (--no-worktree) slots where they are', () => {
    const { main } = makeMonorepo();
    registerSlot(main, 1, 'root', main);

    expect(resolveHarnessRoot(main)).toBe(main);
    expect(resolveHarnessRoot(path.join(main, 'control'))).toBe(path.join(main, 'control'));
    expect(findSessionWorktreeOwner(main)).toBeUndefined();

    const run = createRun({ repoPath: main, trigger: 'cli' }, { stageId: 'verify', agentId: 1 });
    expect(run.harnessRoot).toBe(main);
    expect(runFiles(main)).toHaveLength(1);
  });

  it('keeps a worktree HAR did not create on its own state (#253)', () => {
    const { base, main } = makeMonorepo();
    const unowned = addWorktree(main, base, 'conductor-ws');
    expect(resolveHarnessRoot(unowned)).toBe(unowned);

    // An in-place launch inside it is registered in the workspace itself, and
    // an `external` entry in the main checkout does not claim it either.
    registerSlot(unowned, 1, 'external', unowned, unowned);
    registerSlot(main, 4, 'external', unowned, unowned);
    expect(resolveHarnessRoot(unowned)).toBe(unowned);

    const run = createRun({ repoPath: unowned, trigger: 'cli' }, { stageId: 'verify', agentId: 1 });
    expect(runFiles(unowned)).toHaveLength(1);
    expect(runFiles(main).filter((f) => f.includes(run.runId.slice(0, 8)))).toHaveLength(0);
  });

  it('leaves a repo without git alone', () => {
    const plain = tempDir('har-558-plain-');
    fs.writeFileSync(path.join(plain, 'package.json'), '{"name":"app","version":"1.0.0"}\n');
    scaffoldHarnessBoilerplate(plain, { force: true, profile: 'cli' });
    expect(resolveHarnessRoot(path.join(plain, '.har'))).toBe(plain);
    expect(findSessionWorktreeOwner(plain)).toBeUndefined();
  });
});
