import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { chooseHqRepositories } from '../src/core/hq-repositories';
import {
  INGEST_LOGIN_REFUSED,
  drainDueIngestQueues,
  drainIngestQueues,
  enqueueIngest,
  summarizeIngestQueues,
} from '../src/core/ingest-queue';
import { describeHqStatus, renewPortalLogin } from '../src/core/portal-connect';
import { connectPortal, getActivePortalConnection, getPortalConnection, portalConnectionKey } from '../src/core/portal-targets';
import { ingestV2FixtureRecords } from '../packages/schemas/src/ingest-v2-fixtures';

/** #862: every login is renewed, on its own portal. */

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
const CAPABILITIES = JSON.stringify({ contractVersion: '2', signals: [], recordTypes: ['WorkUnit'], proofs: true, evidence: true });
let tmp: string;
let calls: string[];
/** How a host answers a renewal; by default it gives `new-<host>`. */
let refresh: Record<string, () => Response | Promise<Response>>;

const fetchImpl = (async (input: unknown, init?: RequestInit) => {
  const url = new URL(String(input));
  const key = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? '-';
  calls.push(`${url.host}${url.pathname} ${key}`);
  if (url.pathname.endsWith('/cli/refresh')) {
    return refresh[url.host]?.() ?? new Response(JSON.stringify({ token: `new-${url.host}`, expiresAt: '2099-01-01T00:00:00Z' }));
  }
  if (url.pathname === '/.well-known/har.json') {
    return new Response(JSON.stringify({ version: 1, apiBaseUrl: `https://api-${url.host}` }));
  }
  if (!key.startsWith('new-')) return new Response('', { status: 401 });
  return new Response(url.pathname.endsWith('/v2/capabilities') ? CAPABILITIES : '{}');
}) as typeof fetch;

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-renewal-')));
  for (const [key, name] of Object.entries(PATHS)) process.env[key] = path.join(tmp, name);
  process.env.HAR_CONTROL_DISABLED = 'true';
  process.env.HAR_API_URL = 'https://override.example.com';
  calls = [];
  refresh = {};
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A login on `https://<name>.test` receiving one repository; its key expired an hour ago. */
function login(name: string, options: { api?: boolean; expiresAt?: string; queue?: boolean } = {}) {
  const { record } = connectPortal({
    portalUrl: `https://${name}.test`,
    ...(options.api === false ? {} : { apiBaseUrl: `https://api-${name}.test`, apiBaseSource: 'portal' as const }),
    workspaceId: `org-${name}`,
    token: `old-${name}`,
    refreshToken: `refresh-${name}`,
    expiresAt: options.expiresAt ?? new Date(Date.now() - 3_600_000).toISOString(),
  });
  const key = portalConnectionKey(record);
  const repo = path.join(tmp, name);
  const { destination } = chooseHqRepositories([{ reference: { path: repo }, scope: 'usage' }], process.env, { org: key, backfill: false });
  fs.rmSync(process.env.HAR_INGEST_QUEUE_DIR!, { recursive: true, force: true });
  return { key, name: destination.name, repo, token: () => getPortalConnection(key)?.token };
}
type Login = ReturnType<typeof login>;
const queue = (target: Login) =>
  enqueueIngest(target.name, 'records', { records: ingestV2FixtureRecords().slice(0, 1) }, { consent: { identity: target.key, repoPath: target.repo } });
const refreshes = () => calls.filter((call) => call.includes('/cli/refresh')).sort();

it('renews two expired logins, each with its own refresh token on its own API', async () => {
  const [a, b] = [login('a'), login('b')];
  queue(a);
  queue(b);
  expect(await drainIngestQueues({ fetchImpl })).toMatchObject({ sent: 2, retried: 0 });
  expect(refreshes()).toEqual(['api-a.test/api/har/ingest/cli/refresh refresh-a', 'api-b.test/api/har/ingest/cli/refresh refresh-b']);
  expect(calls.some((call) => call.startsWith('override'))).toBe(false);
  expect([a.token(), b.token()]).toEqual(['new-api-a.test', 'new-api-b.test']);
});

