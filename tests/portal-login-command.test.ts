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
import { chooseHqRepositories, resolveHqOrg } from '../src/core/hq-repositories';
import { resolveQueueReceiver } from '../src/core/ingest-queue';
import { disconnectHq, runPortalConnect } from '../src/core/portal-connect';
import { anyLoginCommand, choosePortal, loginCommand } from '../src/core/portal-login-command';
import { connectPortal, portalConnectionKey } from '../src/core/portal-targets';

/** #864: a hint to log in opens the portal it is about, and a portal is never chosen silently. */

const KERNO = 'https://portal.kerno.io';
const A = 'https://portal-a.example.com';
const B = 'https://portal-b.example.com';
const PATHS = [
  'HAR_PORTAL_TARGETS_PATH',
  'HAR_CREDENTIALS_PATH',
  'HAR_DESTINATIONS_DIR',
  'HAR_CONTROL_REGISTRY_PATH',
  'HAR_OTEL_HOOKS_HOME',
  'HAR_INGEST_QUEUE_DIR',
  'HAR_TELEMETRY_SPOOL_DIR',
];
const VARS = ['HAR_PORTAL_URL', 'HAR_PORTAL_TOKEN', 'HAR_API_URL', 'HAR_KERNO_INGEST_URL', 'HAR_CONTROL_DISABLED'];
const saved: Record<string, string | undefined> = {};
const tty = { stdin: process.stdin.isTTY, stderr: process.stderr.isTTY };
const prompt = inquirer.prompt as unknown as jest.Mock;
const run = runPortalConnect as jest.Mock;
let tmp: string;

function setTty(value: boolean | undefined, stderr = value): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: stderr, configurable: true });
}

beforeEach(() => {
  for (const key of [...PATHS, ...VARS]) saved[key] = process.env[key];
  for (const key of VARS) delete process.env[key];
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-login-command-')));
  for (const key of PATHS) process.env[key] = path.join(tmp, key);
  process.env.HAR_CONTROL_DISABLED = 'true';
  setTty(false);
  prompt.mockReset();
  run.mockReset().mockImplementation(async (input: { portalUrl: string }) => {
    const { record } = connectPortal({ portalUrl: input.portalUrl, workspaceId: 'org-new', token: 'new' });
    return { record, others: [], added: true, api: { source: 'portal', apiBaseUrl: 'https://api.example.com', store: {} } };
  });
});

afterEach(() => {
  setTty(tty.stdin, tty.stderr);
  for (const key of [...PATHS, ...VARS]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const login = (portalUrl: string, workspaceId: string) =>
  portalConnectionKey(connectPortal({ portalUrl, workspaceId, token: `t-${workspaceId}` }).record);
const choose = (org: string, name: string) =>
  chooseHqRepositories([{ reference: { path: path.join(tmp, name) }, scope: 'usage' }], process.env, { org, backfill: false }).destination.name;

async function har(...args: string[]): Promise<string> {
  let stderr = '';
  const err = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => void (stderr += `${parts.join(' ')}\n`));
  const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const exit = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}: ${stderr}`);
  }) as never);
  try {
    await yargs(['kerno', ...args]).scriptName('har').command(kernoCommand).exitProcess(false).parseAsync();
  } finally {
    err.mockRestore();
    out.mockRestore();
    exit.mockRestore();
  }
  return stderr;
}
const connectedTo = () => run.mock.calls.map(([input]) => (input as { portalUrl: string }).portalUrl);

describe('after logging out of the only login, on a custom portal', () => {
  let destination: string;
  beforeEach(() => {
    destination = choose(login(A, 'org-a'), 'app');
    disconnectHq();
  });
  const COMMAND = `har kerno connect --portal ${A} --org org-a`;

  it('every message about that org gives the command for its portal', async () => {
    expect(await har('status')).toContain(`(${COMMAND})`);
    expect(resolveQueueReceiver(destination)).toEqual({ error: `no ingest key (set HAR_PORTAL_TOKEN or run ${COMMAND})` });
    expect(() => resolveHqOrg('org-a')).toThrow(COMMAND);
    expect(anyLoginCommand()).toBe(COMMAND);
  });

  it('connect without a terminal keeps the default, and says so', async () => {
    const out = await har('connect');
    expect(connectedTo()).toEqual([KERNO]);
    expect(out).toContain(`Using ${KERNO}, the default. Also known: ${A} (choose with --portal <url>).`);
    expect(prompt).not.toHaveBeenCalled();
  });
});

describe('connect with logins on two portals', () => {
  beforeEach(() => {
    login(A, 'org-a');
    login(B, 'org-b');
  });

  it('asks which portal on a terminal', async () => {
    setTty(true);
    // The portal, then "log in to another org", then no repository.
    prompt.mockResolvedValueOnce({ portal: A }).mockResolvedValueOnce({ picked: '\u0000new-login' }).mockResolvedValue({});
    await har('connect').catch(() => undefined);
    const question = prompt.mock.calls[0][0][0] as { name: string; choices: Array<{ value: string }> };
    expect(question.name).toBe('portal');
    expect(question.choices.map((entry) => entry.value)).toEqual([B, A]);
    expect(connectedTo()).toEqual([A]);
  });

  it.each([['--yes'], ['--json']])('never asks with %s, and says which one it took and why', async (flag) => {
    setTty(true);
    const out = await har('connect', flag);
    expect(prompt).not.toHaveBeenCalled();
    expect(connectedTo()).toEqual([B]);
    expect(out).toContain(`Using ${B}, the portal of the last login used. Also known: ${A}`);
  });

  it('never asks, nor notes anything, when the portal is named', async () => {
    setTty(true);
    expect(await har('connect', '--portal', A, '--yes')).not.toContain('Also known');
    process.env.HAR_PORTAL_URL = A;
    expect(await har('connect', '--yes')).not.toContain('Also known');
    expect(connectedTo()).toEqual([A, A]);
    expect(prompt).not.toHaveBeenCalled();
  });
});

describe('loginCommand', () => {
  it('is unchanged with only the default portal', () => {
    choose(login(KERNO, 'org-1'), 'app');
    expect(loginCommand({ portalUrl: KERNO, workspaceId: 'org-1' })).toBe('har kerno connect');
    disconnectHq();
    expect(loginCommand({ portalUrl: KERNO, workspaceId: 'org-1' })).toBe('har kerno connect');
    expect(anyLoginCommand()).toBe('har kerno connect');
    expect(choosePortal().known).toEqual([KERNO]);
  });

  it('names the default portal when another could be chosen', () => {
    login(A, 'org-a');
    expect(loginCommand({ portalUrl: KERNO, workspaceId: 'org-1' })).toBe(`har kerno connect --portal ${KERNO} --org org-1`);
    process.env.HAR_PORTAL_URL = A;
    expect(loginCommand({ portalUrl: KERNO })).toBe(`har kerno connect --portal ${KERNO}`);
  });

  it('leaves out an org id the portal did not give', () => {
    expect(loginCommand({ portalUrl: A, workspaceId: 'key:0123' })).toBe(`har kerno connect --portal ${A}`);
  });
});
