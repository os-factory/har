import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  INGEST_LOGIN_REFUSED,
  classifyIngestStatus,
  drainIngestQueues,
  enqueueIngest,
  getIngestQueueRoot,
  isIngestKeyError,
  readIngestQueueState,
  type IngestReceiver,
} from '../src/core/ingest-queue';
import { renewPortalLogin, uploadsRefused } from '../src/core/portal-connect';
import { connectPortal, listPortalConnections, portalLoginNeedsRenewal, type PortalTargetRecord } from '../src/core/portal-targets';
import { ingestV2FixtureRecords } from '../packages/schemas/src/ingest-v2-fixtures';

// BE-3989: an expired or revoked Kerno login is renewed with its refresh token, and a login
// that cannot be renewed is reported instead of retried silently.

const ENV_KEYS = [
  'HAR_TELEMETRY_CONFIG_PATH',
  'HAR_CONTROL_DISABLED',
  'HAR_OTEL_HOOKS_HOME',
  'HAR_AGENT_SETTINGS_HOME',
  'HAR_DESTINATIONS_DIR',
  'HAR_INGEST_QUEUE_DIR',
  'HAR_PORTAL_TARGETS_PATH',
  'HAR_KERNO_ORGS_PATH',
  'HAR_CREDENTIALS_PATH',
  'HAR_PORTAL_TOKEN',
  'HAR_API_URL',
] as const;

interface Call {
  url: string;
  auth?: string;
}

