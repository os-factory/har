import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getPortalTarget } from '../src/core/control-config';
import { syncRepoWithControl } from '../src/core/control-sync';

// Keep buildPortalSyncBody deterministic and filesystem-free: the data
// collectors are exercised by their own suites — here we only care that the
// portal push targets the right URL, sends the bearer token, and shapes the
// omnibus body from whatever the collectors return.
jest.mock('../src/core/portal-credentials', () => ({
  readPortalCredentials: jest.fn(() => null),
  writePortalCredentials: jest.fn(),
}));
jest.mock('../src/core/portal-targets', () => ({
  ...jest.requireActual('../src/core/portal-targets'),
  updatePortalTargetTokens: jest.fn(),
}));
jest.mock('../src/core/control-repo-path', () => ({
  canonicalizeControlRepoPath: (p: string) => p,
  listLinkedWorktrees: () => [],
}));
jest.mock('../src/core/runs', () => ({ listRuns: jest.fn(() => []) }));
jest.mock('../src/core/slot-status', () => ({
  collectEnvironmentStatus: jest.fn(() => ({
    slots: [],
    generatedAt: '2026-01-01T00:00:00.000Z',
  })),
}));
jest.mock('../src/core/validations', () => ({ listValidations: jest.fn(() => []) }));
jest.mock('../src/core/work-units', () => ({
  listWorkUnits: jest.fn(() => []),
  listWorkAttempts: jest.fn(() => []),
  listValidationBindings: jest.fn(() => []),
}));
jest.mock('../src/core/usage-harvest', () => {
  const actual = jest.requireActual('../src/core/usage-harvest') as typeof import('../src/core/usage-harvest');
  return {
    ...actual,
    harvestUsageForSlot: jest.fn(() => []),
    harvestEventsForSlot: jest.fn(() => []),
  };
});
jest.mock('../src/core/control-persisted-usage', () => ({
  fetchPersistedPortalTelemetry: jest.fn(async () => ({
    usage: [],
    events: [],
    maxSyncedAt: null,
    failures: [],
    truncated: [],
  })),
}));
jest.mock('../src/core/portal-watermark', () => ({
  ...jest.requireActual('../src/core/portal-watermark'),
  readPortalWatermark: jest.fn(() => null),
  writePortalWatermark: jest.fn(),
  readRunsWatermarkEntry: jest.fn(() => null),
  writeRunsWatermark: jest.fn(),
}));
jest.mock('../src/core/telemetry-config', () => ({
  isTelemetryEnabled: () => true,
  isPortalTrajectoryEnabled: jest.fn(() => false),
  getTelemetrySignals: jest.fn(() => ({ metrics: true, logs: true, prompts: true, traces: true })),
  getTelemetryLevel: jest.fn(() => 'full'),
  readTelemetryPreference: jest.fn(() => ({
    enabled: true,
    signals: { metrics: true, logs: true, prompts: true, traces: true },
    portalTrajectory: false,
  })),
}));
jest.mock('../src/core/control-persisted-trajectory', () => ({
  fetchPersistedTrajectory: jest.fn(async () => ({
    records: [],
    spans: [],
    recordsMaxSyncedAt: null,
    spansMaxSyncedAt: null,
    failures: [],
    truncated: [],
  })),
}));
jest.mock('../src/harness/manifest', () => ({
  ...jest.requireActual('../src/harness/manifest'),
  DEFAULT_HAR_DIR: '.har',
  getHarnessDir: (p: string) => `${p}/.har`,
  readManifest: () => null,
  resolveHarnessRoot: (p: string) => p,
}));
jest.mock('../src/harness/stages', () => ({ readStageRegistry: () => null }));

import { collectEnvironmentStatus } from '../src/core/slot-status';
import { listRuns } from '../src/core/runs';
import { listValidations } from '../src/core/validations';
import {
  readPortalCredentials,
  writePortalCredentials,
} from '../src/core/portal-credentials';
import { attachRepoToPortal, connectPortal, updatePortalTargetTokens } from '../src/core/portal-targets';
import {
  listWorkUnits,
  listWorkAttempts,
  listValidationBindings,
} from '../src/core/work-units';
import { harvestUsageForSlot, harvestEventsForSlot } from '../src/core/usage-harvest';
import { fetchPersistedPortalTelemetry } from '../src/core/control-persisted-usage';
import { readPortalWatermark, writePortalWatermark } from '../src/core/portal-watermark';
import { getTelemetrySignals } from '../src/core/telemetry-config';

const collectEnvironmentStatusMock = collectEnvironmentStatus as jest.Mock;
const listRunsMock = listRuns as jest.Mock;
const listValidationsMock = listValidations as jest.Mock;
const readPortalCredentialsMock = readPortalCredentials as jest.Mock;
const writePortalCredentialsMock = writePortalCredentials as jest.Mock;
const updatePortalTargetTokensMock = updatePortalTargetTokens as jest.Mock;
const listWorkUnitsMock = listWorkUnits as jest.Mock;
const listWorkAttemptsMock = listWorkAttempts as jest.Mock;
const listValidationBindingsMock = listValidationBindings as jest.Mock;
const harvestUsageForSlotMock = harvestUsageForSlot as jest.Mock;
const harvestEventsForSlotMock = harvestEventsForSlot as jest.Mock;
const fetchPersistedPortalTelemetryMock = fetchPersistedPortalTelemetry as jest.Mock;
const readPortalWatermarkMock = readPortalWatermark as jest.Mock;
const writePortalWatermarkMock = writePortalWatermark as jest.Mock;
const getTelemetrySignalsMock = getTelemetrySignals as jest.Mock;

function resetPayloadMocks(): void {
  collectEnvironmentStatusMock.mockReturnValue({
    slots: [],
    generatedAt: '2026-01-01T00:00:00.000Z',
  });
  readPortalCredentialsMock.mockReturnValue(null);
  listRunsMock.mockReturnValue([]);
  listValidationsMock.mockReturnValue([]);
  listWorkUnitsMock.mockReturnValue([]);
  listWorkAttemptsMock.mockReturnValue([]);
  listValidationBindingsMock.mockReturnValue([]);
  harvestUsageForSlotMock.mockReturnValue([]);
  harvestEventsForSlotMock.mockReturnValue([]);
  fetchPersistedPortalTelemetryMock.mockResolvedValue({ usage: [], events: [], maxSyncedAt: null, failures: [], truncated: [] });
  readPortalWatermarkMock.mockReset();
  readPortalWatermarkMock.mockReturnValue(null);
  writePortalWatermarkMock.mockReset();
  getTelemetrySignalsMock.mockReturnValue({
    metrics: true,
    logs: true,
    prompts: true,
    traces: true,
  });
}

