import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import yargs from 'yargs';
import { HQ_ALIAS_DEPRECATION, MULTI_ORG_NOTE, hqAliasCommand, kernoCommand } from '../src/cli/commands/kerno';
import { connectPortal } from '../src/core/portal-targets';
import { HQ_TRAJECTORY_DEPRECATION, kernoTrajectoryFlag } from '../src/cli/commands/onboard';
import { HQ_PRESET_DEPRECATION, presetFromFlag } from '../src/cli/commands/telemetry-destination';
import { collectIngestHealth } from '../src/core/ingest-health';
import {
  LEGACY_HQ_INGEST_URL_DEPRECATION,
  defaultHqIngestBaseUrl,
  usesLegacyHqIngestUrl,
} from '../src/core/telemetry-destinations';
import { HAR_MCP_TOOLS, handleMcpToolCall } from '../src/mcp/server';

/** HAR HQ is now Kerno: `har kerno` is the command, every 2.x `hq` name still works. */

function cli() {
  return yargs([]).scriptName('har').command(kernoCommand).command(hqAliasCommand).strict().exitProcess(false);
}

/** What `fn` writes to stderr (HAR's warnings go through console.error). */
function stderrOf(fn: () => void): string {
  let stderr = '';
  const err = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr += parts.map(String).join(' ') + '\n';
  });
  try {
    fn();
  } finally {
    err.mockRestore();
  }
  return stderr;
}

async function run(args: string[]): Promise<{ stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const out = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  const err = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr += parts.map(String).join(' ') + '\n';
  });
  try {
    await cli().parseAsync(args);
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  return { stdout, stderr };
}

describe('har kerno', () => {
  it('answers status, and har hq answers the same with a deprecation warning on stderr only', async () => {
    const kerno = await run(['kerno', 'status', '--json']);
    const hq = await run(['hq', 'status', '--json']);

    expect(JSON.parse(kerno.stdout)).toMatchObject({ connection: null });
    expect(JSON.parse(hq.stdout)).toEqual(JSON.parse(kerno.stdout));
    expect(kerno.stderr).not.toContain(HQ_ALIAS_DEPRECATION);
    expect(hq.stderr).toContain(HQ_ALIAS_DEPRECATION);
  });

  it('lists kerno in help and hides the hq alias', async () => {
    const help = await cli().getHelp();
    expect(help).toContain('har kerno <subcommand>');
    expect(help).not.toContain('har hq');
  });

  it('takes --preset kerno, and the 2.x --preset hq with a warning, as the stored hq preset', () => {
    let preset = '';
    expect(stderrOf(() => (preset = presetFromFlag('kerno')))).not.toContain(HQ_PRESET_DEPRECATION);
    expect(preset).toBe('hq');
    expect(stderrOf(() => (preset = presetFromFlag('hq')))).toContain(HQ_PRESET_DEPRECATION);
    expect(preset).toBe('hq');
    expect(presetFromFlag('otlp')).toBe('otlp');
  });

  it('takes --kerno-trajectory, and the 2.x --hq-trajectory with a warning', () => {
    let value: boolean | undefined;
    expect(stderrOf(() => (value = kernoTrajectoryFlag({ kernoTrajectory: false })))).not.toContain(HQ_TRAJECTORY_DEPRECATION);
    expect(value).toBe(false);
    expect(stderrOf(() => (value = kernoTrajectoryFlag({ hqTrajectory: true })))).toContain(HQ_TRAJECTORY_DEPRECATION);
    expect(value).toBe(true);
    expect(kernoTrajectoryFlag({})).toBeUndefined();
  });

  it('reads HAR_KERNO_INGEST_URL first, then the 2.x HAR_HQ_INGEST_URL with a warning once', () => {
    const both = { HAR_KERNO_INGEST_URL: 'https://new.example/ingest/', HAR_HQ_INGEST_URL: 'https://old.example/ingest' };
    const legacy = { HAR_HQ_INGEST_URL: 'https://old.example/ingest' };
    expect(usesLegacyHqIngestUrl(both)).toBe(false);
    expect(usesLegacyHqIngestUrl(legacy)).toBe(true);

    let url: string | undefined;
    expect(stderrOf(() => (url = defaultHqIngestBaseUrl(both)))).not.toContain(LEGACY_HQ_INGEST_URL_DEPRECATION);
    expect(url).toBe('https://new.example/ingest');
    expect(stderrOf(() => (url = defaultHqIngestBaseUrl(legacy)))).toContain(LEGACY_HQ_INGEST_URL_DEPRECATION);
    expect(url).toBe('https://old.example/ingest');
    expect(stderrOf(() => defaultHqIngestBaseUrl(legacy))).toBe('');
  });

  it('har env doctor hints at renaming HAR_HQ_INGEST_URL while only the old name is set', async () => {
    const legacy = await collectIngestHealth({ env: { HAR_HQ_INGEST_URL: 'https://old.example/ingest' }, destinations: [] });
    expect(legacy.hints).toContain(LEGACY_HQ_INGEST_URL_DEPRECATION);
    const renamed = await collectIngestHealth({ env: { HAR_KERNO_INGEST_URL: 'https://new.example/ingest' }, destinations: [] });
    expect(renamed.hints ?? []).not.toContain(LEGACY_HQ_INGEST_URL_DEPRECATION);
  });

  it('lists har_kerno_status over MCP and still answers the unlisted 2.x har_hq_status', async () => {
    const names = HAR_MCP_TOOLS.map((tool) => tool.name);
    expect(names).toContain('har_kerno_status');
    expect(names).not.toContain('har_hq_status');

    const kerno = await handleMcpToolCall('har_kerno_status', {});
    const hq = await handleMcpToolCall('har_hq_status', {});
    expect(kerno.isError).toBeFalsy();
    expect(hq).toEqual(kerno);
  });
});

