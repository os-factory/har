import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import yargs from 'yargs';
import { kernoCommand } from '../src/cli/commands/kerno';
import { chooseHqRepositories } from '../src/core/hq-repositories';
import { enqueueIngest, drainIngestQueues, summarizeIngestQueues } from '../src/core/ingest-queue';
import { connectPortal, portalConnectionKey } from '../src/core/portal-targets';
import { checkUploads } from '../src/core/upload-check';
import { ingestV2FixtureRecords } from '../packages/schemas/src/ingest-v2-fixtures';

/** #860: the commands that set up a portal say when uploads to it fail. */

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
const KEY = 'sk-secret-key';
const CAPABILITIES = JSON.stringify({ contractVersion: '2', signals: [], recordTypes: ['WorkUnit'], proofs: true, evidence: true });
let tmp: string;
let base: string;
let servers: http.Server[];
let requests: string[];
/** The status of each route; 200 answers what a receiver would. */
let status: { capabilities: number; records: number };

const realFetch = global.fetch;
/** Node's fetch throws errors of another realm under Jest, where `instanceof Error` is false. */
const sameRealmFetch = (async (...args: Parameters<typeof fetch>) =>
  realFetch(...args).catch((err: Error) => {
    throw Object.assign(new Error(err.message), { name: err.name, cause: err.cause });
  })) as typeof fetch;

async function serve(): Promise<string> {
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume().on('end', () => {
      const capabilities = req.url!.endsWith('/v2/capabilities');
      const code = capabilities ? status.capabilities : status.records;
      // 0: never answers.
      if (code !== 0) res.writeHead(code).end(code === 200 ? (capabilities ? CAPABILITIES : '{}') : '');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-upload-check-')));
  for (const [key, name] of Object.entries(PATHS)) process.env[key] = path.join(tmp, name);
  process.env.HAR_CONTROL_DISABLED = 'true';
  global.fetch = sameRealmFetch;
  servers = [];
  requests = [];
  status = { capabilities: 200, records: 200 };
  base = await serve();
});
afterEach(() => {
  global.fetch = realFetch;
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const login = (org: string, ingestBaseUrl = `${base}/ingest`) =>
  portalConnectionKey(connectPortal({ portalUrl: `https://${org}.example.com`, ingestBaseUrl, workspaceId: org, token: KEY }).record);

function makeRepo(name: string): void {
  const dir = path.join(tmp, name);
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`], { cwd: dir });
}

function choose(org: string, name: string, records = 0) {
  const { destination } = chooseHqRepositories([{ reference: { path: path.join(tmp, name) }, scope: 'usage' }], process.env, { org, backfill: false });
  for (let index = 0; index < records; index += 1) {
    const body = { records: ingestV2FixtureRecords().slice(index, index + 1) };
    enqueueIngest(destination.name, 'records', body, { consent: { identity: org, repoPath: path.join(tmp, name) } });
  }
  return destination;
}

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
  expect(stdout + stderr).not.toContain(KEY);
  return { stdout, stderr, code };
}

describe('a portal whose upload address answers 404', () => {
  beforeEach(() => void (status.capabilities = 404));
  const warning = () => `Saved, but ${base}/ingest does not accept uploads (HTTP 404).`;

  it('repos add says so with what waits, instead of confirming, and exits 0', async () => {
    login('a');
    makeRepo('app');
    const out = await har('repos', 'add', path.join(tmp, 'app'), '--scope', 'usage');
    expect(out.code).toBeUndefined();
    expect(out.stderr).toContain(warning());
    expect(out.stderr).toMatch(/\d+ uploads? (is|are) waiting\. Check with: har env doctor/);
    expect(out.stderr).not.toContain('receives');
    // The records themselves were never sent there.
    expect(requests).toEqual(['GET /ingest/v2/capabilities']);
  });

  it('repos add --json and repos move --json have the check and its error', async () => {
    login('a');
    login('b');
    makeRepo('app');
    const failing = { uploads: { status: 'failing', error: 'HTTP 404', ingestBaseUrl: `${base}/ingest` } };
    const app = path.join(tmp, 'app');
    expect(JSON.parse((await har('repos', 'add', app, '--scope', 'usage', '--org', 'a', '--json')).stdout)).toMatchObject(failing);
    expect(JSON.parse((await har('repos', 'move', app, '--org', 'b', '--json')).stdout)).toMatchObject(failing);
    expect((await har('repos', 'move', app, '--org', 'a')).stderr).toContain(warning());
  });

  it('status shows it for that org only, from what is saved: no request', async () => {
    const failing = choose(login('a'), 'one', 1);
    await checkUploads(failing);
    status.capabilities = 200;
    await checkUploads(choose(login('b', `${await serve()}/ingest`), 'two', 1));
    requests = [];
    const text = (await har('status')).stderr;
    expect(text.match(/uploads fail/g)).toHaveLength(1);
    expect(text).toMatch(/uploads fail \(HTTP 404\): nothing sent yet, \d uploads? waiting/);
    const { orgs } = JSON.parse((await har('status', '--json')).stdout) as { orgs: Array<{ uploads: unknown }> };
    expect(orgs.map((org) => org.uploads)).toEqual([
      { waiting: expect.any(Number), lastSuccessAt: null, lastErrorAt: expect.any(Number), lastError: 'HTTP 404' },
      { waiting: expect.any(Number), lastSuccessAt: expect.any(Number), lastErrorAt: null, lastError: null },
    ]);
    expect(requests).toEqual([]);
  });
});

it('confirms, and says what was sent, when uploads go through', async () => {
  login('a');
  makeRepo('app');
  choose('https://a.example.com#a', 'app', 2);
  const out = await har('repos', 'add', path.join(tmp, 'app'), '--scope', 'usage');
  expect(out.stderr).toMatch(/receives .*app/);
  expect(out.stderr).toContain('Uploads: 2 sent.');
  expect(out.stderr).not.toContain('Saved, but');
});

it('names an address nobody answers at, and a refused key', async () => {
  const closed = await serve();
  await new Promise((resolve) => servers.pop()!.close(resolve));
  const gone = choose(login('a', `${closed}/ingest`), 'one', 1);
  expect(await checkUploads(gone)).toMatchObject({ status: 'failing', sent: 0, error: 'not reachable (ECONNREFUSED)' });
  status.capabilities = 401;
  makeRepo('two');
  login('b');
  const out = await har('repos', 'add', path.join(tmp, 'two'), '--scope', 'usage', '--org', 'b');
  expect(out.stderr).toMatch(/Saved, but uploads fail\. .*Log in again: har kerno connect --portal https:\/\/b\.example\.com --org b/);
});

it('reports a server error on the uploads themselves', async () => {
  status.records = 500;
  expect(await checkUploads(choose(login('a'), 'one', 2))).toMatchObject({ status: 'failing', sent: 0, error: 'HTTP 500' });
});

it('an upload the time budget cuts off is late, not failing', async () => {
  const destination = choose(login('a'), 'one', 1);
  status.records = 0;
  const drained = await drainIngestQueues({ destinations: [destination.name], budgetMs: 300, ignoreBackoff: true });
  expect(drained.sent).toBe(0);
  const [queue] = summarizeIngestQueues();
  expect(queue.depth).toBeGreaterThan(0);
  expect(queue.lastError).toBeUndefined();
  expect((await har('status')).stderr).not.toContain('uploads fail');
  expect(await checkUploads(destination)).toMatchObject({ status: 'sending', sent: 0, waiting: expect.any(Number) });
}, 15_000);
