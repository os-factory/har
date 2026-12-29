import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import inquirer from 'inquirer';
import yargs from 'yargs';

jest.mock('inquirer', () => ({ __esModule: true, default: { prompt: jest.fn() } }));
jest.mock('../src/core/portal-connect', () => {
  const actual = jest.requireActual('../src/core/portal-connect');
  return { ...actual, runPortalConnect: jest.fn() };
});

import { kernoCommand } from '../src/cli/commands/kerno';
import { chooseHqRepositories, listHqRepositories } from '../src/core/hq-repositories';
import { runPortalConnect } from '../src/core/portal-connect';
import { connectPortal, disconnectPortal, getActivePortalConnection } from '../src/core/portal-targets';

/** Interactive `har kerno connect` while logged in already (FE-2274). */

const PORTAL = 'https://portal.example.com';
const ENV = ['HAR_PORTAL_TARGETS_PATH', 'HAR_DESTINATIONS_DIR', 'HAR_KERNO_INGEST_URL', 'HAR_INGEST_QUEUE_DIR', 'HAR_TELEMETRY_SPOOL_DIR', 'HAR_CONTROL_REGISTRY_PATH'] as const;
const saved: Record<string, string | undefined> = {};
const prompt = inquirer.prompt as unknown as jest.Mock;
const tty = { stdin: process.stdin.isTTY, stderr: process.stderr.isTTY };
let tmp: string;
let repo: string;
let cwd: string;
const networkFetch = global.fetch;

beforeEach(() => {
  for (const key of ENV) saved[key] = process.env[key];
  // Picking a saved login asks its portal where the API is: no network here.
  (global as unknown as { fetch: unknown }).fetch = jest.fn().mockRejectedValue(new Error('offline'));
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-kerno-connect-')));
  process.env.HAR_PORTAL_TARGETS_PATH = path.join(tmp, 'portal-targets.json');
  process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
  process.env.HAR_KERNO_INGEST_URL = 'http://hq.test/ingest';
  process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
  process.env.HAR_TELEMETRY_SPOOL_DIR = path.join(tmp, 'spool');
  process.env.HAR_CONTROL_REGISTRY_PATH = path.join(tmp, 'repos.json');
  repo = path.join(tmp, 'app');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo });
  cwd = process.cwd();
  process.chdir(repo);
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
  prompt.mockReset();
  (runPortalConnect as jest.Mock).mockReset();
  connectPortal({ portalUrl: PORTAL, workspaceId: 'org_personal', workspaceSlug: 'antoine', token: 'tp', email: 'me@example.test' });
  connectPortal({
    portalUrl: PORTAL,
    workspaceId: 'org_kerno',
    workspaceSlug: 'kerno',
    token: 'tk',
    expiresAt: new Date(Date.now() + 3 * 86_400_000 + 60_000).toISOString(),
  });
});

afterEach(() => {
  global.fetch = networkFetch;
  process.chdir(cwd);
  Object.defineProperty(process.stdin, 'isTTY', { value: tty.stdin, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: tty.stderr, configurable: true });
  disconnectPortal();
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function connect(...args: string[]): Promise<{ stderr: string; code: number | undefined }> {
  let stderr = '';
  let code: number | undefined;
  const err = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr += parts.map(String).join(' ') + '\n';
  });
  const exit = jest.spyOn(process, 'exit').mockImplementation(((value?: number) => {
    code = value;
    throw new Error(`exit ${value}`);
  }) as never);
  try {
    await yargs(['kerno', 'connect', '--portal', PORTAL, '--no-backfill', ...args])
      .scriptName('har')
      .command(kernoCommand)
      .exitProcess(false)
      .parseAsync()
      .catch(() => undefined);
  } finally {
    err.mockRestore();
    exit.mockRestore();
  }
  return { stderr, code };
}

type Choice = { name: string; value: string; disabled?: string };
const choicesOf = (call: number): Choice[] => (prompt.mock.calls[call][0] as Array<{ choices: Choice[] }>)[0].choices;