const PORTAL_ENV = [
  'HAR_PORTAL_URL',
  'HAR_PORTAL_TOKEN',
  'HAR_CLOUD_API_URL',
  'HAR_CLOUD_API_KEY',
] as const;

function clearPortalEnv(): void {
  for (const key of PORTAL_ENV) delete process.env[key];
}

type FetchResult = { status: number; body?: string };

function portalSlot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentId: 1,
    active: true,
    harnessUsage: 'cli',
    ...overrides,
  };
}

function portalCalls(fetchMock: jest.Mock): [string, RequestInit][] {
  return fetchMock.mock.calls.filter(([url]) =>
    String(url).includes('portal.example.com'),
  ) as [string, RequestInit][];
}

function portalSyncCall(fetchMock: jest.Mock): [string, RequestInit] {
  const call = portalCalls(fetchMock).find(([url]) => url.endsWith('/api/sync'));
  if (!call) throw new Error('expected a portal /api/sync call');
  return call;
}

function portalOtelCall(fetchMock: jest.Mock): [string, RequestInit] {
  const call = portalCalls(fetchMock).find(([url]) => url.endsWith('/api/otel'));
  if (!call) throw new Error('expected a portal /api/otel call');
  return call;
}

function mockFetch(result: FetchResult): jest.Mock {
  const fn = jest.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (String(url).includes('portal.example.com')) {
      return {
        ok: result.status >= 200 && result.status < 300,
        status: result.status,
        text: async () => result.body ?? '',
        json: async () => ({}),
      };
    }
    // Local Mission Control — keep sync tests deterministic.
    if (String(url).endsWith('/api/repos') && method === 'POST') {
      return {
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({ id: 'local-repo-1' }),
      };
    }
    if (String(url).endsWith('/api/repos') && method === 'GET') {
      return {
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => [],
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '',
      json: async () => ({}),
    };
  });
  (global as unknown as { fetch: unknown }).fetch = fn;
  return fn;
}

describe('getPortalTarget', () => {
  let targetsFile: string;
  beforeEach(() => {
    clearPortalEnv();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-portal-target-'));
    targetsFile = path.join(dir, 'portal-targets.json');
    process.env.HAR_PORTAL_TARGETS_PATH = targetsFile;
    process.env.HAR_CREDENTIALS_PATH = path.join(dir, 'credentials.json');
    fs.writeFileSync(targetsFile, '{"version":1,"targets":[]}\n');
  });
  afterAll(clearPortalEnv);

  it('prefers HAR_PORTAL_* over the legacy HAR_CLOUD_* alias', () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_new';
    process.env.HAR_CLOUD_API_URL = 'https://cloud.example.com';
    process.env.HAR_CLOUD_API_KEY = 'har_ingest_old';
    expect(getPortalTarget()).toMatchObject({
      url: 'https://portal.example.com',
      token: 'har_ingest_new',
    });
  });

  it('falls back to HAR_CLOUD_* when HAR_PORTAL_* is unset', () => {
    process.env.HAR_CLOUD_API_URL = 'https://cloud.example.com';
    process.env.HAR_CLOUD_API_KEY = 'har_ingest_old';
    expect(getPortalTarget()).toMatchObject({
      url: 'https://cloud.example.com',
      token: 'har_ingest_old',
    });
  });

  it('strips trailing slashes so `${url}/api/sync` is well-formed', () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com/';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_x';
    expect(getPortalTarget()?.url).toBe('https://portal.example.com');
  });

  it('returns null when only one of URL/token is set (opt-in)', () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    expect(getPortalTarget()).toBeNull();
    delete process.env.HAR_PORTAL_URL;
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_x';
    expect(getPortalTarget()).toBeNull();
  });
});