it('asks a portal for its API once when none is saved, then renews there', async () => {
  const a = login('a', { api: false });
  await renewPortalLogin(getPortalConnection(a.key)!, fetchImpl);
  expect(calls).toEqual(['a.test/.well-known/har.json -', 'api-a.test/api/har/ingest/cli/refresh refresh-a']);
  expect(a.token()).toBe('new-api-a.test');
});

it.each([401, 404])('a renewal refused with HTTP %i on one portal leaves the other sending, and names the portal', async (status) => {
  const [a, b] = [login('a'), login('b')];
  queue(a);
  queue(b);
  refresh['api-a.test'] = () => new Response('', { status });
  expect(await drainIngestQueues({ fetchImpl })).toMatchObject({ sent: 1, retried: 1 });
  const queues = Object.fromEntries(summarizeIngestQueues().map((entry) => [entry.destination, entry]));
  expect(queues[b.name].depth).toBe(0);
  expect(queues[a.name].lastError).toBe(`${INGEST_LOGIN_REFUSED}: run har kerno connect --portal https://a.test --org org-a`);
  expect(describeHqStatus().orgs.map((org) => org.uploadsRefused?.waiting)).toEqual([1, undefined]);
});

it('a portal that does not answer does not delay another', async () => {
  const [a, b] = [login('a'), login('b')];
  queue(a);
  queue(b);
  let answer: (response: Response) => void = () => undefined;
  refresh['api-a.test'] = () => new Promise<Response>((resolve) => (answer = resolve));
  const drained = drainIngestQueues({ fetchImpl });
  while (summarizeIngestQueues().some((entry) => entry.destination === b.name && entry.depth > 0)) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(b.token()).toBe('new-api-b.test');
  answer(new Response('', { status: 503 }));
  expect(await drained).toMatchObject({ sent: 1, retried: 1 });
});

it('a key refused by the capabilities check is renewed too', async () => {
  const a = login('a', { expiresAt: '2099-01-01T00:00:00Z' });
  queue(a);
  expect(await drainIngestQueues({ fetchImpl })).toMatchObject({ sent: 1 });
  expect(refreshes()).toHaveLength(1);
});

describe('with nothing to upload', () => {
  it('any command renews an expired login, and leaves the last used one as it was', async () => {
    const a = login('a');
    login('b', { expiresAt: '2099-01-01T00:00:00Z' });
    await drainDueIngestQueues({ fetchImpl });
    expect(a.token()).toBe('new-api-a.test');
    expect(getActivePortalConnection()?.workspaceId).toBe('org-b');
    calls = [];
    await drainDueIngestQueues({ fetchImpl });
    expect(calls).toEqual([]);
  });

  it('does not ask again at every command after a failure', async () => {
    login('a');
    refresh['api-a.test'] = () => new Response('', { status: 503 });
    await drainDueIngestQueues({ fetchImpl });
    await drainDueIngestQueues({ fetchImpl });
    expect(refreshes()).toHaveLength(1);
  });

  it('leaves alone a login that receives no repository, and one HAR_PORTAL_TOKEN replaces', async () => {
    connectPortal({ portalUrl: 'https://c.test', workspaceId: 'c', token: 'c', refreshToken: 'c', expiresAt: '2020-01-01T00:00:00Z' });
    login('a');
    process.env.HAR_PORTAL_TOKEN = 'ci';
    process.env.HAR_PORTAL_URL = 'https://a.test';
    await drainDueIngestQueues({ fetchImpl });
    expect(calls).toEqual([]);
  });
});

it('uses the key another command already renewed, without asking again', async () => {
  const a = login('a');
  const stale = getPortalConnection(a.key)!;
  await renewPortalLogin(stale, fetchImpl);
  expect(await renewPortalLogin(stale, fetchImpl)).toMatchObject({ result: 'renewed', record: { token: 'new-api-a.test' } });
  expect(refreshes()).toHaveLength(1);
});