/** Answers each call with `reply(url, auth)`: a status, or a status and a JSON body. */
function fakeFetch(reply: (url: string, auth: string | undefined) => number | [number, unknown]) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    calls.push({ url, auth });
    const answer = reply(url, auth);
    const capabilities = { contractVersion: '2', signals: [], recordTypes: ['WorkUnit'], proofs: true, evidence: true };
    const [status, body] = Array.isArray(answer) ? answer : [answer, url.endsWith('/v2/capabilities') ? capabilities : {}];
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('Kerno login renewal (BE-3989)', () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-renew-')));
    process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmp, 'telemetry.json');
    process.env.HAR_CONTROL_DISABLED = 'true';
    process.env.HAR_OTEL_HOOKS_HOME = path.join(tmp, 'otel-hooks');
    process.env.HAR_AGENT_SETTINGS_HOME = path.join(tmp, 'agent-settings');
    process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
    process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
    process.env.HAR_PORTAL_TARGETS_PATH = path.join(tmp, 'portal-targets.json');
    process.env.HAR_KERNO_ORGS_PATH = path.join(tmp, 'kerno-orgs.json');
    process.env.HAR_CREDENTIALS_PATH = path.join(tmp, 'credentials.json');
    // Never where a login is renewed: its own API is.
    process.env.HAR_API_URL = 'http://other-api.test';
    delete process.env.HAR_PORTAL_TOKEN;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const login = (expiresAt: string, refreshToken: string | undefined = 'refresh-1'): PortalTargetRecord =>
    connectPortal({
      portalUrl: 'http://portal.test',
      apiBaseUrl: 'http://api.test',
      workspaceId: 'org-1',
      token: 'key-old',
      ...(refreshToken ? { refreshToken } : {}),
      expiresAt,
    }).record;
  const queueRecord = (name: string, index = 0) =>
    enqueueIngest(name, 'records', { records: ingestV2FixtureRecords().slice(index, index + 1) });
  const hours = (n: number) => new Date(Date.now() + n * 60 * 60_000).toISOString();

  it('a 401 or 403 is a refused key; other failures are not', () => {
    expect(classifyIngestStatus(401)).toMatchObject({ result: 'retry', keyRejected: true });
    expect(classifyIngestStatus(403)).toMatchObject({ result: 'retry', keyRejected: true });
    expect(classifyIngestStatus(503)).not.toHaveProperty('keyRejected');
    expect(isIngestKeyError('ingest key rejected (HTTP 401)')).toBe(true);
    expect(isIngestKeyError(INGEST_LOGIN_REFUSED)).toBe(true);
    expect(isIngestKeyError('HTTP 503')).toBe(false);
  });

  it('a login needs renewal once its key has expired (or is about to), only with a refresh token', () => {
    expect(portalLoginNeedsRenewal(login(hours(-1)))).toBe(true);
    expect(portalLoginNeedsRenewal(login(new Date(Date.now() + 60_000).toISOString()))).toBe(true);
    expect(portalLoginNeedsRenewal(login(hours(24)))).toBe(false);
    expect(portalLoginNeedsRenewal(login(hours(-1), ''))).toBe(false);
  });

  it('renewPortalLogin sends the refresh token, saves the new key and its expiry', async () => {
    const record = login(hours(-1));
    const portal = fakeFetch(() => [200, { token: 'key-new', expiresAt: '2027-01-01T00:00:00Z' }]);
    const renewed = await renewPortalLogin(record, portal.fetchImpl);
    expect(renewed.result).toBe('renewed');
    expect(portal.calls).toEqual([{ url: 'http://api.test/api/har/ingest/cli/refresh', auth: 'Bearer refresh-1' }]);
    expect(listPortalConnections()[0]).toMatchObject({ token: 'key-new', refreshToken: 'refresh-1', expiresAt: '2027-01-01T00:00:00Z' });
  });

  it('renewPortalLogin: a refused refresh token is "refused" and the saved key is unchanged; a server error is "failed"', async () => {
    const record = login(hours(-1));
    expect((await renewPortalLogin(record, fakeFetch(() => 401).fetchImpl)).result).toBe('refused');
    expect((await renewPortalLogin(record, fakeFetch(() => 503).fetchImpl)).result).toBe('failed');
    expect(listPortalConnections()[0].token).toBe('key-old');
  });

  describe('draining a login-keyed queue', () => {
    const receiverWith = (renew: IngestReceiver['renewal'], headers = { Authorization: 'Bearer key-old' }): IngestReceiver => ({
      name: 'hq',
      baseUrl: 'http://api.test/api/har/ingest',
      headers,
      ...(renew ? { renewal: renew } : {}),
    });

    it('renews an expired key before sending, and sends with the new one', async () => {
      queueRecord('hq');
      const renew = jest.fn(async () => ({ headers: { Authorization: 'Bearer key-new' } }));
      const kerno = fakeFetch((url, auth) => (auth === 'Bearer key-new' ? 200 : 401));
      const drained = await drainIngestQueues({
        fetchImpl: kerno.fetchImpl,
        resolveReceiver: () => receiverWith({ due: () => true, renew }),
      });
      expect(renew).toHaveBeenCalledTimes(1);
      expect(drained.sent).toBe(1);
      expect(kerno.calls.every((call) => call.auth === 'Bearer key-new')).toBe(true);
    });

    it('a refused key is renewed once and the send retried with the new key', async () => {
      queueRecord('hq', 0);
      queueRecord('hq', 1);
      const renew = jest.fn(async () => ({ headers: { Authorization: 'Bearer key-new' } }));
      const kerno = fakeFetch((url, auth) => (auth === 'Bearer key-new' ? 200 : 401));
      const drained = await drainIngestQueues({
        fetchImpl: kerno.fetchImpl,
        resolveReceiver: () => receiverWith({ due: () => false, renew }),
      });
      expect(renew).toHaveBeenCalledTimes(1);
      expect(drained.sent).toBe(2);
      expect(readIngestQueueState(getIngestQueueRoot()!, 'hq').lastSuccessAt).toBeDefined();
    });

    it('a login that cannot be renewed keeps what is queued and records why, for status', async () => {
      queueRecord('hq');
      const record = login(hours(-1));
      const drained = await drainIngestQueues({
        fetchImpl: fakeFetch(() => 401).fetchImpl,
        resolveReceiver: () => receiverWith({ due: () => true, renew: async () => ({ error: INGEST_LOGIN_REFUSED }) }),
      });
      expect(drained.sent).toBe(0);
      expect(drained.retried).toBe(1);
      expect(readIngestQueueState(getIngestQueueRoot()!, 'hq').lastError).toBe(INGEST_LOGIN_REFUSED);

      const refused = uploadsRefused('hq', { ...record, updatedAt: hours(-2) });
      expect(refused).toMatchObject({ waiting: 1, error: INGEST_LOGIN_REFUSED });
      // A login saved after the refusal (har kerno connect, or a renewed key) clears it.
      expect(uploadsRefused('hq', { ...record, updatedAt: hours(1) })).toBeUndefined();
    });

    it('a receiver without a refresh token keeps the 401 as a retry and reports the refused key', async () => {
      queueRecord('hq');
      await drainIngestQueues({ fetchImpl: fakeFetch(() => 401).fetchImpl, resolveReceiver: () => receiverWith(undefined) });
      expect(readIngestQueueState(getIngestQueueRoot()!, 'hq').lastError).toBe('ingest key rejected (HTTP 401)');
      expect(uploadsRefused('hq', null)).toMatchObject({ waiting: 1 });
    });
  });
});