describe('har kerno with several orgs (FE-2274)', () => {
  const ENV = ['HAR_PORTAL_TARGETS_PATH', 'HAR_DESTINATIONS_DIR', 'HAR_KERNO_INGEST_URL', 'HAR_INGEST_QUEUE_DIR', 'HAR_TELEMETRY_SPOOL_DIR'] as const;
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let repo: string;

  beforeEach(() => {
    for (const key of ENV) saved[key] = process.env[key];
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-kerno-cli-')));
    process.env.HAR_PORTAL_TARGETS_PATH = path.join(tmp, 'portal-targets.json');
    process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
    process.env.HAR_KERNO_INGEST_URL = 'http://hq.test/ingest';
    process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
    process.env.HAR_TELEMETRY_SPOOL_DIR = path.join(tmp, 'spool');
    repo = path.join(tmp, 'app');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo });
    connectPortal({ portalUrl: 'https://portal.example.com', workspaceId: 'org_personal', workspaceSlug: 'antoine', token: 'tp' });
    connectPortal({ portalUrl: 'https://portal.example.com', workspaceId: 'org_kerno', workspaceSlug: 'kerno', token: 'tk' });
  });

  afterEach(() => {
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** Run a command that ends with process.exit: the exit code, and what it said. */
  async function runExiting(args: string[]): Promise<{ code: number | undefined; stderr: string }> {
    let code: number | undefined;
    let stderr = '';
    const exit = jest.spyOn(process, 'exit').mockImplementation(((value?: number) => {
      code = value;
      throw new Error(`exit ${value}`);
    }) as never);
    const err = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      stderr += parts.map(String).join(' ') + '\n';
    });
    try {
      await cli().parseAsync(args).catch(() => undefined);
      return { code, stderr };
    } finally {
      exit.mockRestore();
      err.mockRestore();
    }
  }

  it('adds a repository to the org --org names, and lists every org in status --json', async () => {
    const added = await run(['kerno', 'repos', 'add', repo, '--org', 'kerno', '--scope', 'usage', '--no-backfill', '--json']);
    expect(JSON.parse(added.stdout)).toMatchObject({ org: { alias: 'kerno' }, chosen: [{ path: repo, scope: 'usage' }] });

    const status = JSON.parse((await run(['kerno', 'status', '--json'])).stdout) as {
      orgs: Array<{ key: string; loggedIn: boolean; repositories: Array<{ path: string }> }>;
    };
    expect(status.orgs.map((org) => [org.key, org.loggedIn, org.repositories.map((entry) => entry.path)])).toEqual([
      ['https://portal.example.com#org_personal', true, []],
      ['https://portal.example.com#org_kerno', true, [repo]],
    ]);
  });

  it('moves a repository to another org', async () => {
    await run(['kerno', 'repos', 'add', repo, '--org', 'kerno', '--scope', 'outline', '--no-backfill', '--json']);
    const moved = JSON.parse((await run(['kerno', 'repos', 'move', repo, '--org', 'antoine', '--no-backfill', '--json'])).stdout);
    expect(moved).toMatchObject({
      org: { alias: 'antoine' },
      moved: [{ path: repo, scope: 'outline', from: 'https://portal.example.com#org_kerno' }],
    });
  });

  it('asks for --org when logged in to several and none is named', async () => {
    const added = await runExiting(['kerno', 'repos', 'add', repo, '--scope', 'usage', '--no-backfill']);
    expect(added.code).toBe(1);
    expect(added.stderr).toMatch(/Logged in to 2 Kerno orgs: choose one with --org \(antoine .*kerno /);

    const out = await runExiting(['kerno', 'disconnect']);
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(/choose one with --org .*, or --all/);
  });

  it('logs out of the org --org names and keeps the other', async () => {
    const out = await run(['kerno', 'disconnect', '--org', 'antoine', '--json']);
    expect(JSON.parse(out.stdout)).toMatchObject({ removed: { alias: 'antoine' } });
    const status = JSON.parse((await run(['kerno', 'status', '--json'])).stdout) as { orgs: Array<{ connection: { alias: string } }> };
    expect(status.orgs.map((org) => org.connection.alias)).toEqual(['kerno']);
  });

  it('says in its help that a session goes to the org of the repository it started in', async () => {
    const help = await yargs(['kerno', '--help']).scriptName('har').command(kernoCommand).exitProcess(false).getHelp();
    expect(MULTI_ORG_NOTE).toMatch(/session goes to the org of the repository it started in/);
    expect(help).toContain('Several orgs');
  });
});
