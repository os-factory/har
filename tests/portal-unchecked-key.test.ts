import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import yargs from 'yargs';
import { kernoCommand } from '../src/cli/commands/kerno';
import { chooseHqRepositories, listHqRepositories } from '../src/core/hq-repositories';
import { drainIngestQueues, enqueueIngest, summarizeIngestQueues } from '../src/core/ingest-queue';
import { recheckUnverifiedLogins, runPortalConnect } from '../src/core/portal-connect';
import { connectPortal, listPortalConnections, portalConnectionKey } from '../src/core/portal-targets';
import { readDestinations } from '../src/core/telemetry-destinations';
import { ingestV2FixtureRecords } from '../packages/schemas/src/ingest-v2-fixtures';

/** #859: a key the portal could not check is not a successful login. */

const PORTAL = 'https://portal.example.com';
const API = 'https://api.example.com';
const PATHS = {
  HAR_PORTAL_TARGETS_PATH: 'portal-targets.json',
  HAR_CREDENTIALS_PATH: 'credentials.json',
  HAR_DESTINATIONS_DIR: 'destinations',
  HAR_CONTROL_REGISTRY_PATH: 'repos.json',
  HAR_OTEL_HOOKS_HOME: 'hooks',
  HAR_INGEST_QUEUE_DIR: 'queue',
  HAR_TELEMETRY_SPOOL_DIR: 'spool',
};
const ENV_KEYS = [...Object.keys(PATHS), 'HAR_PORTAL_URL', 'HAR_PORTAL_TOKEN', 'HAR_API_URL', 'HAR_KERNO_INGEST_URL', 'HAR_CONTROL_DISABLED'];
const saved: Record<string, string | undefined> = {};
const realFetch = global.fetch;
let tmp: string;
/** Whether the portal says where its API is, and what whoami answers. */
let advertise: boolean;
let whoami: () => Response;
let calls: string[];

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-unchecked-')));
  for (const [key, name] of Object.entries(PATHS)) process.env[key] = path.join(tmp, name);
  process.env.HAR_CONTROL_DISABLED = 'true';
  advertise = false;
  calls = [];
  whoami = () => new Response(JSON.stringify({ organizationId: 'org-1', organizationName: 'Acme' }));
  global.fetch = jest.fn(async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    if (url === `${PORTAL}/.well-known/har.json` && advertise) return new Response(JSON.stringify({ version: 1, apiBaseUrl: API }));
    if (url === `${API}/api/har/ingest/whoami`) return whoami();
    if (url.endsWith('/v2/capabilities')) {
      return new Response(JSON.stringify({ contractVersion: '2', signals: [], recordTypes: ['WorkUnit'], proofs: true, evidence: true }));
    }
    if (url.endsWith('/v2/records')) return new Response('{}');
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = realFetch;
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function har(...args: string[]): Promise<{ stdout: string; stderr: string; code?: number }> {
  let stdout = '';
  let stderr = '';
  let code: number | undefined;
  const spies = [
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((stdout += String(chunk)), true)),
    jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => void (stderr += `${parts.join(' ')}\n`)),
    jest.spyOn(process, 'exit').mockImplementation(((value?: number) => {
      code = value;
      throw new Error(`exit ${value}`);
    }) as never),
  ];
  try {
    await yargs(['kerno', ...args]).scriptName('har').command(kernoCommand).exitProcess(false).parseAsync().catch(() => undefined);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return { stdout, stderr, code };
}

const connect = (...args: string[]) => har('connect', '--portal', PORTAL, '--yes', '--no-backfill', ...args);
const unchecked = () => runPortalConnect({ portalUrl: PORTAL, apiKey: 'k1', allowUncheckedKey: true });
const reference = (name: string) => ({ path: path.join(tmp, name) });
const REAL = `${PORTAL}#org-1`;

function queueFor(destination: string, identity: string, name: string): void {
  enqueueIngest(destination, 'records', { records: ingestV2FixtureRecords().slice(0, 1) }, { consent: { identity, repoPath: path.join(tmp, name) } });
}

