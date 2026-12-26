import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { stopServices } from '../src/core/shared-services';
import { removeSlotRegistry, writeSlotRegistry } from '../src/core/slot-registry';
import { teardownSession } from '../src/runtime/teardown';

const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');

describe('har env stop-services (BE-4054)', () => {
  let base: string;
  let repo: string;
  let savedRegistry: string | undefined;
  const exec = jest.fn((_cmd: string, _args: string[]) => ({ stdout: '', code: 0 }));
  const docker = () => exec.mock.calls.filter(([cmd]) => cmd === 'docker').map(([, args]) => args.join(' '));

  function clone(name: string, project = 'shared'): string {
    const dir = path.join(base, name);
    fs.cpSync(path.join(FIXTURE, '.har'), path.join(dir, '.har'), { recursive: true });
    fs.rmSync(path.join(dir, '.har', 'slots'), { recursive: true, force: true });
    fs.writeFileSync(
      path.join(dir, '.har', 'harness.env'),
      `HARNESS_PROJECT_NAME=${project}\nHARNESS_INFRA_SERVICES="db mailpit"\n`,
    );
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    return fs.realpathSync(dir);
  }

  const hold = (dir: string, agentId: number) =>
    writeSlotRegistry(dir, { agentId, projectName: 'shared', mode: 'root', workDir: dir, branch: 'b', notifyControl: false });

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-stop-services-')));
    savedRegistry = process.env.HAR_CONTROL_REGISTRY_PATH;
    process.env.HAR_CONTROL_REGISTRY_PATH = path.join(base, 'repos.json');
    exec.mockClear();
    repo = clone('one');
  });

  afterEach(() => {
    process.env.HAR_CONTROL_REGISTRY_PATH = savedRegistry;
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('refuses while a slot is held, and stops the containers once it is free', () => {
    hold(repo, 1);
    expect(stopServices({ repoPath: repo, exec })).toMatchObject({ status: 'in-use', holders: [{ agentId: 1, harnessRoot: repo }] });
    expect(docker()).toEqual([]);

    removeSlotRegistry(repo, 1);
    expect(stopServices({ repoPath: repo, exec })).toEqual({ status: 'stopped', project: 'har-shared', volumesRemoved: false });
    expect(docker()).toEqual(['compose -p har-shared down']);
  });

  it('refuses while another clone with the same project name holds a slot', () => {
    const other = clone('two');
    const unrelated = clone('three', 'unrelated');
    fs.writeFileSync(path.join(base, 'repos.json'), JSON.stringify({ repos: [repo, other, unrelated] }));
    hold(unrelated, 1);
    hold(other, 2);
    expect(stopServices({ repoPath: repo, exec })).toMatchObject({ status: 'in-use', holders: [{ agentId: 2, harnessRoot: other }] });

    removeSlotRegistry(other, 2);
    expect(stopServices({ repoPath: repo, exec }).status).toBe('stopped');
  });

  it('deletes volumes only when asked, and reports a docker failure', () => {
    stopServices({ repoPath: repo, volumes: true, exec });
    expect(docker()).toEqual(['compose -p har-shared down --volumes']);
    const failing = () => ({ stdout: '', stderr: 'no daemon', code: 1 });
    expect(stopServices({ repoPath: repo, exec: failing })).toEqual({ status: 'failed', project: 'har-shared', error: 'no daemon' });
  });

  it('does nothing in a harness with no shared services', () => {
    fs.writeFileSync(path.join(repo, '.har', 'harness.env'), 'HARNESS_PROJECT_NAME=shared\n');
    expect(stopServices({ repoPath: repo, exec }).status).toBe('none');
    expect(exec).not.toHaveBeenCalled();
  });

  it('teardown never stops them; it prints the command with the last slot only', async () => {
    hold(repo, 1);
    hold(repo, 2);
    const teardown = async (agentId: number) => {
      const lines: string[] = [];
      const { code } = await teardownSession({ repoPath: repo, agentId, homeDir: base, exec, out: (l) => lines.push(l) });
      expect(code).toBe(0);
      return lines.join('\n');
    };
    expect(await teardown(1)).not.toContain('stop-services');
    expect(await teardown(2)).toContain('Shared services still run (har-shared). To stop them: har env stop-services');
    expect(docker().filter((args) => args.includes('down'))).toEqual([]);
  });
});
