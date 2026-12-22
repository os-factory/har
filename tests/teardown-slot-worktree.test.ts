import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveSlotWorktreePath } from '../src/core/slot-worktree';
import { readSlotRegistry, writeSlotRegistry } from '../src/core/slot-registry';
import { teardownSession } from '../src/runtime/teardown';

// BE-3890: teardown must free whatever status sees as holding the slot, and
// never print success while that worktree is still on disk.

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

describe('teardown finds the slot worktree the way status does (BE-3890)', () => {
  let home: string;
  let repo: string;
  const exec = jest.fn(() => ({ stdout: '', code: 0 }));

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-be3890-')));
    repo = path.join(home, 'repo');
    fs.mkdirSync(path.join(repo, '.har'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.har', 'harness.env'), 'export HARNESS_PROJECT_NAME=be3890\n');
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'init');
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.env.agent.*\n');
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  function launchNamedWorktree(agentId: number): { worktree: string; branch: string } {
    const branch = `main-abcd-har-agent-${agentId}-wxyz`;
    const worktree = path.join(home, 'worktrees', branch);
    git(repo, 'worktree', 'add', '-q', '-b', branch, worktree);
    fs.writeFileSync(path.join(worktree, `.env.agent.${agentId}`), 'AGENT_ID=3\n');
    return { worktree, branch };
  }

  async function teardown(agentId: number): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    const result = await teardownSession({
      repoPath: repo,
      agentId,
      homeDir: home,
      exec,
      out: (m) => lines.push(m),
    });
    return { code: result.code, text: lines.join('\n') };
  }

  it('removes a clean launch-named worktree when the slot has no session record', async () => {
    const { worktree, branch } = launchNamedWorktree(3);
    expect(resolveSlotWorktreePath(repo, 3, undefined, home)).toBe(worktree);

    const { code, text } = await teardown(3);

    expect(code).toBe(0);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(text).toContain(`✓ Removed worktree: ${worktree}`);
    expect(text).toContain(`✓ Kept branch: ${branch}`);
    expect(text).toContain('✓ Agent 3 torn down');
    // The slot is free by status's own lookup, so launch is no longer blocked.
    expect(resolveSlotWorktreePath(repo, 3, undefined, home)).toBeUndefined();
    expect(git(repo, 'branch', '--list', branch)).toContain(branch);
  });

  it('says there is nothing to tear down instead of reporting success', async () => {
    const { code, text } = await teardown(3);

    expect(code).toBe(0);
    expect(text).toContain('Agent 3: no session record and no worktree found');
    expect(text).toContain('run teardown from there');
    expect(text).not.toContain('torn down');
  });

  it('leaves a dirty worktree with no session record in place and fails', async () => {
    const { worktree } = launchNamedWorktree(3);
    fs.writeFileSync(path.join(worktree, 'wip.txt'), 'unsaved\n');

    const { code, text } = await teardown(3);

    expect(code).toBe(1);
    expect(fs.existsSync(path.join(worktree, 'wip.txt'))).toBe(true);
    expect(text).toContain('has uncommitted changes');
    expect(text).not.toContain('torn down');
  });

  it('keeps the record when another worktree still holds the slot, and a rerun frees it', async () => {
    const { worktree: recorded, branch } = launchNamedWorktree(3);
    const other = path.join(home, 'worktrees', 'other-ef01-har-agent-3-zzzz');
    git(repo, 'worktree', 'add', '-q', '-b', 'other-ef01-har-agent-3-zzzz', other);
    fs.writeFileSync(path.join(other, '.env.agent.3'), 'AGENT_ID=3\n');
    writeSlotRegistry(repo, {
      agentId: 3,
      projectName: 'be3890',
      mode: 'worktree',
      workDir: recorded,
      worktreePath: recorded,
      branch,
      status: 'active',
    });

    const { code, text } = await teardown(3);

    expect(fs.existsSync(recorded)).toBe(false);
    expect(code).toBe(1);
    expect(text).toContain(`slot 3 is still held by ${other}`);
    expect(text).not.toContain('torn down');
    expect(readSlotRegistry(repo, 3)?.worktreePath).toBe(recorded);

    // The recorded worktree is gone, so the rerun finds the other one and keeps its branch, not the record's.
    const rerun = await teardown(3);
    expect(rerun.code).toBe(0);
    expect(fs.existsSync(other)).toBe(false);
    expect(rerun.text).toContain('✓ Kept branch: other-ef01-har-agent-3-zzzz');
    expect(rerun.text).toContain('✓ Agent 3 torn down');
    expect(readSlotRegistry(repo, 3)).toBeUndefined();
  });

  it('still removes the recorded worktree when the record is there', async () => {
    const { worktree, branch } = launchNamedWorktree(3);
    writeSlotRegistry(repo, {
      agentId: 3,
      projectName: 'be3890',
      mode: 'worktree',
      workDir: worktree,
      worktreePath: worktree,
      branch,
      status: 'active',
    });

    const { code, text } = await teardown(3);

    expect(code).toBe(0);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(text).toContain('✓ Agent 3 torn down');
  });

  it('stops the repo\'s shared services with its last slot, not before (BE-4054)', async () => {
    fs.writeFileSync(path.join(repo, '.har', 'ecosystem.agent.template.cjs'), 'module.exports = { apps: [] };\n');
    fs.appendFileSync(path.join(repo, '.har', 'harness.env'), 'export HARNESS_INFRA_SERVICES=mailpit\n');
    for (const id of [3, 4]) {
      const { worktree, branch } = launchNamedWorktree(id);
      writeSlotRegistry(repo, { agentId: id, projectName: 'be3890', mode: 'worktree', workDir: worktree, worktreePath: worktree, branch, notifyControl: false });
    }
    const composeDown = () =>
      exec.mock.calls.filter((c: unknown[]) => c[0] === 'docker' && (c[1] as string[]).join(' ') === 'compose -p har-be3890 down');

    const first = await teardown(3);
    expect(first.code).toBe(0);
    expect(composeDown()).toHaveLength(0);

    const last = await teardown(4);
    expect(last.code).toBe(0);
    expect(composeDown()).toHaveLength(1);
    expect(last.text).toContain('✓ Stopped shared services: har-be3890 (last slot)');
  });
});