describe('har kerno connect, logged in already', () => {
  it('lists the orgs logged in here, with their email and key expiry, and a browser login last', async () => {
    prompt.mockResolvedValueOnce({ picked: `${PORTAL}#org_kerno` });

    const out = await connect('--scope', 'usage');

    const choices = choicesOf(0);
    expect(choices.map((choice) => choice.name)).toEqual([
      'antoine  — me@example.test',
      'kerno  — key expires in 3 days',
      'Log in to another org, or again to renew a login (browser)',
    ]);
    // An existing org: no browser, and the repository goes to it.
    expect(runPortalConnect).not.toHaveBeenCalled();
    expect(out.stderr).toMatch(/Using kerno .*\(already logged in\)/);
    expect(getActivePortalConnection()?.workspaceId).toBe('org_kerno');
    expect(listHqRepositories(process.env, `${PORTAL}#org_kerno`)).toEqual([expect.objectContaining({ path: repo, scope: 'usage' })]);
  });

  it('logs in in the browser when another org is chosen', async () => {
    prompt.mockResolvedValueOnce({ picked: '\u0000new-login' });
    (runPortalConnect as jest.Mock).mockImplementation(async () => ({
      ...connectPortal({ portalUrl: PORTAL, workspaceId: 'org_new', workspaceSlug: 'new', token: 'tn' }),
      others: [],
      api: { source: 'none', detail: 'HTTP 404' },
    }));

    await connect('--scope', 'usage');

    expect(runPortalConnect).toHaveBeenCalledTimes(1);
    expect(getActivePortalConnection()?.workspaceId).toBe('org_new');
  });

  it('offers an expired login only as a browser login again', async () => {
    connectPortal({ portalUrl: PORTAL, workspaceId: 'org_kerno', workspaceSlug: 'kerno', token: 'tk', expiresAt: '2020-01-01T00:00:00.000Z' });
    prompt.mockResolvedValueOnce({ picked: `${PORTAL}#org_personal` });

    await connect('--scope', 'usage');

    expect(choicesOf(0)[1]).toMatchObject({ disabled: 'log in again below', name: expect.stringMatching(/expired: log in again/) });
  });

  it('asks nothing with --org, --api-key, --yes or --json: those log in as before', async () => {
    (runPortalConnect as jest.Mock).mockImplementation(async () => ({
      ...connectPortal({ portalUrl: PORTAL, workspaceId: 'org_kerno', workspaceSlug: 'kerno', token: 'tk2' }),
      others: [],
      api: { source: 'none', detail: 'HTTP 404' },
    }));
    await connect('--org', 'org_kerno', '--scope', 'usage');
    await connect('--yes');
    expect(prompt).not.toHaveBeenCalled();
    expect(runPortalConnect).toHaveBeenCalledTimes(2);
  });

  it('when every repository found goes to another org, says so and how to move it, instead of an empty picker', async () => {
    chooseHqRepositories([{ reference: { path: repo, url: 'https://github.com/acme/app.git' }, scope: 'usage' }], process.env, {
      org: `${PORTAL}#org_personal`,
      backfill: false,
    });
    prompt.mockResolvedValueOnce({ picked: `${PORTAL}#org_kerno` });

    const out = await connect();

    expect(out.code).toBeUndefined();
    // The org question only: no repository picker with nothing to pick.
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(out.stderr).toContain('Every repository found here already goes to another org');
    expect(out.stderr).toContain(`har kerno repos move ${repo} --org kerno`);
    expect(out.stderr).not.toContain('Connect failed');
  });

  it("shows each org's name from the portal, not its slug, and saves it", async () => {
    const DEV = 'https://portal.dev.kerno.io';
    disconnectPortal();
    connectPortal({ portalUrl: DEV, workspaceId: 'b9d5', workspaceSlug: 'my-org-whygpc', workspaceName: 'my-org-whygpc', token: 'ta' });
    connectPortal({ portalUrl: DEV, workspaceId: '7661', workspaceSlug: 'kerno-eldjxo', workspaceName: 'kerno-eldjxo', token: 'tb' });
    const names: Record<string, { organizationId: string; organizationName: string }> = {
      ta: { organizationId: 'b9d5', organizationName: 'Antoine org' },
      // A key that now answers for another org names nothing here.
      tb: { organizationId: 'other', organizationName: 'Someone else' },
    };
    const realFetch = global.fetch;
    const calls: string[] = [];
    (global as unknown as { fetch: unknown }).fetch = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push(String(url));
      const key = String((init?.headers as Record<string, string>).Authorization).replace('Bearer ', '');
      return { ok: true, status: 200, json: async () => names[key] };
    });
    prompt.mockResolvedValueOnce({ picked: `${DEV}#b9d5` });
    try {
      await yargs(['kerno', 'connect', '--portal', DEV, '--no-backfill', '--scope', 'usage'])
        .scriptName('har')
        .command(kernoCommand)
        .exitProcess(false)
        .parseAsync()
        .catch(() => undefined);
    } finally {
      global.fetch = realFetch;
    }

    expect(calls.filter((url) => url.endsWith('/whoami'))).toEqual(['https://api.dev.kerno.io/api/har/ingest/whoami', 'https://api.dev.kerno.io/api/har/ingest/whoami']);
    expect(choicesOf(0).slice(0, 2).map((choice) => choice.name)).toEqual(['Antoine org (my-org-whygpc)', 'kerno-eldjxo']);
    expect(getActivePortalConnection()).toMatchObject({ workspaceId: 'b9d5', workspaceName: 'Antoine org', alias: 'my-org-whygpc' });
  });
});
