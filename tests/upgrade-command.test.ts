import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { handleUpgrade } from '../src/cli/commands/upgrade';
import * as upgrade from '../src/core/upgrade';
import { writeSlotRegistry } from '../src/core/slot-registry';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { getHarPackageVersion } from '../src/core/package-version';

describe('har upgrade', () => {
  const tmpDirs: string[] = [];
  let install: jest.SpyInstance;
  let output: string[];

  beforeEach(() => {
    output = [];
    jest.spyOn(upgrade, 'resolveTargetVersion').mockReturnValue('9.9.9');
    install = jest.spyOn(upgrade, 'installHarGlobally').mockReturnValue(0);
    jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      output.push(parts.map(String).join(' '));
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  function repo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-upgrade-'));
    tmpDirs.push(dir);
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    scaffoldHarnessBoilerplate(dir, { force: true, profile: 'cli' });
    quiet.mockRestore();
    jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      output.push(parts.map(String).join(' '));
    });
    return dir;
  }

  const occupy = (dir: string, agentId: number, status: 'active' | 'starting') =>
    writeSlotRegistry(dir, { agentId, projectName: 'fixture', mode: 'root', workDir: dir, status, notifyControl: false });

  const run = (dir: string, flags: Partial<{ dryRun: boolean }> = {}) =>
    handleUpgrade({ repo: dir, dryRun: false, ...flags });

  it('warns about an occupied idle slot and upgrades', async () => {
    const dir = repo();
    occupy(dir, 1, 'active');

    expect(await run(dir)).toBe(0);

    const text = output.join('\n');
    expect(install).toHaveBeenCalled();
    expect(text).toContain('with 1 slot still running:');
    expect(text).toContain(`slot 1 (active) — ${dir}`);
    expect(text).toContain('`har env teardown <id>` + `har env launch <id>`');
    // ...then names the repositories to run maintain in.
    expect(text).toContain('next: har env maintain');
    expect(text).toContain(`  ${dir}`);
  });

  it('a slot still `starting` is a warning too, not a blocker', async () => {
    const dir = repo();
    occupy(dir, 2, 'starting');
    expect(await run(dir)).toBe(0);
    expect(install).toHaveBeenCalled();
    expect(output.join('\n')).toContain(`slot 2 (starting) — ${dir}`);
  });

  it('does nothing when the target is the installed version', async () => {
    const dir = repo();
    occupy(dir, 1, 'active');
    (upgrade.resolveTargetVersion as jest.Mock).mockReturnValue(getHarPackageVersion());
    expect(await run(dir)).toBe(0);
    expect(install).not.toHaveBeenCalled();
    expect(output.join('\n')).toContain('is already installed');
  });

  it('is clean without slots; --dry-run installs nothing', async () => {
    const dir = repo();
    expect(await run(dir, { dryRun: true })).toBe(0);
    expect(install).not.toHaveBeenCalled();
    const text = output.join('\n');
    expect(text).toContain('No slot running in');
    expect(text).toContain('--dry-run: nothing installed.');
  });
});
