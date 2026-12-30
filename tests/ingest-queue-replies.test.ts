import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  drainIngestQueues,
  enqueueIngest,
  resetIngestReceiver,
  summarizeIngestQueues,
  type IngestReceiver,
} from '../src/core/ingest-queue';
import { INGEST_V2_FIXTURE_ENVELOPE, ingestV2FixtureRecords } from '../packages/schemas/src/ingest-v2-fixtures';

/** #861: only an ingest reply is a receipt; a web page answered with 200 is not. */

const HTML = '<!doctype html><html><body>Sign in</body></html>';
const receiver: IngestReceiver = { name: 'r', baseUrl: 'https://portal.example.com/ingest', headers: { Authorization: 'Bearer k' } };
const CAPABILITIES = JSON.stringify({ contractVersion: '2', signals: [], recordTypes: ['WorkUnit'], proofs: true, evidence: true });
let tmp: string;
let calls: string[];
const savedDir = process.env.HAR_INGEST_QUEUE_DIR;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'har-replies-'));
  process.env.HAR_INGEST_QUEUE_DIR = tmp;
  calls = [];
});
afterEach(() => {
  if (savedDir === undefined) delete process.env.HAR_INGEST_QUEUE_DIR;
  else process.env.HAR_INGEST_QUEUE_DIR = savedDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A receiver with a capabilities document whose writes answer `write()`. */
function drain(write: (url: string) => Response, capabilities: () => Response = () => new Response(CAPABILITIES)) {
  const fetchImpl = (async (url: unknown) => {
    calls.push(String(url).replace(receiver.baseUrl, ''));
    return String(url).endsWith('/v2/capabilities') ? capabilities() : write(String(url));
  }) as typeof fetch;
  return drainIngestQueues({ fetchImpl, resolveReceiver: () => receiver, ignoreBackoff: true });
}

const queue = {
  records: () => enqueueIngest('r', 'records', { records: ingestV2FixtureRecords().slice(0, 1) }),
  proofs: () => enqueueIngest('r', 'proofs', { envelopes: [INGEST_V2_FIXTURE_ENVELOPE] }),
};
const summary = () => summarizeIngestQueues()[0];

describe.each(['records', 'proofs'] as const)('a 2xx reply to v2/%s', (kind) => {
  beforeEach(() => void queue[kind]());

  it.each([
    ['HTML', HTML],
    ['text', 'OK'],
    ['a JSON list', '[]'],
    ['results that is no list', '{"results":"yes"}'],
  ])('keeps the entry on %s', async (_name, body) => {
    expect(await drain(() => new Response(body))).toMatchObject({ sent: 0, retried: 1, dead: 0 });
    expect(summary()).toMatchObject({ depth: 1, lastError: 'answered HTTP 200 without an ingest v2 reply' });
    expect(summary().lastSuccessAt).toBeUndefined();
  });

  it.each([
    ['a 204', null, 204],
    ['an empty 200', '', 200],
    ['{}', '{}', 200],
    ['results', '{"results":[{"type":"Later","key":"k","status":"created","extra":1}],"more":true}', 200],
  ])('takes %s as success', async (_name, body, status) => {
    expect(await drain(() => new Response(body, { status }))).toMatchObject({ sent: 1, retried: 0 });
    expect(summary()).toMatchObject({ depth: 0, lastSuccessAt: expect.any(Number) });
  });

  it.each([
    [302, 'https://login.example.com/'],
    [307, 'https://login.example.com/'],
    [302, '/login'],
  ])('does not take a %i to %s as success', async (status, location) => {
    expect(await drain(() => new Response(null, { status, headers: { location } }))).toMatchObject({ sent: 0, retried: 1 });
    expect(summary().lastError).toBe(`redirected (HTTP ${status}), not followed`);
    expect(calls).toEqual(['/v2/capabilities', `/v2/${kind}`]);
  });

  it('follows a 308 on the same origin', async () => {
    const reply = (url: string) =>
      url.endsWith('/moved') ? new Response('{}') : new Response(null, { status: 308, headers: { location: '/ingest/moved' } });
    expect(await drain(reply)).toMatchObject({ sent: 1 });
  });
});

describe('a destination that never took anything', () => {
  it('gets nothing until it shows a capabilities document, and is asked once', async () => {
    queue.records();
    queue.proofs();
    expect(await drain(() => new Response('{}'), () => new Response(HTML))).toMatchObject({ sent: 0, retried: 1, pending: 1 });
    expect(calls).toEqual(['/v2/capabilities']);
    expect(summary().lastError).toMatch(/^capabilities: answered GET v2\/capabilities without/);

    calls = [];
    expect(await drain(() => new Response('{}'))).toMatchObject({ sent: 2 });
    expect(calls).toEqual(['/v2/capabilities', '/v2/records', '/v2/proofs']);

    calls = [];
    queue.records();
    await drain(() => new Response('{}'));
    expect(calls).toEqual(['/v2/records']);
  });

  it('is a new receiver again once its address changed: asked first, without waiting for the backoff', async () => {
    queue.records();
    await drain(() => new Response('{}'));
    queue.proofs();
    await drain(() => new Response('', { status: 503 }));
    resetIngestReceiver('r');
    expect(summary()).toMatchObject({ depth: 1 });
    expect(summary().lastSuccessAt).toBeUndefined();
    expect(summary().lastError).toBeUndefined();
    expect(summary().nextAttemptAt).toBeLessThanOrEqual(Date.now());
  });
});
