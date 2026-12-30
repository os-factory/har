import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { chooseHqRepositories, removeHqRepositories } from '../src/core/hq-repositories';
import { drainIngestQueues, enqueueIngest, resolveQueueReceiver, summarizeIngestQueues } from '../src/core/ingest-queue';
import { describeHqStatus, disconnectHq } from '../src/core/portal-connect';
import { connectPortal, portalConnectionKey } from '../src/core/portal-targets';
import { resolveKernoProofReceiver } from '../src/core/proof-store-kerno';
import { runProofVerify } from '../src/core/proof-verify';
import {
  buildHqDestination,
  hqConnectionIdentity,
  readTelemetryDestinations,
  resolveHqToken,
  writeDestinations,
} from '../src/core/telemetry-destinations';
import { flushTelemetrySpool, spoolOtlpPayload } from '../src/core/telemetry-spool';
import { ingestV2FixtureRecords } from '../packages/schemas/src/ingest-v2-fixtures';

/** #858: HAR_PORTAL_TOKEN is the key of one portal. */

const A = 'https://portal-a.example.com';
const B = 'https://portal-b.example.com';
const PATHS = {
  HAR_PORTAL_TARGETS_PATH: 'portal-targets.json',
  HAR_CREDENTIALS_PATH: 'credentials.json',
  HAR_DESTINATIONS_DIR: 'destinations',
  HAR_CONTROL_REGISTRY_PATH: 'repos.json',
  HAR_OTEL_HOOKS_HOME: 'hooks',
  HAR_INGEST_QUEUE_DIR: 'queue',
  HAR_TELEMETRY_SPOOL_DIR: 'spool',
};
const VARS = ['HAR_FACTORY_PROOF_BIN', 'HAR_PORTAL_URL', 'HAR_PORTAL_TOKEN', 'HAR_API_URL', 'HAR_KERNO_INGEST_URL', 'HAR_HQ_INGEST_URL'];
const ENV_KEYS = [...Object.keys(PATHS), ...VARS, 'HAR_CONTROL_DISABLED'];
const saved: Record<string, string | undefined> = {};
let tmp: string;
let a: string;
let b: string;
let sent: Array<{ host: string; key: string | null }>;
let stderr: jest.SpyInstance;
const fetchImpl = (async (url: unknown, init?: RequestInit) => {
  sent.push({ host: new URL(String(url)).host, key: new Headers(init?.headers).get('authorization') });
  if (String(url).endsWith('/v2/capabilities')) {
    return new Response(JSON.stringify({ contractVersion: '2', signals: [], recordTypes: ['WorkUnit'], proofs: true, evidence: true }));
  }
  return new Response('{}');
}) as typeof fetch;