describe('connect --api-key', () => {
  it('fails and saves nothing when the check cannot run, and names the flag', async () => {
    const out = await connect('--api-key', 'typo');
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(/Could not check the key: .*does not say where its API is.*Nothing was saved.*--allow-unchecked-key/);
    expect(out.stderr).not.toContain('Logged in');
    expect(listPortalConnections()).toEqual([]);
  });

  it.each([
    ['a 404', () => new Response('', { status: 404 }), /HTTP 404/],
    ['a page', () => new Response('<html></html>'), /did not say which org/],
    ['a 502', () => new Response('', { status: 502 }), /HTTP 502/],
  ])('fails the same way on %s from the API', async (_name, answer, message) => {
    advertise = true;
    whoami = answer;
    await expect(runPortalConnect({ portalUrl: PORTAL, apiKey: 'k' })).rejects.toThrow(message);
    expect(listPortalConnections()).toEqual([]);
  });

  it('never saves a refused key, flag or not', async () => {
    advertise = true;
    whoami = () => new Response('', { status: 401 });
    expect((await connect('--api-key', 'k', '--allow-unchecked-key')).code).toBe(1);
    expect(listPortalConnections()).toEqual([]);
  });

  it('with --allow-unchecked-key warns instead of confirming, and status and --json say so', async () => {
    const out = await connect('--api-key', 'k1', '--allow-unchecked-key');
    expect(out.code).toBeUndefined();
    expect(out.stderr).toMatch(/key was not checked: .*does not say where its API is/);
    expect(out.stderr).not.toContain('✓');
    expect(JSON.parse((await connect('--api-key', 'k1', '--allow-unchecked-key', '--json')).stdout)).toMatchObject({ verified: false });
    expect((await har('status')).stderr).toContain('has not checked this key');

    advertise = true;
    expect(JSON.parse((await connect('--api-key', 'k1', '--json')).stdout)).toMatchObject({ verified: true, connection: { workspaceId: 'org-1' } });
    calls = [];
    expect((await har('status')).stderr).not.toContain('has not checked this key');
    expect(calls).toEqual([]);
  });
});

describe('a key: login whose org becomes known', () => {
  it('becomes that org on the next status, with its repositories and queued uploads', async () => {
    const { record } = await unchecked();
    const old = portalConnectionKey(record);
    const { destination } = chooseHqRepositories([{ reference: reference('app'), scope: 'usage' }], process.env, { org: old, backfill: false });
    queueFor(destination.name, old, 'app');

    advertise = true;
    const status = JSON.parse((await har('status', '--json')).stdout) as { orgs: unknown[] };
    expect(status.orgs).toEqual([
      expect.objectContaining({ key: REAL, repositories: [expect.objectContaining({ path: path.join(tmp, 'app') })] }),
    ]);
    expect(listPortalConnections()).toEqual([expect.objectContaining({ workspaceId: 'org-1', workspaceName: 'Acme', token: 'k1' })]);
    expect(await drainIngestQueues()).toMatchObject({ sent: 1, dead: 0, pending: 0 });
  });

  it('joins the login already made to that org', async () => {
    connectPortal({ portalUrl: PORTAL, workspaceId: 'org-1', workspaceName: 'Acme', token: 'browser', refreshToken: 'r' });
    const target = chooseHqRepositories([{ reference: reference('one'), scope: 'usage' }], process.env, { org: REAL, backfill: false }).destination;
    const old = portalConnectionKey((await unchecked()).record);
    const { destination } = chooseHqRepositories([{ reference: reference('two'), scope: 'usage' }], process.env, { org: old, backfill: false });
    expect(destination.name).not.toBe(target.name);
    queueFor(destination.name, old, 'two');

    advertise = true;
    await recheckUnverifiedLogins();
    expect(listPortalConnections()).toEqual([expect.objectContaining({ workspaceId: 'org-1', token: 'browser', refreshToken: 'r' })]);
    expect(readDestinations().destinations.filter((entry) => entry.preset === 'hq')).toHaveLength(1);
    expect(listHqRepositories(process.env, REAL).map((entry) => path.basename(entry.path!))).toEqual(['one', 'two']);
    expect(summarizeIngestQueues().map((queue) => [queue.destination, queue.depth])).toEqual([[target.name, 1]]);
    expect(await drainIngestQueues()).toMatchObject({ sent: 1, dead: 0 });
  });

  it('asks only its own portal, whatever HAR_API_URL says', async () => {
    await unchecked();
    calls = [];
    process.env.HAR_API_URL = 'https://api.other.example';
    advertise = true;
    await recheckUnverifiedLogins();
    expect(calls).toEqual([`${PORTAL}/.well-known/har.json`, `${API}/api/har/ingest/whoami`]);
  });

  it('stays as it is while the portal still cannot say, or refuses the key', async () => {
    const { record } = await unchecked();
    await recheckUnverifiedLogins();
    advertise = true;
    whoami = () => new Response('', { status: 401 });
    await recheckUnverifiedLogins();
    expect(listPortalConnections()).toEqual([expect.objectContaining({ workspaceId: record.workspaceId, unverified: true })]);
  });
});
