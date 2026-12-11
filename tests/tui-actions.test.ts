import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DashboardProject } from '../src/core/dashboard';
import { execFileSync } from 'child_process';
import { checkoutHead, jobOutcomeLine, readLogTail, startHarJob, worktreeDirty } from '../src/cli/tui/actions';
import { nextFreeSlot, planAction, slotActionHints, type ActionPlan } from '../src/cli/tui/slot-actions';
import type { AgentSlotStatus } from '../src/harness/schema';

const slot = (over: Partial<AgentSlotStatus>): AgentSlotStatus => ({ agentId: 1, active: false, harnessUsage: 'none', ...over }) as AgentSlotStatus;

function project(slots: AgentSlotStatus[], over: Partial<DashboardProject['status'] & object> = {}): DashboardProject {
  return {
    repoPath: '/r/har',
    label: 'os-factory/har',
    collectedAt: '',
    status: { repoPath: '/r/har', harnessRoot: '/r/har', slots, generatedAt: '', ...over },
    runs: [],
    workUnits: [],
  };
}

const har = project([
  slot({ agentId: 1, active: true, branch: 'feat/x', baseBranch: 'main', lastVerifyStatus: 'pass' }),
  slot({ agentId: 2, active: true, dirty: true, ahead: 3, baseBranch: 'main', lastVerifyStatus: 'fail' }),
  slot({ agentId: 3, active: true, running: { stageId: 'verify', startedAt: '2026-12-10T09:59:00.000Z' } }),
  slot({ agentId: 4, active: true, sessionStatus: 'failed' }),
  slot({ agentId: 5 }),
  slot({ agentId: 6 }),
]);

const plan = (r: ReturnType<typeof planAction>): ActionPlan => {
  if ('error' in r) throw new Error(r.error);
  return r;
};
const error = (r: ReturnType<typeof planAction>): string => ('error' in r ? r.error : `no error: ${r.question}`);
const at = (agentId: number) => ({ kind: 'slot' as const, repoPath: '/r/har', agentId });

describe('har tui slot actions', () => {
  it('launches the lowest free slot of a project, from the main checkout head', () => {
    expect(nextFreeSlot(har)).toBe(5);
    const p = plan(
      planAction('launch', { kind: 'project', repoPath: '/r/har' }, har, {
        work: { workId: 'ENG-7', workTitle: 'Fix login' },
        head: { branch: 'main', sha: '6e52a5237c5a3e81' },
      }),
    );
    expect(p.agentId).toBe(5);
    expect(p.args).toEqual(['env', 'launch', '5', '--repo', '/r/har', '--work-id', 'ENG-7', '--work-title', 'Fix login']);
    expect(p.question).toBe('Launch slot os-factory/har#5 from main @ 6e52a52 for ENG-7?');
    expect(p.warnings).toEqual([]);
  });

  it('launches the selected slot when it is free, and the next free one when it is in use', () => {
    expect(plan(planAction('launch', at(6), har)).agentId).toBe(6);
    expect(plan(planAction('launch', at(1), har)).agentId).toBe(5);
    expect(plan(planAction('launch', at(6), har)).args).toEqual(['env', 'launch', '6', '--repo', '/r/har']);
  });

  it('says when every slot is taken, or the checkout is not on a trunk branch', () => {
    const full = project([slot({ agentId: 1, active: true })]);
    expect(error(planAction('launch', { kind: 'project', repoPath: '/r/har' }, full))).toMatch(/Every slot of os-factory\/har is in use/);
    const stacked = plan(planAction('launch', at(5), har, { head: { branch: 'feat/y' } }));
    expect(stacked.warnings[0]).toMatch(/on feat\/y: the new branch stacks on it/);
    const noWorktree = project([slot({ agentId: 1 })], { worktreeMode: { enabled: false, source: 'default' } } as never);
    expect(plan(planAction('launch', at(1), noWorktree)).warnings[0]).toMatch(/runs in the main checkout/);
  });

  it('completes a slot, and warns when its tree is dirty or its last verify did not pass', () => {
    const clean = plan(planAction('complete', at(1), har));
    expect(clean.args).toEqual(['env', 'complete', '1', '--repo', '/r/har']);
    expect(clean.warnings).toEqual([]);
    expect(clean.typeToConfirm).toBeUndefined();
    const dirty = plan(planAction('complete', at(2), har));
    expect(dirty.warnings.join(' ')).toMatch(/uncommitted changes/);
    expect(dirty.warnings.join(' ')).toMatch(/last verify did not pass/);
    expect(plan(planAction('complete', at(4), har)).warnings.join(' ')).toMatch(/It has not been verified/);
    const reverify = plan(planAction('complete-verify', at(2), har));
    expect(reverify.args).toEqual(['env', 'complete', '2', '--verify', '--repo', '/r/har']);
    expect(reverify.warnings.join(' ')).not.toMatch(/last verify/);
  });

  it('makes you type teardown when the slot has uncommitted changes', () => {
    const clean = plan(planAction('teardown', at(1), har));
    expect(clean.args).toEqual(['env', 'teardown', '1', '--repo', '/r/har']);
    expect(clean.typeToConfirm).toBeUndefined();
    const dirty = plan(planAction('teardown', at(2), har));
    expect(dirty.typeToConfirm).toBe('teardown');
    expect(dirty.warnings).toEqual([
      'Its worktree has uncommitted changes: teardown deletes them.',
      'Its branch has 3 commits not on main: the branch is kept, push it if it is not yet.',
    ]);
    // Teardown is the one action that may stop a running stage.
    expect(plan(planAction('teardown', at(3), har)).warnings[0]).toMatch(/running verify: teardown stops it/);
  });

  it('refuses actions that cannot run, with the reason', () => {
    expect(error(planAction('complete', at(5), har))).toMatch(/is free: launch it with n/);
    expect(error(planAction('verify', at(3), har))).toMatch(/is running verify/);
    expect(error(planAction('recover', at(1), har))).toMatch(/recover resumes a failed or partial launch/);
    expect(error(planAction('complete', { kind: 'project', repoPath: '/r/har' }, har))).toBe('Select a slot to complete');
    expect(error(planAction('verify', at(1), har, { busy: (_r, id) => id === 1 }))).toMatch(/already has a job running/);
    expect(error(planAction('launch', at(5), har, { busy: (_r, id) => id === 5 }))).toMatch(/already has a job running/);
    expect(error(planAction('verify', at(1), undefined))).toMatch(/no status yet/);
  });

  it('verifies and recovers with the same commands a person types', () => {
    expect(plan(planAction('verify', at(1), har)).args).toEqual(['env', 'verify', '1', '--repo', '/r/har']);
    expect(plan(planAction('verify-full', at(1), har)).args).toEqual(['env', 'verify', '1', '--full', '--repo', '/r/har']);
    expect(plan(planAction('recover', at(4), har)).args).toEqual(['env', 'recover', '4', '--repo', '/r/har']);
  });

  it('lists the keys that work on a slot', () => {
    expect(slotActionHints(har.status!.slots[4])).toBe('<n> launch');
    expect(slotActionHints(har.status!.slots[2])).toBe('<x> teardown  <L> jobs');
    expect(slotActionHints(har.status!.slots[0])).toBe(
      '<v> verify  <V> verify --full  <c> complete  <C> complete --verify  <x> teardown',
    );
    expect(slotActionHints(har.status!.slots[3])).toMatch(/<R> recover$/);
  });
});