function repo(name: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`], { cwd: dir });
  return dir;
}

const url = (name: string) => `https://github.com/acme/${name}.git`;

function choose(name: string, org?: string) {
  return chooseHqRepositories([{ reference: { path: repo(name), url: url(name) }, scope: 'full' }], process.env, { ...(org ? { org } : {}), backfill: false });
}

function queueFor(destination: string, org: string, name: string): void {
  const [record] = ingestV2FixtureRecords();
  const consent = { identity: org, repoPath: path.join(tmp, name), repositoryUrl: url(name) };
  expect(enqueueIngest(destination, 'records', { records: [record] }, { consent })).toBe(true);
}

const depths = () => Object.fromEntries(summarizeIngestQueues().map((queue) => [queue.destination, queue.depth]));

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-env-token-')));
  for (const [key, name] of Object.entries(PATHS)) process.env[key] = path.join(tmp, name);
  process.env.HAR_CONTROL_DISABLED = 'true';
  a = portalConnectionKey(connectPortal({ portalUrl: A, workspaceId: 'org-a', token: 'key-a' }).record);
  b = portalConnectionKey(connectPortal({ portalUrl: B, workspaceId: 'org-b', token: 'key-b' }).record);
  sent = [];
  stderr = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  stderr.mockRestore();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('two destinations on two portals, HAR_PORTAL_TOKEN for portal B', () => {
  let destA: string;
  let destB: string;
  beforeEach(() => {
    destA = choose('one', a).destination.name;
    destB = choose('two', b).destination.name;
    // Choosing queued each repository's line list; only what follows matters here.
    fs.rmSync(process.env.HAR_INGEST_QUEUE_DIR!, { recursive: true, force: true });
    queueFor(destA, a, 'one');
    queueFor(destB, b, 'two');
    process.env.HAR_PORTAL_URL = `${B}/`;
    process.env.HAR_PORTAL_TOKEN = 'token-b';
  });

  it('sends the token to B only; A keeps its login', async () => {
    queueFor(destB, hqConnectionIdentity(process.env, { org: b })!, 'two');
    await drainIngestQueues({ fetchImpl, ignoreBackoff: true });
    expect(new Set(sent.map(({ host, key }) => `${host} ${key}`))).toEqual(
      new Set(['portal-a.example.com Bearer key-a', 'portal-b.example.com Bearer token-b']),
    );
    const otlp = readTelemetryDestinations().destinations.map((entry) => [new URL(entry.endpoint).host, entry.headers.Authorization]);
    expect(otlp).toEqual([
      ['portal-a.example.com', 'Bearer key-a'],
      ['portal-b.example.com', 'Bearer token-b'],
    ]);
  });

  it('keeps what was queued for the saved login, and the next run without it sends it', async () => {
    const run = await drainIngestQueues({ fetchImpl, destinations: [destB] });
    expect(run).toMatchObject({ sent: 0, dead: 0, pending: 1 });
    expect(depths()[destB]).toBe(1);

    delete process.env.HAR_PORTAL_TOKEN;
    expect(await drainIngestQueues({ fetchImpl, destinations: [destB] })).toMatchObject({ sent: 1, pending: 0 });
    expect(sent.every(({ key }) => key === 'Bearer key-b')).toBe(true);
  });

  it('keeps a spooled trace of the saved login too', async () => {
    delete process.env.HAR_PORTAL_TOKEN;
    spoolOtlpPayload({ kind: 'destination', name: destB }, { resourceSpans: [] }, [], { consent: { identity: b, repositoryUrl: url('two') } });
    process.env.HAR_PORTAL_TOKEN = 'token-b';
    expect(await flushTelemetrySpool({ fetchImpl })).toMatchObject({ sent: 0, dropped: 0, pending: 1 });
    delete process.env.HAR_PORTAL_TOKEN;
    expect(await flushTelemetrySpool({ fetchImpl })).toMatchObject({ sent: 1 });
  });

  it('still deletes them after a logout or a removal', async () => {
    disconnectHq(b);
    expect(depths()[destB]).toBe(0);
    removeHqRepositories([{ path: path.join(tmp, 'one'), url: url('one') }]);
    expect(depths()[destA]).toBe(0);
    queueFor(destB, b, 'two');
    expect(await drainIngestQueues({ fetchImpl })).toMatchObject({ dead: 1, pending: 0 });
  });

  it('proof lookups go to the portal the repository goes to, with its key', () => {
    delete process.env.HAR_PORTAL_URL;
    expect(resolveKernoProofReceiver(path.join(tmp, 'one'))).toEqual({
      baseUrl: `${A}/ingest`,
      headers: { Authorization: 'Bearer key-a' },
    });
    // A repository that goes nowhere: the token's portal, as in CI.
    expect(resolveKernoProofReceiver(repo('none'))?.baseUrl).toBe('https://api.kerno.io/api/har/ingest');
  });

  it('status names the portal the token applies to', () => {
    expect(describeHqStatus()).toMatchObject({ envToken: true, envTokenPortal: B });
  });
});

it('a token alone never goes to a custom portal: says to set HAR_PORTAL_URL, and proof verify asks nobody', async () => {
  const name = choose('one', a).destination.name;
  disconnectHq();
  process.env.HAR_PORTAL_TOKEN = 'token';
  const receiver = resolveQueueReceiver(name);
  expect(receiver).toEqual({ error: expect.stringMatching(/a key for https:\/\/portal\.kerno\.io.*portal-a.*set HAR_PORTAL_URL/) });
  expect(stderr.mock.calls.flat().join('\n')).toContain('set HAR_PORTAL_URL');

  const dir = path.join(tmp, 'one');
  execFileSync('git', ['-c', 'user.name=h', '-c', 'user.email=h@t.local', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: dir });
  // The repository's fake git-factory: CI has no real one, and without one nothing is looked up.
  const bin = path.join(tmp, 'git-factory');
  const fake = path.join(__dirname, 'fixtures', 'factory-commits', 'fake-git-factory');
  fs.writeFileSync(bin, `#!/bin/sh\nFAKE_GIT_FACTORY_VERSION=0.4.1 FAKE_GIT_FACTORY_VERIFY_NOTES=1 exec "${fake}" "$@"\n`, { mode: 0o755 });
  process.env.HAR_FACTORY_PROOF_BIN = bin;
  const network = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('no network'));
  try {
    const result = await runProofVerify({ repoPath: dir, covers: { policy: 'har-verify-full' } });
    expect(result.kerno).toMatchObject({ status: 'unavailable', detail: expect.stringContaining('set HAR_PORTAL_URL') });
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
  }
  process.env.HAR_PORTAL_URL = A;
  expect(resolveQueueReceiver(name)).toMatchObject({ headers: { Authorization: 'Bearer token' } });
});

it('a CI job for the default portal is unchanged, whichever of its names it uses', () => {
  disconnectHq();
  process.env.HAR_PORTAL_TOKEN = 'ci';
  const { destination } = choose('one');
  expect(destination.baseUrl).toBe('https://api.kerno.io/api/har/ingest');
  expect(resolveHqToken(process.env, destination)).toBe('ci');
  process.env.HAR_PORTAL_URL = 'https://api.kerno.io';
  writeDestinations({ version: 2, destinations: [buildHqDestination({ baseUrl: destination.baseUrl!, org: 'https://portal.kerno.io#o1' })] });
  expect(resolveHqToken(process.env, { org: 'https://portal.kerno.io#o1', baseUrl: destination.baseUrl })).toBe('ci');
});
