import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { runShellCommand, runScriptCapture, signalExitCode } from '../src/utils/shell';
import { realSystemOps } from '../src/runtime/exec';
import { runStage } from '../src/core/run-service';
import { getRun } from '../src/core/runs';

/**
 * A stage killed by a signal (OOM killer, an external kill, a crash) failed to
 * count: 'close' reported code null and the shell helper read it as 0 (pass).
 * It must fail with 128 + the signal number, as a shell reports it.
 */

const RUNNER = path.join(__dirname, '..', 'src', 'templates', 'runtime', 'verify-runner.mjs');
const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');
const SELF_KILL = 'echo before; kill -9 $$';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-stage-signal-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a process killed by a signal fails', () => {
  it('maps signals to shell exit codes', () => {
    expect(signalExitCode('SIGKILL')).toBe(137);
    expect(signalExitCode('SIGTERM')).toBe(143);
  });

  it('runShellCommand: exit 137 and the signal named in stderr', async () => {
    const result = await runShellCommand(SELF_KILL);
    expect(result.code).toBe(137);
    expect(result.stdout).toBe('before\n');
    expect(result.stderr).toContain('killed by SIGKILL');
  });

  it('runShellCommand with a time limit: still 137, not a timeout', async () => {
    const result = await runShellCommand(SELF_KILL, { timeoutMs: 10000 });
    expect(result.code).toBe(137);
    expect(result.timedOut).toBeUndefined();
  });

  it('runScriptCapture: exit 137', async () => {
    const script = path.join(dir, 'self-kill.sh');
    fs.writeFileSync(script, `${SELF_KILL}\n`);
    expect((await runScriptCapture(script)).code).toBe(137);
  });

  it('runtime exec seam: exit 137 and the signal named', async () => {
    const result = await realSystemOps.runShell(SELF_KILL);
    expect(result.code).toBe(137);
    expect(result.stderr).toContain('killed by SIGKILL');
  });

  it('runStage records the stage as failed, not passed', async () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    fs.cpSync(path.join(FIXTURE, '.har'), path.join(repo, '.har'), { recursive: true });
    for (const sub of ['runs', 'slots']) fs.rmSync(path.join(repo, '.har', sub), { recursive: true, force: true });
    const stagesPath = path.join(repo, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(stagesPath, 'utf8'));
    registry.stages.push({ id: 'crashes', kind: 'custom', requiresAgentId: false, command: SELF_KILL });
    fs.writeFileSync(stagesPath, JSON.stringify(registry, null, 2));

    const result = await runStage({ repoPath: repo, stageId: 'crashes', capture: true });

    expect(result.status).toBe('fail');
    expect(result.code).toBe(137);
    expect(result.reason).toBeUndefined();
    const record = getRun(repo, (result.data as { runId: string }).runId);
    expect(record?.status).toBe('fail');
  });

  it('verify runner fails the step and names the signal', () => {
    fs.mkdirSync(path.join(dir, '.har'));
    fs.writeFileSync(
      path.join(dir, '.har', 'stages.json'),
      JSON.stringify({
        verificationStages: ['crashes'],
        stages: [{ id: 'crashes', kind: 'test', command: SELF_KILL }],
      }),
    );
    const env: NodeJS.ProcessEnv = { ...process.env, HAR_HARNESS_DIR: path.join(dir, '.har'), WORK_DIR: dir };
    delete env.HAR_STAGE_LOG_DIR;
    const res = spawnSync('node', [RUNNER, '--agent', '1', '--full'], { encoding: 'utf8', env, timeout: 20000 });
    const out = JSON.parse(res.stdout);
    expect(res.status).toBe(1);
    expect(out.status).toBe('fail');
    expect(out.stages[0]).toMatchObject({ name: 'crashes', pass: false });
    expect(out.stages[0].output).toContain('killed by SIGKILL (exit 137)');
  });
});