describe('har tui background jobs', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-tui-job-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('runs the CLI in the harness root, logs its output and reports the exit code', async () => {
    const cli = path.join(dir, 'fake-har.js');
    fs.writeFileSync(cli, 'console.log("cwd=" + process.cwd()); console.log("args=" + process.argv.slice(2).join(" ")); process.exit(3);');
    const job = startHarJob({ cliEntry: cli, harnessRoot: dir, args: ['env', 'teardown', '2'], name: 'teardown-agent-2' });
    expect(job.logPath).toBe(path.join(dir, '.har', 'logs', 'tui-teardown-agent-2.log'));
    expect(await job.done).toBe(3);
    expect(readLogTail(job.logPath, 10)).toEqual([
      '$ har env teardown 2',
      `cwd=${fs.realpathSync(dir)}`,
      'args=env teardown 2',
    ]);
    expect(readLogTail(job.logPath, 1)).toEqual(['args=env teardown 2']);
  });

  it('reads no tail from a missing log, and strips colors and carriage returns', () => {
    expect(readLogTail(path.join(dir, 'nope.log'), 5)).toEqual([]);
    const log = path.join(dir, 'x.log');
    fs.writeFileSync(log, '\x1b[32m✓ ok\x1b[0m\nstep 1\rstep 2\r\n\n');
    expect(readLogTail(log, 5)).toEqual(['✓ ok', 'step 1', 'step 2']);
  });

  it('reads the branch the main checkout is on', () => {
    expect(checkoutHead(dir)).toEqual({ branch: undefined, sha: undefined });
    const head = checkoutHead(process.cwd());
    expect(head.sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('tells whether a worktree has uncommitted changes, untracked files included', () => {
    expect(worktreeDirty(undefined)).toBeUndefined();
    expect(worktreeDirty(path.join(dir, 'missing'))).toBeUndefined();
    execFileSync('git', ['init', '-q', dir]);
    expect(worktreeDirty(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
    expect(worktreeDirty(dir)).toBe(true);
  });

  it('shows the error line of a finished job, else its last line', () => {
    expect(
      jobOutcomeLine([
        '$ har env complete 5',
        '✗ No passing full validation matches the current worktree.',
        'Or free the slot without claiming completion: har env teardown 5',
      ]),
    ).toBe('✗ No passing full validation matches the current worktree.');
    expect(jobOutcomeLine(['$ har env teardown 2', '✓ Agent 2 torn down'])).toBe('✓ Agent 2 torn down');
    expect(jobOutcomeLine(['Error: boom', 'at x'])).toBe('Error: boom');
    expect(jobOutcomeLine([])).toBe('');
  });
});
