import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import {
  DEFAULT_STAGE_TIMEOUT_MS,
  HarnessStageSchema,
  validateHarnessEnvSource,
} from '../src/harness/schema';
import { resolveStageTimeoutMs } from '../src/harness/stages';
import { formatTimeout, runShellCommand, TIMEOUT_EXIT_CODE } from '../src/utils/shell';
import { runStage } from '../src/core/run-service';
import { getRun } from '../src/core/runs';

/**
 * #556: a stage that never exits must not hang verify, a line gate or
 * run-stage. Past its limit HAR kills the whole process tree and records the
 * stage as failed with reason `timeout`.
 */

const RUNNER = path.join(__dirname, '..', 'src', 'templates', 'runtime', 'verify-runner.mjs');
const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-stage-timeout-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Alive and not a zombie (a zombie is dead, merely not reaped yet). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch {
    return true;
  }
}

async function waitDead(pids: number[], ms = 3000): Promise<number[]> {
  const deadline = Date.now() + ms;
  let living = pids.filter(alive);
  while (living.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    living = living.filter(alive);
  }
  return living;
}

/**
 * A stage command whose process tree outlives any sane limit: the stage shell
 * starts a child bash, which starts a grandchild `sleep`. Both pids land in
 * `pidFile` once running.
 */
function hangingCommand(pidFile: string, opts: { ignoreTerm?: boolean } = {}): string {
  const trap = opts.ignoreTerm ? "trap '' TERM; " : '';
  return `${trap}bash -c 'sleep 300 & echo "$$ $!" > ${pidFile}; wait'`;
}

/**
 * Long enough for the stage shell to start its child and grandchild and write
 * `pidFile` on a loaded CI runner: a shorter limit can kill the tree before the
 * pids are written, and the test then has nothing to check.
 */
const TREE_TIMEOUT_MS = 2000;

function readPids(pidFile: string): number[] {
  return fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number);
}

describe('stage timeoutMs schema', () => {
  it('accepts a positive integer and leaves it optional', () => {
    expect(HarnessStageSchema.parse({ id: 'a', kind: 'test', command: 'true', timeoutMs: 90000 }).timeoutMs).toBe(
      90000,
    );
    expect(HarnessStageSchema.parse({ id: 'a', kind: 'test', command: 'true' }).timeoutMs).toBeUndefined();
  });

  it.each([0, -1, 1.5, '600'])('rejects %p', (timeoutMs) => {
    expect(HarnessStageSchema.safeParse({ id: 'a', kind: 'test', command: 'true', timeoutMs }).success).toBe(false);
  });

  it('validates HARNESS_STAGE_TIMEOUT_MS in harness.env', () => {
    const ok = validateHarnessEnvSource('HARNESS_PROJECT_NAME=x\nHARNESS_STAGE_TIMEOUT_MS=600000\n');
    expect(ok.ok).toBe(true);
    const bad = validateHarnessEnvSource('HARNESS_PROJECT_NAME=x\nHARNESS_STAGE_TIMEOUT_MS=0\n');
    expect(bad.ok).toBe(false);
  });

  it('resolves stage, then harness.env, then the 30 minute default', () => {
    expect(DEFAULT_STAGE_TIMEOUT_MS).toBe(30 * 60 * 1000);
    expect(resolveStageTimeoutMs({ timeoutMs: 1000 }, { HARNESS_STAGE_TIMEOUT_MS: '5000' })).toBe(1000);
    expect(resolveStageTimeoutMs({}, { HARNESS_STAGE_TIMEOUT_MS: '5000' })).toBe(5000);
    expect(resolveStageTimeoutMs({}, { HARNESS_STAGE_TIMEOUT_MS: 'soon' })).toBe(DEFAULT_STAGE_TIMEOUT_MS);
    expect(resolveStageTimeoutMs({}, {})).toBe(DEFAULT_STAGE_TIMEOUT_MS);
  });

  it('the packaged verify runner carries the same default', () => {
    const runner = fs.readFileSync(RUNNER, 'utf8');
    const match = runner.match(/const DEFAULT_STAGE_TIMEOUT_MS = ([\d *]+);/);
    expect(match).not.toBeNull();
    const value = match![1].split('*').reduce((acc, n) => acc * Number(n.trim()), 1);
    expect(value).toBe(DEFAULT_STAGE_TIMEOUT_MS);
  });

  it('formats limits for messages', () => {
    expect(formatTimeout(250)).toBe('250ms');
    expect(formatTimeout(90000)).toBe('1m 30s');
    expect(formatTimeout(DEFAULT_STAGE_TIMEOUT_MS)).toBe('30m');
  });
});