describe('syncRepoWithControl — portal push', () => {
  const realFetch = global.fetch;
  beforeEach(clearPortalEnv);
  afterEach(() => {
    (global as unknown as { fetch: unknown }).fetch = realFetch;
  });
  afterAll(clearPortalEnv);

  it('still syncs HQ when Mission Control fails, then reports the Mission Control error', async () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_secret';
    const fetchMock = jest.fn(async (url: string): Promise<Partial<Response>> => {
      const toHq = String(url).includes('portal.example.com');
      // Mission Control rejects every request (e.g. a schema error on one endpoint).
      return {
        ok: toHq,
        status: toHq ? 200 : 400,
        statusText: toHq ? 'OK' : 'Bad Request',
        text: async (): Promise<string> => (toHq ? '' : 'bad input'),
        json: async (): Promise<unknown> => ({}),
      };
    });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;

    await expect(syncRepoWithControl({ repoPath: '/repo/x' })).rejects.toThrow(
      'Mission Control: Control API 400: bad input (HQ sync completed)',
    );
    expect(portalSyncCall(fetchMock)[0]).toBe('https://portal.example.com/api/sync');
  });

  it('retries an HQ 503 instead of failing the repo', async () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_secret';
    let hqCalls = 0;
    const fetchMock = jest.fn(async (url: string, init?: RequestInit): Promise<Partial<Response>> => {
      const toHq = String(url).includes('portal.example.com');
      if (toHq) hqCalls += 1;
      const unavailable = toHq && hqCalls === 1;
      const register = String(url).endsWith('/api/repos') && init?.method === 'POST';
      return {
        ok: !unavailable,
        status: unavailable ? 503 : 200,
        headers: new Headers(unavailable ? { 'retry-after': '0' } : {}),
        text: async (): Promise<string> => '',
        json: async (): Promise<unknown> => {
          if (register) return { id: 'local-repo-1' };
          // Mission Control lists repos as an array; this one does not know /repo/x.
          if (String(url).endsWith('/api/repos')) return [];
          return {};
        },
      };
    });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;

    await expect(syncRepoWithControl({ repoPath: '/repo/x' })).resolves.toEqual({ warnings: [] });
    expect(portalCalls(fetchMock).filter(([u]) => u.endsWith('/api/sync'))).toHaveLength(2);
  });

  it('POSTs the omnibus body to /api/sync with a bearer token', async () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_secret';
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const portal = portalCalls(fetchMock);
    expect(portal).toHaveLength(1);
    const [url, init] = portal[0];
    expect(url).toBe('https://portal.example.com/api/sync');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer har_ingest_secret',
    );
    const body = JSON.parse(init.body as string);
    expect(body.path).toBe('/repo/x');
    expect(Array.isArray(body.runs)).toBe(true);
    expect(Array.isArray(body.slots)).toBe(true);
    expect(body.generatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('identifies the sending CLI with cliVersion', async () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_secret';
    process.env.HAR_PACKAGE_VERSION = '9.9.9';
    try {
      const fetchMock = mockFetch({ status: 200 });
      await syncRepoWithControl({ repoPath: '/repo/x' });
      const [, init] = portalSyncCall(fetchMock);
      expect(JSON.parse(init.body as string).cliVersion).toBe('9.9.9');
    } finally {
      delete process.env.HAR_PACKAGE_VERSION;
    }
  });

  it('resolves cliVersion from the package when no override is set', async () => {
    delete process.env.HAR_PACKAGE_VERSION;
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_secret';
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const [, init] = portalSyncCall(fetchMock);
    expect(JSON.parse(init.body as string).cliVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('syncs to local Mission Control before pushing to the portal', async () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_secret';
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    const localRegisterIdx = urls.findIndex(
      (url) => url.endsWith('/api/repos') && !url.includes('portal.example.com'),
    );
    const portalSyncIdx = urls.findIndex((url) => url.includes('/api/sync'));
    expect(localRegisterIdx).toBeGreaterThanOrEqual(0);
    expect(portalSyncIdx).toBeGreaterThan(localRegisterIdx);
    expect(
      urls.some((url) => url.includes('/api/repos/local-repo-1/runs')),
    ).toBe(true);
  });

  it("sends a Kerno portal's sync to portal-api's har ingest", async () => {
    process.env.HAR_PORTAL_URL = 'https://portal.kerno.io/har';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_secret';
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toContain('https://api.kerno.io/api/har/ingest/sync');
    expect(urls.filter((u) => u.includes('portal.kerno.io'))).toEqual([]);
  });

  it('raises a token error on 401 (bad/revoked token)', async () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_bad';
    mockFetch({ status: 401 });
    await expect(syncRepoWithControl({ repoPath: '/repo/x' })).rejects.toThrow(
      /rejected the ingest token/,
    );
  });

  it('says the API key was rejected on 401, without pointing at har hq connect', async () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'sk-bf-revoked';
    mockFetch({ status: 401 });
    const error = await syncRepoWithControl({ repoPath: '/repo/x' }).catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/rejected the API key/);
    expect((error as Error).message).not.toMatch(/har hq connect/);
  });

  it('raises a generic error on other non-2xx responses', async () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_x';
    mockFetch({ status: 500, body: 'boom' });
    await expect(syncRepoWithControl({ repoPath: '/repo/x' })).rejects.toThrow(
      /har-portal sync failed: HTTP 500/,
    );
  });

  it('does not fetch on dryRun', async () => {
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_x';
    const fetchMock = mockFetch({ status: 200 });
    await syncRepoWithControl({ repoPath: '/repo/x', dryRun: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws a clear error when --cloud is requested but nothing is configured', async () => {
    const fetchMock = mockFetch({ status: 200 });
    await expect(
      syncRepoWithControl({ repoPath: '/repo/x', cloud: true }),
    ).rejects.toThrow(/not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('syncRepoWithControl — portal full payload', () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    clearPortalEnv();
    resetPayloadMocks();
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_secret';
  });
  afterEach(() => {
    (global as unknown as { fetch: unknown }).fetch = realFetch;
    resetPayloadMocks();
  });
  afterAll(clearPortalEnv);

  it('forwards usage (with userEmail + models), work identity to /api/sync', async () => {
    collectEnvironmentStatusMock.mockReturnValue({
      slots: [
        portalSlot({
          workDir: '/repo/x/wt-1',
          worktreePath: '/repo/x/wt-1',
          branch: 'feat/x',
          suffix: 'a',
          sessionCreatedAt: '2026-01-01T00:00:00.000Z',
          workUnitId: 'widget-123',
          attemptId: '00000000-0000-4000-8000-000000000002',
        }),
      ],
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    listWorkUnitsMock.mockReturnValue([
      {
        workUnitId: 'widget-123',
        source: 'github',
        title: 't',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    listWorkAttemptsMock.mockReturnValue([
      {
        attemptId: '00000000-0000-4000-8000-000000000002',
        workUnitId: 'widget-123',
        agentId: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    listValidationBindingsMock.mockReturnValue([
      {
        bindingId: '00000000-0000-4000-8000-000000000004',
        workUnitId: 'widget-123',
        attemptId: '00000000-0000-4000-8000-000000000002',
        validationId: '00000000-0000-4000-8000-000000000003',
        treeHash: 'a'.repeat(40),
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    harvestUsageForSlotMock.mockReturnValue([
      {
        sessionKey: '',
        agentId: 1,
        agentTool: 'claude_code',
        tokensTotal: 100,
        modelBreakdown: {
          'claude-opus-4-8': { tokensInput: 60, tokensOutput: 40, tokensTotal: 100 },
        },
        sources: ['harvest'],
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const portal = portalCalls(fetchMock);
    expect(portal).toHaveLength(1);
    const [url, init] = portal[0];
    expect(url).toBe('https://portal.example.com/api/sync');
    const body = JSON.parse(init.body as string);
    expect(body.workUnits).toHaveLength(1);
    expect(body.attempts).toHaveLength(1);
    expect(body.validationBindings).toHaveLength(1);
    expect(body.usage).toHaveLength(1);
    expect('userEmail' in body.usage[0]).toBe(false);
    expect(body.usage[0].workUnitId).toBe('widget-123');
    expect(body.usage[0].attemptId).toBe('00000000-0000-4000-8000-000000000002');
    expect(body.usage[0].sessionKey).toBe('feat/x');
    expect(body.usage[0].models).toEqual([
      {
        model: 'claude-opus-4-8',
        tokensInput: 60,
        tokensOutput: 40,
        tokensTotal: 100,
        costUsd: 0.0013,
      },
    ]);
    expect(body.usage[0].costUsd).toBe(0.0013);
  });

  it('pushes harvested events to /api/otel with the same bearer token', async () => {
    collectEnvironmentStatusMock.mockReturnValue({
      slots: [
        portalSlot({
          workDir: '/repo/x/wt-1',
          worktreePath: '/repo/x/wt-1',
          branch: 'feat/x',
          workUnitId: 'widget-123',
          attemptId: '00000000-0000-4000-8000-000000000002',
        }),
      ],
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    harvestEventsForSlotMock.mockReturnValue([
      {
        sessionKey: 'feat/x',
        agentId: 1,
        agentTool: 'claude_code',
        eventName: 'claude_code.user_prompt',
        sequence: 1,
        timestamp: '2026-01-01T00:00:00.000Z',
        promptText: 'hi',
        responseText: null,
        rawTruncated: null,
        source: 'harvest',
      },
    ]);
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    expect(portalCalls(fetchMock)).toHaveLength(2);
    const [syncUrl] = portalSyncCall(fetchMock);
    const [otelUrl, otelInit] = portalOtelCall(fetchMock);
    expect(syncUrl).toBe('https://portal.example.com/api/sync');
    expect(otelUrl).toBe('https://portal.example.com/api/otel');
    expect((otelInit.headers as Record<string, string>).Authorization).toBe(
      'Bearer har_ingest_secret',
    );
    const otelBody = JSON.parse(otelInit.body as string);
    expect(otelBody.path).toBe('/repo/x');
    expect(otelBody.events).toHaveLength(1);
    expect(otelBody.events[0].workUnitId).toBe('widget-123');
    expect(otelBody.events[0].promptText).toBe('hi');
    expect('responseText' in otelBody.events[0]).toBe(false);
    expect('rawTruncated' in otelBody.events[0]).toBe(false);
    // Spans travel in their own call now, so an events batch carries no spans
    // key at all — it used to always send an empty array.
    expect('spans' in otelBody).toBe(false);
  });

  it('does not call /api/otel when there are no events', async () => {
    const fetchMock = mockFetch({ status: 200 });
    await syncRepoWithControl({ repoPath: '/repo/x' });
    expect(portalCalls(fetchMock)).toHaveLength(1);
    expect(portalSyncCall(fetchMock)[0]).toBe('https://portal.example.com/api/sync');
  });

  it('attributes usage to the authenticated login email from credentials', async () => {
    readPortalCredentialsMock.mockReturnValue({
      portalUrl: 'https://portal.example.com',
      token: 'har_ingest_secret',
      email: 'login@haulieros.io',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    collectEnvironmentStatusMock.mockReturnValue({
      slots: [portalSlot({ branch: 'feat/x' })],
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    harvestUsageForSlotMock.mockReturnValue([
      {
        sessionKey: 'feat/x',
        agentId: 1,
        agentTool: 'claude_code',
        tokensTotal: 10,
        sources: ['harvest'],
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const [, init] = portalSyncCall(fetchMock);
    const body = JSON.parse(init.body as string);
    expect(body.usage[0].userEmail).toBe('login@haulieros.io');
  });

  it('leaves usage unattributed when credentials carry no email', async () => {
    readPortalCredentialsMock.mockReturnValue({
      portalUrl: 'https://portal.example.com',
      token: 'har_ingest_secret',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    collectEnvironmentStatusMock.mockReturnValue({
      slots: [portalSlot({ branch: 'feat/x' })],
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    harvestUsageForSlotMock.mockReturnValue([
      {
        sessionKey: 'feat/x',
        agentId: 1,
        agentTool: 'claude_code',
        tokensTotal: 10,
        sources: ['harvest'],
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const [, init] = portalSyncCall(fetchMock);
    const body = JSON.parse(init.body as string);
    expect('userEmail' in body.usage[0]).toBe(false);
  });

  it('attributes runs and validations to the authenticated login email', async () => {
    readPortalCredentialsMock.mockReturnValue({
      portalUrl: 'https://portal.example.com',
      token: 'har_ingest_secret',
      email: 'login@haulieros.io',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    listRunsMock.mockReturnValue([
      {
        runId: '11111111-1111-1111-1111-111111111111',
        repoPath: '/repo/x',
        stageId: 'verify',
        status: 'pass',
        trigger: 'cli',
        startedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    listValidationsMock.mockReturnValue([
      {
        validationId: '22222222-2222-2222-2222-222222222222',
        treeHash: 'a'.repeat(40),
        workDir: '/repo/x',
        harnessRoot: '/repo/x',
        status: 'pass',
        full: false,
        changedFiles: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const [, init] = portalSyncCall(fetchMock);
    const body = JSON.parse(init.body as string);
    expect(body.runs[0].userEmail).toBe('login@haulieros.io');
    expect(body.validations[0].userEmail).toBe('login@haulieros.io');
  });

  it('leaves runs and validations unattributed when credentials carry no email', async () => {
    readPortalCredentialsMock.mockReturnValue({
      portalUrl: 'https://portal.example.com',
      token: 'har_ingest_secret',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    listRunsMock.mockReturnValue([
      {
        runId: '11111111-1111-1111-1111-111111111111',
        repoPath: '/repo/x',
        stageId: 'verify',
        status: 'pass',
        trigger: 'cli',
        startedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    listValidationsMock.mockReturnValue([
      {
        validationId: '22222222-2222-2222-2222-222222222222',
        treeHash: 'a'.repeat(40),
        workDir: '/repo/x',
        harnessRoot: '/repo/x',
        status: 'pass',
        full: false,
        changedFiles: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const [, init] = portalSyncCall(fetchMock);
    const body = JSON.parse(init.body as string);
    expect('userEmail' in body.runs[0]).toBe(false);
    expect('userEmail' in body.validations[0]).toBe(false);
  });

  it('forwards Mission Control persisted usage when the slot is torn down', async () => {
    // No live slots — tokens only survive in the control DB.
    fetchPersistedPortalTelemetryMock.mockResolvedValue({
      usage: [
        {
          sessionKey: 'feat/gone',
          agentId: 2,
          agentTool: 'claude_code',
          tokensTotal: 4200,
          modelBreakdown: {
            'claude-opus-4-8': { tokensInput: 2000, tokensOutput: 2200, tokensTotal: 4200 },
          },
          sources: ['harvest'],
          firstSeenAt: '2026-01-01T00:00:00.000Z',
          lastSeenAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      events: [],
      failures: [],
      truncated: [],
    });
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const [url, init] = portalSyncCall(fetchMock);
    expect(url).toBe('https://portal.example.com/api/sync');
    const body = JSON.parse(init.body as string);
    expect(body.usage).toHaveLength(1);
    expect(body.usage[0].sessionKey).toBe('feat/gone');
    expect(body.usage[0].tokensTotal).toBe(4200);
    expect(body.usage[0].models).toEqual([
      {
        model: 'claude-opus-4-8',
        tokensInput: 2000,
        tokensOutput: 2200,
        tokensTotal: 4200,
        costUsd: 0.065,
      },
    ]);
    expect(body.usage[0].costUsd).toBe(0.065);
  });

  it('prefers persisted otel usage over live harvest for the same session/tool', async () => {
    collectEnvironmentStatusMock.mockReturnValue({
      slots: [portalSlot({ branch: 'feat/x' })],
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    harvestUsageForSlotMock.mockReturnValue([
      {
        sessionKey: 'feat/x',
        agentId: 1,
        agentTool: 'claude_code',
        tokensTotal: 100,
        sources: ['harvest'],
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    fetchPersistedPortalTelemetryMock.mockResolvedValue({
      usage: [
        {
          sessionKey: 'feat/x',
          agentId: 1,
          agentTool: 'claude_code',
          tokensTotal: 250,
          sources: ['otel'],
          firstSeenAt: '2026-01-01T00:00:00.000Z',
          lastSeenAt: '2026-01-03T00:00:00.000Z',
        },
      ],
      events: [],
      failures: [],
      truncated: [],
    });
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const [, init] = portalSyncCall(fetchMock);
    const body = JSON.parse(init.body as string);
    expect(body.usage).toHaveLength(1);
    expect(body.usage[0].tokensTotal).toBe(250);
    expect(body.usage[0].sources).toEqual(['otel']);
    expect(body.usage[0].lastSeenAt).toBe('2026-01-03T00:00:00.000Z');
  });

  it('forwards persisted events to /api/otel when the slot is torn down', async () => {
    fetchPersistedPortalTelemetryMock.mockResolvedValue({
      usage: [],
      events: [
        {
          sessionKey: 'feat/gone',
          agentId: 2,
          agentTool: 'claude_code',
          eventName: 'claude_code.user_prompt',
          sequence: 1,
          timestamp: '2026-01-01T00:00:00.000Z',
          promptText: 'persisted',
          responseText: null,
          rawTruncated: null,
          source: 'harvest',
        },
      ],
      failures: [],
      truncated: [],
    });
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    expect(portalCalls(fetchMock)).toHaveLength(2);
    const [otelUrl, otelInit] = portalOtelCall(fetchMock);
    expect(otelUrl).toBe('https://portal.example.com/api/otel');
    const otelBody = JSON.parse(otelInit.body as string);
    expect(otelBody.events).toHaveLength(1);
    expect(otelBody.events[0].promptText).toBe('persisted');
    expect('responseText' in otelBody.events[0]).toBe(false);
  });

  it('forwards the git remote to /api/sync so the portal can group repos', async () => {
    collectEnvironmentStatusMock.mockReturnValue({
      slots: [],
      generatedAt: '2026-01-01T00:00:00.000Z',
      gitRemote: 'https://github.com/os-factory/har.git',
    });
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const [, init] = portalSyncCall(fetchMock);
    const body = JSON.parse(init.body as string);
    expect(body.gitRemote).toBe('https://github.com/os-factory/har.git');
  });

  it('omits gitRemote when the repo has no origin remote', async () => {
    collectEnvironmentStatusMock.mockReturnValue({
      slots: [],
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    const fetchMock = mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const [, init] = portalSyncCall(fetchMock);
    const body = JSON.parse(init.body as string);
    expect('gitRemote' in body).toBe(false);
  });
});

describe('syncRepoWithControl — portal watermark', () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    resetPayloadMocks();
    clearPortalEnv();
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_x';
  });
  afterEach(() => {
    (global as unknown as { fetch: unknown }).fetch = realFetch;
  });
  afterAll(clearPortalEnv);

  it('passes the stored watermark as `since` and advances it to the max sent', async () => {
    readPortalWatermarkMock.mockReturnValue('2026-01-02T00:00:00.000Z');
    fetchPersistedPortalTelemetryMock.mockResolvedValue({
      usage: [],
      events: [],
      maxSyncedAt: '2026-01-09T00:00:00.000Z',
      failures: [],
      truncated: [],
    });
    mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    expect(fetchPersistedPortalTelemetryMock).toHaveBeenCalledWith('/repo/x', expect.any(String), {
      since: '2026-01-02T00:00:00.000Z',
    });
    expect(writePortalWatermarkMock).toHaveBeenCalledWith(
      '/repo/x',
      'https://portal.example.com',
      '2026-01-09T00:00:00.000Z',
    );
  });

  it('--full ignores the stored watermark (since=null) but still advances it', async () => {
    readPortalWatermarkMock.mockReturnValue('2026-01-02T00:00:00.000Z');
    fetchPersistedPortalTelemetryMock.mockResolvedValue({
      usage: [],
      events: [],
      maxSyncedAt: '2026-01-09T00:00:00.000Z',
      failures: [],
      truncated: [],
    });
    mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x', full: true });

    expect(fetchPersistedPortalTelemetryMock).toHaveBeenCalledWith('/repo/x', expect.any(String), {
      since: null,
    });
    expect(readPortalWatermarkMock).not.toHaveBeenCalled();
    expect(writePortalWatermarkMock).toHaveBeenCalledWith(
      '/repo/x',
      'https://portal.example.com',
      '2026-01-09T00:00:00.000Z',
    );
  });

  it('does not advance the watermark when nothing new was sent', async () => {
    readPortalWatermarkMock.mockReturnValue('2026-01-02T00:00:00.000Z');
    fetchPersistedPortalTelemetryMock.mockResolvedValue({ usage: [], events: [], maxSyncedAt: null, failures: [], truncated: [] });
    mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    expect(writePortalWatermarkMock).not.toHaveBeenCalled();
  });

  it('holds the watermark and warns when a telemetry channel could not be read', async () => {
    readPortalWatermarkMock.mockReturnValue('2026-01-02T00:00:00.000Z');
    fetchPersistedPortalTelemetryMock.mockResolvedValue({
      usage: [],
      events: [],
      maxSyncedAt: '2026-01-09T00:00:00.000Z',
      failures: [{ channel: 'usage', reason: 'HTTP 500' }],
      truncated: [],
    });
    mockFetch({ status: 200 });

    const outcome = await syncRepoWithControl({ repoPath: '/repo/x' });

    expect(writePortalWatermarkMock).not.toHaveBeenCalled();
    expect(outcome.warnings).toHaveLength(1);
    expect(outcome.warnings[0]).toContain('usage (HTTP 500)');
  });

  it('warns on a full sync when the level records no text', async () => {
    getTelemetrySignalsMock.mockReturnValue({
      metrics: true,
      logs: true,
      prompts: false,
      traces: true,
    });
    mockFetch({ status: 200 });
    const logged: string[] = [];
    const spy = jest
      .spyOn(console, 'error')
      .mockImplementation((message?: unknown) => void logged.push(String(message)));

    try {
      await syncRepoWithControl({ repoPath: '/repo/x', full: true });
    } finally {
      spy.mockRestore();
    }

    expect(logged.join('\n')).toContain('so no agent prompt or response text is recorded');
    expect(logged.join('\n')).toContain('har telemetry on --level full');
  });

  it('reports a truncated read while still advancing what it did send', async () => {
    fetchPersistedPortalTelemetryMock.mockResolvedValue({
      usage: [],
      events: [],
      maxSyncedAt: '2026-01-09T00:00:00.000Z',
      failures: [],
      truncated: ['events'],
    });
    mockFetch({ status: 200 });

    const outcome = await syncRepoWithControl({ repoPath: '/repo/x' });

    expect(writePortalWatermarkMock).toHaveBeenCalledWith(
      '/repo/x',
      'https://portal.example.com',
      '2026-01-09T00:00:00.000Z',
    );
    expect(outcome.warnings[0]).toContain('page cap');
  });

  it('does not advance the watermark on dry-run', async () => {
    fetchPersistedPortalTelemetryMock.mockResolvedValue({
      usage: [],
      events: [],
      maxSyncedAt: '2026-01-09T00:00:00.000Z',
      failures: [],
      truncated: [],
    });
    mockFetch({ status: 200 });

    await syncRepoWithControl({ repoPath: '/repo/x', dryRun: true });

    expect(writePortalWatermarkMock).not.toHaveBeenCalled();
  });
});

describe('syncRepoWithControl — token refresh on 401', () => {
  const realFetch = global.fetch;
  let targetsFile: string;
  beforeEach(() => {
    resetPayloadMocks();
    clearPortalEnv();
    writePortalCredentialsMock.mockReset();
    updatePortalTargetTokensMock.mockClear();
    targetsFile = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'har-portal-sync-')),
      'portal-targets.json',
    );
    process.env.HAR_PORTAL_TARGETS_PATH = targetsFile;
  });
  afterEach(() => {
    (global as unknown as { fetch: unknown }).fetch = realFetch;
  });
  afterAll(clearPortalEnv);

  function storedCreds(overrides: Record<string, unknown> = {}): void {
    connectPortal({
      portalUrl: 'https://portal.example.com',
      workspaceId: 'ws_test',
      token: 'har_ingest_old',
      refreshToken: 'har_refresh_ok',
      ...overrides,
    });
    attachRepoToPortal('/repo/x');
  }

  function refreshFetch(opts: {
    syncStatuses: number[];
    refreshStatus: number;
    refreshBody?: Record<string, unknown>;
  }): jest.Mock {
    let syncCall = 0;
    const fn = jest.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.endsWith('/api/cli/refresh')) {
        const ok = opts.refreshStatus >= 200 && opts.refreshStatus < 300;
        return {
          ok,
          status: opts.refreshStatus,
          text: async () => '',
          json: async () => opts.refreshBody ?? {},
        };
      }
      if (u.includes('portal.example.com') && u.endsWith('/api/sync')) {
        const status = opts.syncStatuses[Math.min(syncCall, opts.syncStatuses.length - 1)];
        syncCall++;
        return {
          ok: status >= 200 && status < 300,
          status,
          text: async () => '',
          json: async () => ({}),
        };
      }
      if (u.endsWith('/api/repos') && method === 'POST') {
        return { ok: true, status: 200, text: async () => '', json: async () => ({ id: 'local-repo-1' }) };
      }
      return { ok: true, status: 200, text: async () => '', json: async () => ({}) };
    });
    (global as unknown as { fetch: unknown }).fetch = fn;
    return fn;
  }

  function callsTo(fetchMock: jest.Mock, endpoint: string): [string, RequestInit][] {
    return fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith(endpoint),
    ) as [string, RequestInit][];
  }

  it('rotates the ingest token on 401 and retries the sync with it', async () => {
    storedCreds();
    const fetchMock = refreshFetch({
      syncStatuses: [401, 200],
      refreshStatus: 200,
      refreshBody: { token: 'har_ingest_new', expiresAt: '2026-02-01T00:00:00.000Z' },
    });

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const refreshCalls = callsTo(fetchMock, '/api/cli/refresh');
    expect(refreshCalls).toHaveLength(1);
    expect((refreshCalls[0][1].headers as Record<string, string>).Authorization).toBe(
      'Bearer har_refresh_ok',
    );

    const syncCalls = callsTo(fetchMock, '/api/sync');
    expect(syncCalls).toHaveLength(2);
    expect((syncCalls[0][1].headers as Record<string, string>).Authorization).toBe(
      'Bearer har_ingest_old',
    );
    expect((syncCalls[1][1].headers as Record<string, string>).Authorization).toBe(
      'Bearer har_ingest_new',
    );

    expect(updatePortalTargetTokensMock).toHaveBeenCalledWith(
      'https://portal.example.com#ws_test',
      expect.objectContaining({
        token: 'har_ingest_new',
        expiresAt: '2026-02-01T00:00:00.000Z',
      }),
    );
  });

  it('surfaces the 401 without refreshing when there is no refresh token', async () => {
    storedCreds({ refreshToken: undefined });
    const fetchMock = refreshFetch({ syncStatuses: [401], refreshStatus: 200 });

    await expect(syncRepoWithControl({ repoPath: '/repo/x' })).rejects.toThrow(
      /rejected the ingest token/,
    );
    expect(callsTo(fetchMock, '/api/cli/refresh')).toHaveLength(0);
    expect(updatePortalTargetTokensMock).not.toHaveBeenCalled();
  });

  it('surfaces the original 401 when the refresh itself is rejected', async () => {
    storedCreds();
    const fetchMock = refreshFetch({ syncStatuses: [401], refreshStatus: 401 });

    await expect(syncRepoWithControl({ repoPath: '/repo/x' })).rejects.toThrow(
      /rejected the ingest token/,
    );
    expect(callsTo(fetchMock, '/api/cli/refresh')).toHaveLength(1);
    expect(callsTo(fetchMock, '/api/sync')).toHaveLength(1);
    expect(updatePortalTargetTokensMock).not.toHaveBeenCalled();
  });
});

describe('syncRepoWithControl — attached destinations', () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    resetPayloadMocks();
    clearPortalEnv();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-portal-attach-'));
    process.env.HAR_PORTAL_TARGETS_PATH = path.join(dir, 'portal-targets.json');
    process.env.HAR_CREDENTIALS_PATH = path.join(dir, 'credentials.json');
    fetchPersistedPortalTelemetryMock.mockResolvedValue({
      usage: [],
      events: [],
      maxSyncedAt: '2026-03-01T00:00:00.000Z',
      failures: [],
      truncated: [],
    });
    listRunsMock.mockReturnValue([
      {
        runId: '11111111-1111-1111-1111-111111111111',
        repoPath: '/repo/x',
        stageId: 'verify',
        status: 'pass',
        trigger: 'cli',
        startedAt: '2026-03-01T00:00:00.000Z',
      },
    ]);
  });
  afterEach(() => {
    (global as unknown as { fetch: unknown }).fetch = realFetch;
  });
  afterAll(clearPortalEnv);

  function okFetch(onPortalPost?: (url: string, auth: string) => void): jest.Mock {
    const fn = jest.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.endsWith('/api/repos') && method === 'POST') {
        return { ok: true, status: 200, text: async () => '', json: async () => ({ id: 'local-repo-1' }) };
      }
      // Local Mission Control does not know the repo: no attribution facts to read.
      if (u.endsWith('/api/repos') && method === 'GET') {
        return { ok: true, status: 200, text: async () => '', json: async () => [] };
      }
      if (u.includes('portal.example.com') && method === 'POST') {
        onPortalPost?.(u, (init?.headers as Record<string, string>).Authorization);
      }
      return { ok: true, status: 200, text: async () => '', json: async () => ({}) };
    });
    (global as unknown as { fetch: unknown }).fetch = fn;
    return fn;
  }

  function portalPostAuths(fetchMock: jest.Mock): string[] {
    return (fetchMock.mock.calls as [string, RequestInit | undefined][])
      .filter(([url, init]) => String(url).includes('portal.example.com') && init?.method === 'POST')
      .map(([, init]) => (init!.headers as Record<string, string>).Authorization);
  }

  function connectOrg(workspaceId: string, token: string): void {
    connectPortal({ portalUrl: 'https://portal.example.com', workspaceId, token });
  }

  it('sends only to the org the CLI is connected to after a switch', async () => {
    connectOrg('org_a', 'token-a');
    attachRepoToPortal('/repo/x');
    connectOrg('org_b', 'token-b');
    attachRepoToPortal('/repo/x');

    const fetchMock = okFetch();
    await syncRepoWithControl({ repoPath: '/repo/x' });

    const auths = portalPostAuths(fetchMock);
    expect(auths.length).toBeGreaterThan(0);
    expect(new Set(auths)).toEqual(new Set(['Bearer token-b']));
  });

  it('does not sync a repo the switch detached', async () => {
    connectOrg('org_a', 'token-a');
    attachRepoToPortal('/repo/x');
    connectOrg('org_b', 'token-b');

    const fetchMock = okFetch();
    await syncRepoWithControl({ repoPath: '/repo/x' });

    expect(portalPostAuths(fetchMock)).toEqual([]);
  });

  it('stops sending to the previous org when the org changes mid-sync', async () => {
    connectOrg('org_a', 'token-a');
    attachRepoToPortal('/repo/x');

    let switched = false;
    const fetchMock = okFetch((_url, auth) => {
      if (!switched && auth === 'Bearer token-a') {
        switched = true;
        connectOrg('org_b', 'token-b');
      }
    });

    await syncRepoWithControl({ repoPath: '/repo/x' }).catch((err: Error) => {
      expect(err.message).toMatch(/connection changed during sync/);
    });

    expect(switched).toBe(true);
    expect(portalPostAuths(fetchMock).filter((auth) => auth === 'Bearer token-a')).toHaveLength(1);
  });
});


describe("syncRepoWithControl — Mission Control's attributed usage (ADR 0003)", () => {
  const realFetch = global.fetch;
  const OLD = '2026-03-01T10:00:00.000Z';
  const NEW = '2026-03-01T12:00:00.000Z';
  const SLOT_ROW = {
    id: 'obs:claude_code:sess-1:2:occ-2',
    sessionKey: 'sess-1',
    agentId: 2,
    agentTool: 'claude_code',
    workDir: '/wt/agent-2',
    branch: 'agent-2-x',
    suffix: null,
    occupancyKey: 'occ-2',
    workUnitId: 'FE-1',
    attemptId: null,
    tokensInput: 1_000_000,
    tokensOutput: 1_000_000,
    tokensCacheRead: 0,
    tokensCacheCreation: 0,
    tokensTotal: 2_000_000,
    // Far below the price estimate for these tokens: repricing would raise it.
    costUsd: 0.01,
    costSource: 'reported',
    modelBreakdown: { 'claude-sonnet-4-5': { tokensTotal: 2_000_000, costUsd: 0.01 } },
    sources: ['otel'],
    harvestVersion: 3,
    firstSeenAt: OLD,
    lastSeenAt: OLD,
    updatedAt: OLD,
    origin: 'observations',
    changedAt: OLD,
  };
  const MAIN_ROW = {
    agentTool: 'claude_code',
    sessionId: 'sess-1',
    workDir: null,
    branch: null,
    tokensInput: 10,
    tokensOutput: 5,
    tokensCacheRead: 0,
    tokensCacheCreation: 0,
    tokensTotal: 15,
    costUsd: 0.5,
    costSource: 'reported',
    observationCount: 1,
    modelBreakdown: {},
    sources: ['otel'],
    harvestVersion: 3,
    itemized: true,
    firstSeenAt: OLD,
    lastSeenAt: OLD,
    changedAt: NEW,
  };
  const OTHER_SESSION = { ...MAIN_ROW, sessionId: 'sess-2', workDir: '/wt/fix', branch: 'fix', changedAt: OLD };

  function respond(status: number, body: unknown) {
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
      json: async () => body,
    };
  }

  function missionControlFetch(usage: { status: number; body?: unknown }): jest.Mock {
    return jest.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.includes('portal.example.com')) return respond(200, {});
      if (u.endsWith('/api/repos') && method === 'POST') return respond(200, { id: 'mc-1' });
      if (u.endsWith('/api/repos')) return respond(200, [{ id: 'mc-1', path: '/repo/x' }]);
      if (u.endsWith('/api/repos/mc-1/usage') && method === 'GET') return respond(usage.status, usage.body ?? {});
      if (u.includes('/api/repos/mc-1/events')) return respond(200, { events: [] });
      return respond(200, {});
    });
  }

  function legacyUsageRow() {
    return {
      sessionKey: 'feat/x',
      agentId: 1,
      agentTool: 'claude_code',
      tokensTotal: 10,
      sources: ['harvest'],
      firstSeenAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    };
  }

  function sentUsage(fetchMock: jest.Mock): Array<Record<string, unknown>> {
    return portalCalls(fetchMock)
      .filter(([url]) => url.endsWith('/api/sync'))
      .flatMap(([, init]) => (JSON.parse(init.body as string).usage ?? []) as Array<Record<string, unknown>>);
  }

  beforeEach(() => {
    clearPortalEnv();
    resetPayloadMocks();
    // The real Mission Control read, against the fetch mock below.
    const actual = jest.requireActual('../src/core/control-persisted-usage') as typeof import('../src/core/control-persisted-usage');
    fetchPersistedPortalTelemetryMock.mockImplementation(actual.fetchPersistedPortalTelemetry);
    process.env.HAR_PORTAL_URL = 'https://portal.example.com';
    process.env.HAR_PORTAL_TOKEN = 'har_ingest_secret';
    readPortalCredentialsMock.mockReturnValue({
      portalUrl: 'https://portal.example.com',
      token: 'har_ingest_secret',
      email: 'dev@example.com',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    collectEnvironmentStatusMock.mockReturnValue({
      slots: [portalSlot({ branch: 'feat/x' })],
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    harvestUsageForSlotMock.mockClear();
    harvestUsageForSlotMock.mockReturnValue([legacyUsageRow()]);
  });
  afterEach(() => {
    (global as unknown as { fetch: unknown }).fetch = realFetch;
    delete process.env.HAR_SYNC_MAX_BATCH_BYTES;
  });
  afterAll(clearPortalEnv);

  it("sends Mission Control's rows unchanged — no harvest, no repricing, no /session-attribution", async () => {
    const fetchMock = missionControlFetch({
      status: 200,
      body: { usage: [SLOT_ROW], unassigned: [MAIN_ROW, OTHER_SESSION], crossChecks: [] },
    });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;

    await syncRepoWithControl({ repoPath: '/repo/x' });

    expect(portalCalls(fetchMock).some(([url]) => url.endsWith('/api/session-attribution'))).toBe(false);
    expect(harvestUsageForSlotMock).not.toHaveBeenCalled();
    const usage = sentUsage(fetchMock);
    expect(usage.map((row) => row.sessionKey)).toEqual(['sess-1@2:occ-2', 'sess-1@main', 'sess-2@wt:fix']);
    expect(usage[0]).toMatchObject({
      providerSessionId: 'sess-1',
      agentId: 2,
      workDir: '/wt/agent-2',
      branch: 'agent-2-x',
      workUnitId: 'FE-1',
      attemptId: null,
      costUsd: 0.01,
      harvestVersion: 3,
      userEmail: 'dev@example.com',
      models: [{ model: 'claude-sonnet-4-5', tokensTotal: 2_000_000, costUsd: 0.01 }],
    });
    expect(usage[1]).toMatchObject({ providerSessionId: 'sess-1', agentId: 0, workDir: null, branch: null });
    expect(usage[2]).toMatchObject({ providerSessionId: 'sess-2', agentId: 0, workDir: '/wt/fix', branch: 'fix' });
    expect(writePortalWatermarkMock).toHaveBeenCalledWith('/repo/x', expect.not.stringMatching(/^attribution:/), NEW);
  });

  it('sends every row of a changed session, and none of an unchanged one', async () => {
    readPortalWatermarkMock.mockReturnValue('2026-03-01T11:00:00.000Z');
    const fetchMock = missionControlFetch({
      status: 200,
      body: { usage: [SLOT_ROW], unassigned: [MAIN_ROW, OTHER_SESSION], crossChecks: [] },
    });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;

    await syncRepoWithControl({ repoPath: '/repo/x' });

    // sess-1's slot row is older than the watermark, but its session changed.
    expect(sentUsage(fetchMock).map((row) => row.sessionKey)).toEqual(['sess-1@2:occ-2', 'sess-1@main']);
  });

  it("never splits a session's rows across two requests", async () => {
    process.env.HAR_SYNC_MAX_BATCH_BYTES = '600';
    const fetchMock = missionControlFetch({
      status: 200,
      body: { usage: [SLOT_ROW], unassigned: [MAIN_ROW, OTHER_SESSION], crossChecks: [] },
    });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;

    await syncRepoWithControl({ repoPath: '/repo/x' });

    const requests = portalCalls(fetchMock)
      .filter(([url]) => url.endsWith('/api/sync'))
      .map(([, init]) => ((JSON.parse(init.body as string).usage ?? []) as Array<{ providerSessionId: string }>))
      .filter((usage) => usage.length > 0)
      .map((usage) => usage.map((row) => row.providerSessionId));
    expect(requests).toEqual([['sess-1', 'sess-1'], ['sess-2']]);
  });

  it('keeps the legacy harvested totals for a Mission Control that serves no attributed usage', async () => {
    const fetchMock = missionControlFetch({ status: 200, body: { usage: [] } });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;

    await syncRepoWithControl({ repoPath: '/repo/x' });

    expect(harvestUsageForSlotMock).toHaveBeenCalled();
    expect(sentUsage(fetchMock)).toEqual([
      expect.objectContaining({ sessionKey: 'feat/x', userEmail: 'dev@example.com' }),
    ]);
  });

  it('holds the watermark and sends no usage when the usage view cannot be read', async () => {
    const fetchMock = missionControlFetch({ status: 503 });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;

    await syncRepoWithControl({ repoPath: '/repo/x' });

    expect(harvestUsageForSlotMock).not.toHaveBeenCalled();
    expect(sentUsage(fetchMock)).toEqual([]);
    expect(writePortalWatermarkMock).not.toHaveBeenCalled();
  });
});
