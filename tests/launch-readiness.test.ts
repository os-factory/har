import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { defaultExec, ExecFn } from '../src/runtime/exec';
import { launchSession } from '../src/runtime/launch';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';

/**
 * A PM2-profile launch must not report "ready" when the app is not running:
 * a health-check timeout or a crash-looping process fails the launch.
 * pm2 is faked through the exec seam; git and the filesystem are real.
 */

const PROJECT = 'readyfix';
const PROC = `har-${PROJECT}-agent-1-api`;

interface Pm2Fake {
  exec: ExecFn;
  calls: string[];
}

/** Each `pm2 jlist` call returns the next snapshot (the last one repeats). */
function fakePm2(snapshots: Array<Array<{ status: string; restarts: number }>>): Pm2Fake {
  const calls: string[] = [];
  const exec: ExecFn = (command, args, options) => {
    const line = [command, ...args].join(' ');
    if (!/pm2/.test(line)) return defaultExec(command, args, options);
    calls.push(line);
    if (args.includes('jlist')) {
      const snap = snapshots.length > 1 ? snapshots.shift() : snapshots[0];
      return {
        stdout: JSON.stringify(
          (snap ?? []).map((p) => ({ name: PROC, pm2_env: { status: p.status, restart_time: p.restarts } })),
        ),
        code: 0,
      };
    }
    return { stdout: '', code: 0 };
  };
  return { exec, calls };
}

describe('launchSession readiness (pm2 profile)', () => {
  let base: string;
  let repo: string;
  const savedPm2Home = process.env.PM2_HOME;

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-launch-ready-')));
    process.env.PM2_HOME = path.join(base, '.pm2');
    repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: repo,
        stdio: 'ignore',
      });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'default' });
    const envPath = path.join(repo, '.har', 'harness.env');
    fs.writeFileSync(
      envPath,
      fs
        .readFileSync(envPath, 'utf8')
        .replace(/^export HARNESS_PROJECT_NAME=.*$/m, `export HARNESS_PROJECT_NAME=${PROJECT}`)
        .replace(/^export HARNESS_INFRA_SERVICES=.*$/m, 'export HARNESS_INFRA_SERVICES=""')
        .replace(/^export HARNESS_TEMPLATE_DB=.*$/m, '')
        .replace(/^export HARNESS_ECOSYSTEM=.*$/m, 'export HARNESS_ECOSYSTEM="none"')
        .replace(/^export HARNESS_FE_BASE_PORT=.*$/m, 'export HARNESS_FE_BASE_PORT=47500')
        .replace(/^export HARNESS_API_BASE_PORT=.*$/m, 'export HARNESS_API_BASE_PORT=47600')
        .replace(/^export HARNESS_HEALTH_CHECK_PATH=.*$/m, 'export HARNESS_HEALTH_CHECK_PATH=/health'),
    );
    for (const hook of ['pre-launch.sh', 'post-launch.sh']) {
      fs.rmSync(path.join(repo, '.har', 'hooks', hook), { force: true });
    }
    git('add', '-A');
    git('commit', '-qm', 'harness');
  });

  afterEach(() => {
    if (savedPm2Home === undefined) delete process.env.PM2_HOME;
    else process.env.PM2_HOME = savedPm2Home;
    fs.rmSync(base, { recursive: true, force: true });
  });

  async function launch(pm2: Pm2Fake, httpStatus: () => Promise<number>) {
    const lines: string[] = [];
    const result = await launchSession({
      repoPath: repo,
      agentId: 1,
      worktree: false,
      exec: pm2.exec,
      httpStatus,
      sleep: async () => undefined,
      portInUse: () => false,
      log: (m) => lines.push(m),
      error: (m) => lines.push(m),
    });
    const registry = JSON.parse(
      fs.readFileSync(path.join(repo, '.har', 'slots', 'agent-1.json'), 'utf8'),
    ) as { status?: string; lastError?: string };
    return { result, output: lines.join('\n'), registry };
  }

  it('reports ready when the health check passes and processes stay online', async () => {
    const pm2 = fakePm2([[{ status: 'online', restarts: 0 }]]);
    const { result, output, registry } = await launch(pm2, async () => 200);
    expect(result.code).toBe(0);
    expect(output).toContain('Agent 1 is ready!');
    expect(registry.status).toBe('active');
  });

  it('fails the launch when the health check never passes', async () => {
    const pm2 = fakePm2([[{ status: 'online', restarts: 0 }]]);
    const { result, output, registry } = await launch(pm2, async () => 503);
    expect(result.code).toBe(1);
    expect(output).not.toContain('Agent 1 is ready');
    expect(output).toMatch(/ERROR: app is not ready: health check http:\/\/localhost:\d+\/health did not return 200 within 60s/);
    expect(registry.status).toBe('failed');
  });

  it('fails the launch when the app is crash-looping even though health answered once', async () => {
    const pm2 = fakePm2([
      [{ status: 'online', restarts: 12 }],
      [{ status: 'online', restarts: 15 }],
    ]);
    const { result, output, registry } = await launch(pm2, async () => 200);
    expect(result.code).toBe(1);
    expect(output).not.toContain('Agent 1 is ready');
    expect(output).toContain(`${PROC} restarted 3 time(s)`);
    expect(registry.status).toBe('failed');
    expect(registry.lastError).toContain('crash loop');
  });

  it('fails the launch when the app process has stopped', async () => {
    const pm2 = fakePm2([[{ status: 'errored', restarts: 15 }]]);
    const { result, output } = await launch(pm2, async () => 503);
    expect(result.code).toBe(1);
    expect(output).toContain(`${PROC} is errored (15 restarts)`);
    expect(output).toContain('did not return 200 within 60s');
  });
});
