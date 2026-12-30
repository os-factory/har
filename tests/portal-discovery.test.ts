import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { alignHqDestinationAfterLogin, chooseHqRepositories } from '../src/core/hq-repositories';
import { describeHqStatus, hqStatusJson, refreshPortalApi, runPortalConnect } from '../src/core/portal-connect';
import { discoverPortalApi, parseApiBaseUrl, resolvePortalApi } from '../src/core/portal-discovery';
import { connectPortal, listPortalConnections, portalConnectionKey } from '../src/core/portal-targets';
import { readDestinations } from '../src/core/telemetry-destinations';

/** #856: a portal says where its API is, at /.well-known/har.json. */

const ENV_KEYS = [
  'HAR_PORTAL_TARGETS_PATH',
  'HAR_CREDENTIALS_PATH',
  'HAR_DESTINATIONS_DIR',
  'HAR_CONTROL_REGISTRY_PATH',
  'HAR_CONTROL_DISABLED',
  'HAR_OTEL_HOOKS_HOME',
  'HAR_PORTAL_URL',
  'HAR_PORTAL_TOKEN',
  'HAR_API_URL',
  'HAR_KERNO_INGEST_URL',
  'HAR_HQ_INGEST_URL',
] as const;
const saved: Record<string, string | undefined> = {};
let tmp: string;
const servers: http.Server[] = [];

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A portal that serves `document`, and records what it was asked. */
async function portal(document: unknown, seen: http.IncomingMessage[] = []): Promise<string> {
  return serve((req, res) => {
    seen.push(req);
    if (req.url !== '/.well-known/har.json') return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(document));
  });
}

/** An API whose whoami names `org`, and the Authorization headers it got. */
async function api(org: string, keys: string[] = []): Promise<string> {
  return serve((req, res) => {
    keys.push(String(req.headers.authorization));
    if (req.url !== '/api/har/ingest/whoami') return void res.writeHead(404).end();
    res.writeHead(200).end(JSON.stringify({ organizationId: org, organizationName: org }));
  });
}

const doc = (apiBaseUrl: string) => ({ version: 1, apiBaseUrl });
const usage = (name: string) => [{ reference: { path: path.join(tmp, name) }, scope: 'usage' as const }];

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-portal-api-')));
  process.env.HAR_PORTAL_TARGETS_PATH = path.join(tmp, 'portal-targets.json');
  process.env.HAR_CREDENTIALS_PATH = path.join(tmp, 'credentials.json');
  process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
  process.env.HAR_CONTROL_REGISTRY_PATH = path.join(tmp, 'repos.json');
  process.env.HAR_OTEL_HOOKS_HOME = path.join(tmp, 'hooks');
  process.env.HAR_CONTROL_DISABLED = 'true';
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('discoverPortalApi', () => {
  it('reads the document without sending a credential', async () => {
    const seen: http.IncomingMessage[] = [];
    const url = await portal(doc('https://api.example.com/'), seen);
    expect(await discoverPortalApi(url)).toEqual({ apiBaseUrl: 'https://api.example.com' });
    expect(seen).toHaveLength(1);
    expect(seen[0].headers.authorization).toBeUndefined();
  });

  it('takes a 404, HTML, another JSON, a later version and an oversized body as no answer', async () => {
    const answers: Array<[http.RequestListener, RegExp]> = [
      [(_req, res) => void res.writeHead(404).end(), /HTTP 404/],
      [(_req, res) => void res.writeHead(200).end('<!doctype html><html></html>'), /not JSON/],
      [(_req, res) => void res.writeHead(200).end('{"hello":1}'), /not a har\.json document/],
      [(_req, res) => void res.writeHead(200).end(JSON.stringify({ version: 2, apiBaseUrl: 'https://a.example' })), /not a har\.json/],
      [(_req, res) => void res.writeHead(200).end(' '.repeat(70_000)), /too large/],
    ];
    for (const [handler, detail] of answers) {
      expect(await discoverPortalApi(await serve(handler))).toEqual({ detail: expect.stringMatching(detail) });
    }
  });

  it('takes a timeout and an unreachable portal as no answer', async () => {
    const timeout = Object.assign(new Error('late'), { name: 'TimeoutError' });
    expect(await discoverPortalApi('https://portal.example.com', jest.fn().mockRejectedValue(timeout))).toEqual({
      detail: 'no answer in time',
    });
    expect(await discoverPortalApi('http://127.0.0.1:1')).toEqual({ detail: 'not reachable' });
  });

  it('follows a redirect on the same origin only', async () => {
    const other = await portal(doc('https://evil.example'));
    const away = await serve((_req, res) => void res.writeHead(302, { location: `${other}/.well-known/har.json` }).end());
    expect(await discoverPortalApi(away)).toEqual({ detail: 'redirects to another address' });

    const same = await serve((req, res) => {
      if (req.url === '/moved.json') return void res.writeHead(200).end(JSON.stringify(doc('https://api.example.com')));
      res.writeHead(301, { location: '/moved.json' }).end();
    });
    expect(await discoverPortalApi(same)).toEqual({ apiBaseUrl: 'https://api.example.com' });

    const loop = await serve((_req, res) => void res.writeHead(302, { location: '/again' }).end());
    expect(await discoverPortalApi(loop)).toEqual({ detail: 'too many redirects' });
  });

  it('refuses http on another host and credentials, without printing them', async () => {
    await expect(discoverPortalApi(await portal(doc('http://api.example.com')))).rejects.toThrow(/must use https/);
    const failure = await discoverPortalApi(await portal(doc('https://u:hunter2@api.example.com'))).catch((err: Error) => err);
    expect(String(failure)).toMatch(/carries credentials/);
    expect(String(failure)).not.toContain('hunter2');
    expect(parseApiBaseUrl('http://localhost:4020/', 'x')).toBe('http://localhost:4020');
    expect(parseApiBaseUrl('https://example.com/kerno/', 'x')).toBe('https://example.com/kerno');
    expect(() => parseApiBaseUrl('http://localhost.example.com', 'x')).toThrow(/must use https/);
  });
});

