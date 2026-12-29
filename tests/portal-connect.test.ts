import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { describeHqStatus, runPortalConnect } from '../src/core/portal-connect';
import {
  getActivePortalConnection,
  listAttachedRepos,
  listPortalConnections,
} from '../src/core/portal-targets';
import { writeTelemetryLevel } from '../src/core/telemetry-config';

const ENV_KEYS = [
  'HAR_PORTAL_URL',
  'HAR_PORTAL_TOKEN',
  'HAR_CREDENTIALS_PATH',
  'HAR_PORTAL_TARGETS_PATH',
  'HAR_CONTROL_REGISTRY_PATH',
  'HAR_TELEMETRY_CONFIG_PATH',
  // An ambient HAR_TELEMETRY=false (opt-out) would override the levels these tests write.
  'HAR_TELEMETRY',
] as const;

let tmpDir: string;
// A level in the environment (HAR_TELEMETRY=false, as harness runs set it) outranks the preference file the tests write.
const savedTelemetry = process.env.HAR_TELEMETRY;
const realFetch = global.fetch;
// What the portal's whoami answers per key; a key it does not know gets a 404 (no check).
let whoami: Record<string, { status: number; body?: unknown }>;
let whoamiCalls: string[];

beforeEach(() => {
  delete process.env.HAR_TELEMETRY;
  whoami = {};
  whoamiCalls = [];
  (global as unknown as { fetch: unknown }).fetch = jest.fn(async (url: string, init?: RequestInit) => {
    // These portals do not say where their API is.
    if (String(url).endsWith('/.well-known/har.json')) return { ok: false, status: 404 };
    whoamiCalls.push(String(url));
    const key = String((init?.headers as Record<string, string>).Authorization).replace('Bearer ', '');
    const answer = whoami[key] ?? { status: 404 };
    return {
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      json: async () => answer.body ?? {},
    };
  });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-connect-'));
  process.env.HAR_CREDENTIALS_PATH = path.join(tmpDir, 'credentials.json');
  process.env.HAR_PORTAL_TARGETS_PATH = path.join(tmpDir, 'portal-targets.json');
  process.env.HAR_CONTROL_REGISTRY_PATH = path.join(tmpDir, 'repos.json');
  process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmpDir, 'telemetry.json');
  for (const key of ENV_KEYS) {
    if (key.endsWith('_PATH')) continue;
    delete process.env[key];
  }
});

afterEach(() => {
  global.fetch = realFetch;
  for (const key of ENV_KEYS) delete process.env[key];
  if (savedTelemetry === undefined) delete process.env.HAR_TELEMETRY;
  else process.env.HAR_TELEMETRY = savedTelemetry;
});

