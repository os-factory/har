import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { assertSupportedHarness, initHarness, maintainHarness } from '../src/core/harness';
import { HarUsageError } from '../src/core/expected-errors';
import { checkCommitGate } from '../src/core/hooks';
import { findNewerHarness } from '../src/harness/newer-harness';
import { handleMcpToolCall } from '../src/mcp/server';
import { refuseNewerHarness } from '../src/cli';

let mockHome = '';
jest.mock('os', () => {
  const actual = jest.requireActual('os');
  return { ...actual, homedir: jest.fn(() => mockHome || actual.homedir()) };
});

const finishWithError = jest.fn(async (_err: unknown) => undefined);
jest.mock('../src/cli/finish-command', () => ({
  ...jest.requireActual('../src/cli/finish-command'),
  finishWithError: (err: unknown) => finishWithError(err),
}));

beforeEach(() => finishWithError.mockClear());

const NEEDS_HAR_3 = 'This harness needs HAR 3, run har upgrade';

const created: string[] = [];

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har3-guard-'));
  created.push(dir);
  return dir;
}

/** A committed repository whose harness has only HAR 3 files. */
function har3Repo(): string {
  const dir = tmp();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'har@test.local');
  git(dir, 'config', 'user.name', 'har');
  fs.mkdirSync(path.join(dir, '.har'));
  fs.writeFileSync(path.join(dir, '.har', 'config.json'), '{"version":3}\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function stageChange(dir: string): void {
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  git(dir, 'add', '-A');
}

function worktree(repo: string, branch: string): string {
  const dir = path.join(tmp(), 'wt');
  git(repo, 'worktree', 'add', '-q', dir, '-b', branch);
  return dir;
}

afterAll(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

describe('findNewerHarness', () => {
  it('finds a HAR 3 harness from the repo root and from a subdirectory', () => {
    const repo = har3Repo();
    fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
    expect(findNewerHarness(repo)).toBe(repo);
    expect(findNewerHarness(path.join(repo, 'src', 'deep'))).toBe(repo);
  });

  it.each(['manifest.json', 'stages.json'])('leaves a harness that still has %s alone', (file) => {
    const repo = har3Repo();
    fs.writeFileSync(path.join(repo, '.har', file), '{"version":"1"}\n');
    expect(findNewerHarness(repo)).toBeUndefined();
  });

  it('lets a nested 2.x harness work inside a HAR 3 repository', () => {
    const repo = har3Repo();
    const nested = path.join(repo, 'docs');
    fs.mkdirSync(path.join(nested, '.har'), { recursive: true });
    fs.writeFileSync(path.join(nested, '.har', 'manifest.json'), '{"version":"1"}\n');
    expect(findNewerHarness(nested)).toBeUndefined();
    expect(findNewerHarness(repo)).toBe(repo);
  });

  it('does not look above the checkout, nor at a repo without a harness', () => {
    const outer = tmp();
    fs.mkdirSync(path.join(outer, '.har'));
    fs.writeFileSync(path.join(outer, '.har', 'config.json'), '{}\n');
    const inner = path.join(outer, 'repo');
    fs.mkdirSync(inner);
    git(inner, 'init', '-q');
    expect(findNewerHarness(inner)).toBeUndefined();
  });

  it('never takes the machine settings in ~/.har for a harness', () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, '.har'));
    fs.writeFileSync(path.join(home, '.har', 'config.json'), '{}\n');
    mockHome = home;
    try {
      expect(findNewerHarness(home)).toBeUndefined();
    } finally {
      mockHome = '';
    }
  });
});

describe('a 2.x HAR on a HAR 3 harness', () => {
  it('refuses to init or maintain it, and writes nothing', async () => {
    const repo = har3Repo();
    expect(() => assertSupportedHarness(repo)).toThrow(HarUsageError);
    await expect(initHarness({ repoPath: repo, force: true })).rejects.toThrow(NEEDS_HAR_3);
    await expect(maintainHarness({ repoPath: repo })).rejects.toThrow(NEEDS_HAR_3);
    expect(fs.readdirSync(path.join(repo, '.har'))).toEqual(['config.json']);
  });

  it.each(['har_get_status', 'har_describe_project', 'har_init_harness', 'har_maintain'])(
    'refuses the MCP tool %s',
    async (tool) => {
      const repo = har3Repo();
      await expect(handleMcpToolCall(tool, { repo })).rejects.toThrow(NEEDS_HAR_3);
      expect(fs.readdirSync(path.join(repo, '.har'))).toEqual(['config.json']);
    },
  );

  it.each(['onboard', 'env', 'plugin', 'pipeline', 'line', 'agents'])('stops har %s before it runs', async (command) => {
    const repo = har3Repo();
    await refuseNewerHarness({ _: [command], repo });
    expect(finishWithError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(NEEDS_HAR_3) }));
  });

  it.each(['upgrade', 'hooks', 'kerno', 'proof'])('leaves har %s alone', async (command) => {
    await refuseNewerHarness({ _: [command], repo: har3Repo() });
    expect(finishWithError).not.toHaveBeenCalled();
  });

  it('leaves a command with no repository, such as har env cleanup, alone', async () => {
    await refuseNewerHarness({ _: ['env', 'cleanup'] });
    expect(finishWithError).not.toHaveBeenCalled();
  });
});

describe('the commit gate of a 2.x HAR on a HAR 3 harness', () => {
  it.each(['main-ab12-har-agent-1-x1y2', 'main-har-workspace-1-x1y2'])('blocks in the HAR worktree %s', (branch) => {
    const wt = worktree(har3Repo(), branch);
    stageChange(wt);
    const result = checkCommitGate(wt, {});
    expect(result.exitCode).toBe(1);
    expect(result.messages.join('\n')).toContain('commit blocked');
    expect(result.messages.join('\n')).toContain('needs HAR 3, run har upgrade');
  });

  it('warns, and lets the commit through, outside HAR worktrees', () => {
    const repo = har3Repo();
    stageChange(repo);
    const result = checkCommitGate(repo, {});
    expect(result.exitCode).toBe(0);
    expect(result.messages.join('\n')).toContain('needs HAR 3, run har upgrade');
  });

  it('is skipped with a reason, like any other block', () => {
    const wt = worktree(har3Repo(), 'main-ab12-har-agent-1-x1y2');
    stageChange(wt);
    expect(checkCommitGate(wt, { HAR_SKIP_GATE: '1' }).exitCode).toBe(1);
    const skipped = checkCommitGate(wt, { HAR_SKIP_GATE: '1', HAR_SKIP_GATE_REASON: 'hotfix' });
    expect(skipped).toMatchObject({ exitCode: 0, skipped: true });
  });

  it('stays silent in a repo with no harness', () => {
    const repo = har3Repo();
    fs.rmSync(path.join(repo, '.har'), { recursive: true });
    stageChange(repo);
    expect(checkCommitGate(repo, {})).toEqual({ exitCode: 0, messages: [] });
  });
});