describe('resolvePortalApi', () => {
  it('uses the document, then the known hosts, then an earlier login, then nothing', async () => {
    const answer = (body: string, status = 200) => jest.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
    const missing = answer('', 404);
    expect(await resolvePortalApi('https://portal.kerno.io', { fetchImpl: answer(JSON.stringify(doc('https://new.example'))) })).toMatchObject({
      apiBaseUrl: 'https://new.example',
      source: 'portal',
    });
    expect(await resolvePortalApi('https://portal.kerno.io', { fetchImpl: missing })).toMatchObject({ apiBaseUrl: 'https://api.kerno.io', source: 'known' });
    expect(await resolvePortalApi('https://portal.example.com', { fetchImpl: missing })).toEqual({ source: 'none', detail: 'HTTP 404', store: {} });
    connectPortal({ portalUrl: 'https://portal.example.com', apiBaseUrl: 'https://api.example.com', workspaceId: 'o', token: 't' });
    expect(await resolvePortalApi('https://portal.example.com/', { fetchImpl: missing })).toMatchObject({
      apiBaseUrl: 'https://api.example.com',
      source: 'saved',
    });
  });
});

describe('a login keeps the API its portal gave', () => {
  it('checks the key there and uploads there, each of two portals with its own', async () => {
    const keysA: string[] = [];
    const keysB: string[] = [];
    const apiA = await api('org-a', keysA);
    const apiB = await api('org-b', keysB);
    const a = await runPortalConnect({ portalUrl: await portal(doc(apiA)), apiKey: 'key-a' });
    const b = await runPortalConnect({ portalUrl: await portal(doc(apiB)), apiKey: 'key-b' });

    expect([a.record.workspaceId, b.record.workspaceId]).toEqual(['org-a', 'org-b']);
    expect(new Set(keysA)).toEqual(new Set(['Bearer key-a']));
    expect(new Set(keysB)).toEqual(new Set(['Bearer key-b']));
    expect(listPortalConnections().map((record) => record.apiBaseUrl)).toEqual([apiA, apiB]);

    chooseHqRepositories(usage('a'), process.env, { org: portalConnectionKey(a.record), backfill: false });
    chooseHqRepositories(usage('b'), process.env, { org: portalConnectionKey(b.record), backfill: false });
    expect(readDestinations().destinations.filter((d) => d.preset === 'hq').map((d) => d.baseUrl)).toEqual([
      `${apiA}/api/har/ingest`,
      `${apiB}/api/har/ingest`,
    ]);
    const json = hqStatusJson(describeHqStatus()) as { orgs: Array<{ connection: { apiBaseUrl: string } }> };
    expect(json.orgs.map((org) => org.connection.apiBaseUrl)).toEqual([apiA, apiB]);
  });

  it('a later connect refreshes the address on the login and its destination, and reports the change', async () => {
    let current = await api('org-a');
    const url = await serve((_req, res) => void res.writeHead(200).end(JSON.stringify(doc(current))));
    const { record } = await runPortalConnect({ portalUrl: url, apiKey: 'key-a' });
    const org = portalConnectionKey(record);
    chooseHqRepositories(usage('a'), process.env, { org, backfill: false });
    expect(alignHqDestinationAfterLogin({ org })).toBeUndefined();

    const before = current;
    current = await api('org-a');
    const refreshed = await refreshPortalApi(record);
    expect(refreshed.record.apiBaseUrl).toBe(current);
    expect(alignHqDestinationAfterLogin({ org })).toEqual({
      from: `${before}/api/har/ingest`,
      to: `${current}/api/har/ingest`,
    });
  });

  it('refuses the login, and saves nothing, when the portal names an http API elsewhere', async () => {
    await expect(runPortalConnect({ portalUrl: await portal(doc('http://api.example.com')), apiKey: 'k' })).rejects.toThrow(
      /must use https/,
    );
    expect(listPortalConnections()).toEqual([]);
  });

  it('logs in to a portal that says nothing, with the guessed address', async () => {
    const url = await serve((_req, res) => void res.writeHead(404).end());
    const { record, api: found } = await runPortalConnect({ portalUrl: url, apiKey: 'k', allowUncheckedKey: true });
    expect(found).toMatchObject({ source: 'none', detail: 'HTTP 404' });
    const { destination } = chooseHqRepositories(usage('a'), process.env, { org: portalConnectionKey(record), backfill: false });
    expect(destination.baseUrl).toBe(`${url}/ingest`);
  });
});
