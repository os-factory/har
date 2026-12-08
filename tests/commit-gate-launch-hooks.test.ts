import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { ensureCommitGateHooks } from '../src/core/commit-gate-onboarding';
import { getHooksStatus } from '../src/core/hooks';
import { launchEnvironment } from '../src/core/run-service';

// #541: launch installs the hooks a committed gate needs. The launch pipeline
// itself is stubbed: these tests assert what happens before it runs.
jest.mock('../src/runtime', () => {
  const actual = jest.requireActual('../src/runtime');
  return { ...actual, launchSession: jest.fn(async () => ({ code: 0 })) };
});

const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');
const dirs: string[] = [];
let savedPreferences: string | undefined;

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

/** A fresh clone of a repository whose committed .har/stages.json records the gate. */
function cloneWithGate(commitGate: Record<string, unknown> | undefined): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-gate-launch-'));
  dirs.push(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  fs.cpSync(path.join(FIXTURE, '.har'), path.join(dir, '.har'), { recursive: true });
  for (const sub of ['runs', 'slots', 'work-units', 'work-attempts', 'validation-bindings']) {
    fs.rmSync(path.join(dir, '.har', sub), { recursive: true, force: true });
  }
  const stagesPath = path.join(dir, '.har', 'stages.json');
  const stages = JSON.parse(fs.readFileSync(stagesPath, 'utf8'));
  if (commitGate) stages.commitGate = commitGate;
  else delete stages.commitGate;
  fs.writeFileSync(stagesPath, `${JSON.stringify(stages, null, 2)}\n`);
  return dir;
}

function setPreference(install: 'prompt' | 'always' | 'never'): void {
  const file = path.join(dirs[0] ?? os.tmpdir(), 'preferences.json');
  fs.writeFileSync(file, JSON.stringify({ commitGate: { install, mode: 'block', scope: 'worktrees' } }));
  process.env.HAR_PREFERENCES_PATH = file;
}

// Chosen with `har onboard` on another clone (or by a teammate), then committed.
const BLOCK = { enabled: true, mode: 'block', scope: 'worktrees', recordedBy: 'onboard' };

beforeEach(() => {
  savedPreferences = process.env.HAR_PREFERENCES_PATH;
  // No preference file: the default (prompt), never the developer's ~/.har/preferences.json.
  process.env.HAR_PREFERENCES_PATH = path.join(os.tmpdir(), `har-no-preferences-${process.pid}.json`);
});

afterEach(() => {
  if (savedPreferences === undefined) delete process.env.HAR_PREFERENCES_PATH;
  else process.env.HAR_PREFERENCES_PATH = savedPreferences;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('har env launch installs the hooks a committed commit gate needs (#541)', () => {
  it('installs pre-commit and post-commit in a fresh clone, says so once, and a second launch changes nothing', async () => {
    const repo = cloneWithGate(BLOCK);
    expect(getHooksStatus(repo).preCommitInstalled).toBe(false);

    const first = await launchEnvironment({ repoPath: repo, agentId: 1, capture: true });

    expect(first.code).toBe(0);
    expect(getHooksStatus(repo)).toMatchObject({ preCommitInstalled: true, postCommitInstalled: true });
    const gateLines = (first.banner ?? []).filter((line) => line.startsWith('Commit gate:'));
    expect(gateLines).toEqual([
      expect.stringMatching(/^Commit gate: block in \.har\/stages\.json — installed its pre-commit and post-commit hooks in this clone \(.+hooks\)$/),
    ]);
    const preCommit = fs.readFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), 'utf8');

    const second = await launchEnvironment({ repoPath: repo, agentId: 2, capture: true });

    expect(second.code).toBe(0);
    expect((second.banner ?? []).some((line) => line.startsWith('Commit gate:'))).toBe(false);
    expect(fs.readFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), 'utf8')).toBe(preCommit);
  }, 30_000);

  it('with core.hooksPath set, prints one pointer line, writes no hook and still launches', async () => {
    const repo = cloneWithGate(BLOCK);
    fs.mkdirSync(path.join(repo, '.husky', '_'), { recursive: true });
    git(repo, ['config', 'core.hooksPath', '.husky/_']);

    const result = await launchEnvironment({ repoPath: repo, agentId: 1, capture: true });

    expect(result.code).toBe(0);
    const gateLines = (result.banner ?? []).filter((line) => line.startsWith('Commit gate:'));
    expect(gateLines).toHaveLength(1);
    expect(gateLines[0]).toContain('core.hooksPath is ".husky/_"');
    expect(gateLines[0]).toContain('har hooks install --managed');
    expect(fs.existsSync(path.join(repo, '.git', 'hooks', 'har-pre-commit'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.husky', 'pre-commit'))).toBe(false);
  }, 30_000);
});

describe('ensureCommitGateHooks', () => {
  it('installs nothing and says nothing when the gate is off or not configured', () => {
    const off = cloneWithGate({ ...BLOCK, enabled: false, recordedBy: 'onboard' });
    expect(ensureCommitGateHooks(off)).toEqual({ action: 'none' });
    const none = cloneWithGate(undefined);
    expect(ensureCommitGateHooks(none)).toEqual({ action: 'none' });
    expect(getHooksStatus(off).preCommitInstalled).toBe(false);
    expect(getHooksStatus(none).preCommitInstalled).toBe(false);
  });

  it('installs nothing for a gate nobody chose (scaffold default, 1.x harness), and says how to choose', () => {
    const repo = cloneWithGate({ enabled: true, mode: 'block', scope: 'worktrees' });
    const result = ensureCommitGateHooks(repo);
    expect(result.action).toBe('unchosen');
    expect(result.line).toBe(
      'Commit gate: .har/stages.json says block, but nobody chose it and its hooks are not installed, so nothing is checked (choose: har env maintain --commit-gate off|warn|block)',
    );
    expect(getHooksStatus(repo).preCommitInstalled).toBe(false);
  });

  it('respects the never preference: no hooks, no question, no line', () => {
    const repo = cloneWithGate(BLOCK);
    setPreference('never');
    expect(ensureCommitGateHooks(repo)).toEqual({ action: 'skipped' });
    expect(getHooksStatus(repo).preCommitInstalled).toBe(false);
  });

  it('points at --force when core.hooksPath is not husky', () => {
    const repo = cloneWithGate({ ...BLOCK, mode: 'warn' });
    git(repo, ['config', 'core.hooksPath', 'githooks']);
    const result = ensureCommitGateHooks(repo);
    expect(result.action).toBe('pointer');
    expect(result.line).toContain('Commit gate: warn in .har/stages.json');
    expect(result.line).toContain('har hooks install --force');
  });

  it('is a no-op outside a git checkout', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-gate-nogit-'));
    dirs.push(dir);
    fs.cpSync(path.join(FIXTURE, '.har'), path.join(dir, '.har'), { recursive: true });
    expect(ensureCommitGateHooks(dir)).toEqual({ action: 'none' });
  });
});