describe('runShellCommand with timeoutMs', () => {
  it('kills the whole process tree, grandchild included', async () => {
    const pidFile = path.join(dir, 'pids');
    const started = Date.now();
    const result = await runShellCommand(hangingCommand(pidFile), { timeoutMs: TREE_TIMEOUT_MS });
    expect(Date.now() - started).toBeLessThan(TREE_TIMEOUT_MS + 5000);
    expect(result.timedOut).toBe(true);
    expect(result.code).toBe(TIMEOUT_EXIT_CODE);
    expect(result.stderr).toContain(`timed out after ${formatTimeout(TREE_TIMEOUT_MS)}`);
    expect(await waitDead(readPids(pidFile))).toEqual([]);
  });

  it('escalates to SIGKILL when the tree ignores SIGTERM', async () => {
    const pidFile = path.join(dir, 'pids');
    const result = await runShellCommand(hangingCommand(pidFile, { ignoreTerm: true }), {
      timeoutMs: TREE_TIMEOUT_MS,
      killGraceMs: 200,
    });
    expect(result.timedOut).toBe(true);
    expect(await waitDead(readPids(pidFile))).toEqual([]);
  });

  it('leaves a command that finishes in time alone', async () => {
    const result = await runShellCommand('echo ok', { timeoutMs: 5000 });
    expect(result).toEqual({ stdout: 'ok\n', stderr: '', code: 0 });
  });
});

describe('runStage (run-stage and line gates) with a stage timeout', () => {
  it('records the hung stage as failed with reason timeout', async () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    fs.cpSync(path.join(FIXTURE, '.har'), path.join(repo, '.har'), { recursive: true });
    for (const sub of ['runs', 'slots']) fs.rmSync(path.join(repo, '.har', sub), { recursive: true, force: true });
    const pidFile = path.join(dir, 'pids');
    const stagesPath = path.join(repo, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(stagesPath, 'utf8'));
    registry.stages.push({
      id: 'hangs',
      kind: 'custom',
      requiresAgentId: false,
      command: hangingCommand(pidFile),
      timeoutMs: TREE_TIMEOUT_MS,
    });
    fs.writeFileSync(stagesPath, JSON.stringify(registry, null, 2));

    const result = await runStage({ repoPath: repo, stageId: 'hangs', capture: true });

    expect(result.status).toBe('fail');
    expect(result.reason).toBe('timeout');
    expect(result.error).toContain(`timed out after ${formatTimeout(TREE_TIMEOUT_MS)}`);
    expect(await waitDead(readPids(pidFile))).toEqual([]);
    const runId = (result.data as { runId: string }).runId;
    const record = getRun(repo, runId);
    expect(record?.status).toBe('fail');
  });
});

describe('verify runner with a stage timeout', () => {
  it('fails the hung step with reason timeout, kills its tree and runs the rest', () => {
    fs.mkdirSync(path.join(dir, '.har'));
    const pidFile = path.join(dir, 'pids');
    fs.writeFileSync(
      path.join(dir, '.har', 'stages.json'),
      JSON.stringify({
        verificationStages: ['hangs', 'after'],
        stages: [
          { id: 'hangs', kind: 'test', command: hangingCommand(pidFile), timeoutMs: TREE_TIMEOUT_MS },
          { id: 'after', kind: 'test', command: 'echo after' },
        ],
      }),
    );
    const env: NodeJS.ProcessEnv = { ...process.env, HAR_HARNESS_DIR: path.join(dir, '.har'), WORK_DIR: dir };
    delete env.HAR_STAGE_LOG_DIR;
    const res = spawnSync('node', [RUNNER, '--agent', '1', '--full'], { encoding: 'utf8', env, timeout: 20000 });

    const out = JSON.parse(res.stdout);
    expect(res.status).toBe(1);
    expect(out.status).toBe('fail');
    expect(out.stages[0]).toMatchObject({ name: 'hangs', pass: false, reason: 'timeout' });
    expect(out.stages[0].output).toContain(`timed out after ${formatTimeout(TREE_TIMEOUT_MS)}`);
    expect(out.stages[1]).toMatchObject({ name: 'after', pass: true });
    expect(res.stderr).toContain(`timed out after ${formatTimeout(TREE_TIMEOUT_MS)}`);
    const living = readPids(pidFile).filter(alive);
    expect(living).toEqual([]);
  });

  it('takes the limit from HARNESS_STAGE_TIMEOUT_MS when the stage sets none', () => {
    fs.mkdirSync(path.join(dir, '.har'));
    fs.writeFileSync(
      path.join(dir, '.har', 'stages.json'),
      JSON.stringify({
        verificationStages: ['hangs'],
        stages: [{ id: 'hangs', kind: 'test', command: 'sleep 300' }],
      }),
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HAR_HARNESS_DIR: path.join(dir, '.har'),
      WORK_DIR: dir,
      HARNESS_STAGE_TIMEOUT_MS: '300',
    };
    delete env.HAR_STAGE_LOG_DIR;
    const res = spawnSync('node', [RUNNER, '--agent', '1', '--full'], { encoding: 'utf8', env, timeout: 20000 });
    expect(JSON.parse(res.stdout).stages[0]).toMatchObject({ pass: false, reason: 'timeout' });
  });
});
