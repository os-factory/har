import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { alignHqDestinationAfterLogin, chooseHqRepositories, moveHqRepositories } from '../src/core/hq-repositories';
import { collectIngestHealth, withIngestHealth } from '../src/core/ingest-health';
import { refreshPortalApi, refreshPortalOrgNames, runPortalConnect } from '../src/core/portal-connect';
import { connectPortal, getPortalConnection, listPortalConnections, portalConnectionKey } from '../src/core/portal-targets';
import { defaultHqIngestBaseUrl, readDestinations, writeDestinations } from '../src/core/telemetry-destinations';

/** #857: the portal variables apply to the login being made, never to a saved one. */

const A = 'https://portal-a.example.com';
const B = 'https://portal-b.example.com';
const API_A = 'https://api-a.example.com';
const API_B = 'https://api-b.example.com';
const VARIABLES: Array<[string, string]> = [
  ['HAR_PORTAL_URL', A],
  ['HAR_API_URL', API_A],
  ['HAR_KERNO_INGEST_URL', `${API_A}/api/har/ingest`],
];
const PATHS = {
  HAR_PORTAL_TARGETS_PATH: 'portal-targets.json',
  HAR_CREDENTIALS_PATH: 'credentials.json',
  HAR_DESTINATIONS_DIR: 'destinations',
  HAR_CONTROL_REGISTRY_PATH: 'repos.json',
  HAR_OTEL_HOOKS_HOME: 'hooks',
};
const ENV_KEYS = [...Object.keys(PATHS), ...VARIABLES.map(([name]) => name), 'HAR_HQ_INGEST_URL', 'HAR_PORTAL_TOKEN', 'HAR_CONTROL_DISABLED'];
const saved: Record<string, string | undefined> = {};
const realFetch = global.fetch;
let tmp: string;
/** Every request made: its URL and the key it carried. */
let requests: Array<{ url: string; key: string | null }>;
/** Whether portals serve their document. */
let advertise: boolean;

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-portal-env-')));
  for (const [key, name] of Object.entries(PATHS)) process.env[key] = path.join(tmp, name);
  process.env.HAR_CONTROL_DISABLED = 'true';
  requests = [];
  advertise = true;
  global.fetch = jest.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, key: new Headers(init?.headers).get('authorization') });
    if (url.endsWith('/.well-known/har.json')) {
      if (!advertise) return new Response('', { status: 404 });
      return new Response(JSON.stringify({ version: 1, apiBaseUrl: url.startsWith(A) ? API_A : API_B }));
    }
    if (url.endsWith('/whoami')) {
      const key = new Headers(init?.headers).get('authorization')!.replace('Bearer key-', '');
      return new Response(JSON.stringify({ organizationId: `org-${key}`, organizationName: `Org ${key}` }));
    }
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

const repo = (name: string) => ({ path: path.join(tmp, name) });
const hq = () => readDestinations().destinations.filter((destination) => destination.preset === 'hq');
async function loginBoth(): Promise<{ a: string; b: string }> {
  const a = await runPortalConnect({ portalUrl: A, apiKey: 'key-a' });
  const b = await runPortalConnect({ portalUrl: B, apiKey: 'key-b' });
  return { a: portalConnectionKey(a.record), b: portalConnectionKey(b.record) };
}

describe.each(VARIABLES)('with %s naming portal A', (name, value) => {
  it('repos add, repos move and name lookups keep each login on its own portal', async () => {
    const { a, b } = await loginBoth();
    requests = [];
    process.env[name] = value;

    chooseHqRepositories([{ reference: repo('app'), scope: 'usage' }], process.env, { org: a, backfill: false });
    moveHqRepositories([repo('app')], b, process.env, { backfill: false });
    expect(hq().map((destination) => [destination.org, destination.baseUrl])).toEqual([
      [a, `${API_A}/api/har/ingest`],
      [b, `${API_B}/api/har/ingest`],
    ]);

    const nameless = { ...getPortalConnection(b)!, workspaceName: undefined };
    await refreshPortalOrgNames([nameless]);
    expect(requests).toEqual([{ url: `${API_B}/api/har/ingest/whoami`, key: 'Bearer key-b' }]);
  });
});