function makeRepo(name: string): string {
  const repoPath = path.join(tmpDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  return fs.realpathSync(repoPath);
}

describe('runPortalConnect', () => {
  it('logs in with an api key and attaches nothing: Kerno gets only repositories chosen afterwards', async () => {
    const repoPath = makeRepo('app');

    const result = await runPortalConnect({
      portalUrl: 'https://app.harhq.com',
      apiKey: 'har_ingest_test', allowUncheckedKey: true,
      repoPath,
    });

    expect(result.record.portalUrl).toBe('https://app.harhq.com');
    expect(result.record.token).toBe('har_ingest_test');
    expect(result.added).toBe(true);
    expect(result.others).toEqual([]);
    expect(listAttachedRepos()).toEqual([]);
  });

  it('keeps the same connection when logging in to the same org again', async () => {
    const a = await runPortalConnect({ portalUrl: 'https://app.harhq.com', apiKey: 'shared', allowUncheckedKey: true });
    const b = await runPortalConnect({ portalUrl: 'https://app.harhq.com', apiKey: 'shared', allowUncheckedKey: true });
    expect(a.record.alias).toBe(b.record.alias);
    expect(b.added).toBe(false);
    expect(listPortalConnections()).toHaveLength(1);
  });

  it('adds a key of another org next to the first: both stay logged in', async () => {
    await runPortalConnect({ portalUrl: 'https://app.harhq.com', apiKey: 'token-org-a', allowUncheckedKey: true });
    const second = await runPortalConnect({ portalUrl: 'https://app.harhq.com', apiKey: 'token-org-b', allowUncheckedKey: true });
    expect(second.added).toBe(true);
    expect(second.others.map((record) => record.token)).toEqual(['token-org-a']);
    expect(listPortalConnections().map((record) => record.token)).toEqual(['token-org-a', 'token-org-b']);
    expect(getActivePortalConnection()?.token).toBe('token-org-b');
  });
});

describe('runPortalConnect with a key the portal can check', () => {
  const org = { organizationId: 'org-1', organizationName: 'Acme', keyType: 'api_key' };

  it('asks portal-api who the key belongs to and saves that org, without a refresh token', async () => {
    whoami['sk-bf-live'] = { status: 200, body: org };

    const { record } = await runPortalConnect({
      portalUrl: 'https://portal.kerno.io',
      apiKey: 'sk-bf-live',
      repoPath: makeRepo('app'),
    });

    expect(whoamiCalls).toEqual(['https://api.kerno.io/api/har/ingest/whoami']);
    expect(record).toMatchObject({ workspaceId: 'org-1', workspaceName: 'Acme', token: 'sk-bf-live' });
    expect(record.refreshToken).toBeUndefined();
    expect(listAttachedRepos()).toEqual([]);
  });

  it('treats two keys of the same org as one connection', async () => {
    whoami['sk-bf-old'] = { status: 200, body: org };
    whoami['sk-bf-new'] = { status: 200, body: org };

    await runPortalConnect({ portalUrl: 'https://portal.kerno.io', apiKey: 'sk-bf-old' });
    const again = await runPortalConnect({ portalUrl: 'https://portal.kerno.io', apiKey: 'sk-bf-new' });

    expect(again.added).toBe(false);
    expect(listPortalConnections()).toHaveLength(1);
    expect(getActivePortalConnection()?.token).toBe('sk-bf-new');
  });

  it('keeps the connection of a key saved before the portal could say whose it is', async () => {
    const before = await runPortalConnect({ portalUrl: 'https://portal.kerno.io', apiKey: 'sk-bf-live', allowUncheckedKey: true });
    whoami['sk-bf-live'] = { status: 200, body: org };

    const after = await runPortalConnect({ portalUrl: 'https://portal.kerno.io', apiKey: 'sk-bf-live' });

    expect(before.record.workspaceId).toMatch(/^key:/);
    expect(after.record.workspaceId).toBe('org-1');
    expect(after.added).toBe(false);
    expect(listPortalConnections()).toHaveLength(1);
  });

  it('saves nothing when the key is rejected', async () => {
    whoami['sk-bf-revoked'] = { status: 401 };

    await expect(
      runPortalConnect({ portalUrl: 'https://portal.kerno.io', apiKey: 'sk-bf-revoked', repoPath: makeRepo('app') }),
    ).rejects.toThrow(/API key was rejected/);

    expect(getActivePortalConnection()).toBeNull();
  });

  it('fails instead of saving an unchecked key when portal-api is down', async () => {
    whoami['sk-bf-live'] = { status: 502 };

    await expect(runPortalConnect({ portalUrl: 'https://portal.kerno.io', apiKey: 'sk-bf-live' })).rejects.toThrow(
      /Could not check the key/,
    );

    expect(getActivePortalConnection()).toBeNull();
  });

  it('does not ask a portal host it does not know', async () => {
    const { record } = await runPortalConnect({ portalUrl: 'https://har.example.com', apiKey: 'har_ingest_test', allowUncheckedKey: true });

    expect(whoamiCalls).toEqual([]);
    expect(record.token).toBe('har_ingest_test');
  });
});

describe('describeHqStatus', () => {
  it('reports the login, no repository chosen, and the local level', async () => {
    const savedDestinations = process.env.HAR_DESTINATIONS_DIR;
    process.env.HAR_DESTINATIONS_DIR = path.join(tmpDir, 'destinations');
    writeTelemetryLevel('outline');
    expect(describeHqStatus()).toMatchObject({ connection: null, repositories: [], telemetryLevel: 'outline' });
    await runPortalConnect({ portalUrl: 'https://app.harhq.com', apiKey: 'k', allowUncheckedKey: true });
    const status = describeHqStatus();
    expect(status.connection?.token).toBe('k');
    expect(status.repositories).toEqual([]);
    expect(status.hint).toMatch(/no repository is chosen/);
    process.env.HAR_DESTINATIONS_DIR = savedDestinations;
  });
});