describe('connect --portal B', () => {
  it('with HAR_PORTAL_URL naming A, uploads to B (the steps of the issue)', async () => {
    advertise = false;
    process.env.HAR_PORTAL_URL = A;
    const { record } = connectPortal({ portalUrl: B, workspaceId: 'org-b', token: 'key-b' });
    const written = chooseHqRepositories([{ reference: repo('app'), scope: 'usage' }], process.env, {
      org: portalConnectionKey(record),
      backfill: false,
    });
    expect(written.destination.baseUrl).toBe(`${B}/ingest`);
  });

  it('repairs a destination already written with the address of A', async () => {
    const { a, b } = await loginBoth();
    chooseHqRepositories([{ reference: repo('b'), scope: 'usage' }], process.env, { org: b, backfill: false });
    const file = readDestinations();
    writeDestinations({
      ...file,
      destinations: file.destinations.map((entry) => (entry.org === b ? { ...entry, baseUrl: `${A}/ingest` } : entry)),
    });

    const health = await collectIngestHealth();
    expect(health.status).toBe('warn');
    expect(health.findings).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('to portal-a.example.com, which belongs to Org a'),
        remedy: expect.stringContaining(`har kerno connect --portal ${B}`),
      }),
    ]);
    const report = withIngestHealth({ checks: [], findings: [] } as unknown as Parameters<typeof withIngestHealth>[0], health);
    expect(report.findings).toHaveLength(1);

    await runPortalConnect({ portalUrl: B, apiKey: 'key-b' });
    alignHqDestinationAfterLogin({ org: b });
    expect(hq().find((destination) => destination.org === b)?.baseUrl).toBe(`${API_B}/api/har/ingest`);
    expect((await collectIngestHealth()).findings).toBeUndefined();
    expect(getPortalConnection(a)).not.toBeNull();
  });

  it('doctor still sees a login that took the API of another portal from HAR_API_URL, and connect repairs it', async () => {
    await runPortalConnect({ portalUrl: A, apiKey: 'key-a' });
    process.env.HAR_API_URL = API_A;
    const { record } = await runPortalConnect({ portalUrl: B, apiKey: 'key-b' });
    const org = portalConnectionKey(record);
    chooseHqRepositories([{ reference: repo('b'), scope: 'usage' }], process.env, { org, backfill: false });
    expect((await collectIngestHealth()).findings).toHaveLength(1);

    delete process.env.HAR_API_URL;
    await runPortalConnect({ portalUrl: B, apiKey: 'key-b' });
    alignHqDestinationAfterLogin({ org });
    expect((await collectIngestHealth()).findings).toBeUndefined();
  });

  it('two portals that share one API are not a wrong address', async () => {
    const one = connectPortal({ portalUrl: 'https://portal.kerno.io', workspaceId: 'o1', token: 't1' });
    connectPortal({ portalUrl: 'https://app.harhq.com', workspaceId: 'o2', token: 't2' });
    chooseHqRepositories([{ reference: repo('x'), scope: 'usage' }], process.env, { org: portalConnectionKey(one.record), backfill: false });
    expect((await collectIngestHealth()).findings).toBeUndefined();
  });
});

describe('the login being made', () => {
  it('takes HAR_API_URL and HAR_KERNO_INGEST_URL, and keeps them once they are unset', async () => {
    process.env.HAR_API_URL = `${API_A}/`;
    const viaApi = await runPortalConnect({ portalUrl: B, apiKey: 'key-b' });
    expect(viaApi.api).toMatchObject({ source: 'env', apiBaseUrl: API_A });
    delete process.env.HAR_API_URL;
    expect(defaultHqIngestBaseUrl(process.env, getPortalConnection(portalConnectionKey(viaApi.record))!)).toBe(`${API_A}/api/har/ingest`);

    process.env.HAR_KERNO_INGEST_URL = 'https://ingest.example.com/v/';
    const viaIngest = await runPortalConnect({ portalUrl: B, apiKey: 'key-b' });
    delete process.env.HAR_KERNO_INGEST_URL;
    expect(viaIngest.record).toMatchObject({ apiBaseUrl: API_B, ingestBaseUrl: 'https://ingest.example.com/v' });
    expect(defaultHqIngestBaseUrl(process.env, viaIngest.record)).toBe('https://ingest.example.com/v');

    // A later login without them looks again.
    const again = await refreshPortalApi(viaIngest.record);
    expect(defaultHqIngestBaseUrl(process.env, again.record)).toBe(`${API_B}/api/har/ingest`);
  });

  it('takes --api-url over everything, for that login only, and keeps it when the portal says nothing', async () => {
    advertise = false;
    process.env.HAR_API_URL = API_A;
    const { record } = await runPortalConnect({ portalUrl: B, apiKey: 'key-b', apiUrl: `${API_B}/` });
    expect(record).toMatchObject({ apiBaseUrl: API_B, apiBaseSource: 'flag' });
    delete process.env.HAR_API_URL;
    expect((await refreshPortalApi(record)).api).toMatchObject({ source: 'saved', apiBaseUrl: API_B });
    await expect(runPortalConnect({ portalUrl: B, apiKey: 'key-b', apiUrl: 'http://api.example.com' })).rejects.toThrow(
      /--api-url: .*must use https/,
    );
    expect(listPortalConnections()).toHaveLength(1);
  });
});

it('says once that a variable set only before repos add no longer changes the address', async () => {
  const { b } = await loginBoth();
  const lines: string[] = [];
  const spy = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => void lines.push(parts.join(' ')));
  try {
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fresh = require('../src/core/telemetry-destinations') as typeof import('../src/core/telemetry-destinations');
      const env = { ...process.env, HAR_API_URL: API_A };
      const login = getPortalConnection(b)!;
      expect(fresh.defaultHqIngestBaseUrl(env, login)).toBe(`${API_B}/api/har/ingest`);
      fresh.defaultHqIngestBaseUrl(env, login);
    });
  } finally {
    spy.mockRestore();
  }
  expect(lines.filter((line) => line.includes('HAR_API_URL is set, but it only applies while logging in'))).toHaveLength(1);
});
