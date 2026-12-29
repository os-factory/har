import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  EVIDENCE_REFUSED_TTL_MS,
  checkReceiverCapabilities,
  drainIngestQueues,
  enqueueIngest,
  summarizeIngestQueues,
  type IngestReceiver,
} from '../src/core/ingest-queue';
import { publishIngest } from '../src/core/ingest-publish';
import { pruneHqOutbox, purgeHqOutbox } from '../src/core/hq-outbox';
import { alignHqDestinationAfterLogin, removeHqRepositories } from '../src/core/hq-repositories';
import { connectPortal, disconnectPortal } from '../src/core/portal-targets';
import {
  buildHqDestination,
  buildMissionControlDestination,
  hqConnectionIdentity,
  writeDestinations,
} from '../src/core/telemetry-destinations';
import { flushTelemetrySpool, spoolOtlpPayload, summarizeTelemetrySpool } from '../src/core/telemetry-spool';
import { ingestV2FixtureRecords } from '../packages/schemas/src/ingest-v2-fixtures';
import type { HarDestination } from '../src/harness/schema';
import { writeTelemetryLevel } from '../src/core/telemetry-config';
import { deliverVerificationTrace } from '../src/core/verification-spans';

const HQ = 'http://hq.test/ingest';
const MC = 'http://mc.test:3847';
const REPO_URL = 'https://example.test/acme/app.git';

const ENV_KEYS = [
  'HAR_TELEMETRY_CONFIG_PATH',
  'HAR_CONTROL_DISABLED',
  'HAR_CONTROL_API_URL',
  'HAR_OTEL_HOOKS_HOME',
  'HAR_DESTINATIONS_DIR',
  'HAR_INGEST_QUEUE_DIR',
  'HAR_TELEMETRY_SPOOL_DIR',
  'HAR_PORTAL_URL',
  'HAR_PORTAL_TOKEN',
  'HAR_PORTAL_TARGETS_PATH',
  'HAR_CREDENTIALS_PATH',
  'HAR_SESSIONS_DIR',
] as const;

interface Call {
  method: string;
  url: string;
}

/** A receiver that answers per path: `status(url, method)` returns the HTTP status (default 200). */
function fakeFetch(status: (url: string, method: string) => number = () => 200) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url });
    const code = status(url, method);
    if (code === 200 && url.endsWith('/v2/evidence/missing')) {
      const { digests } = JSON.parse(String(init?.body)) as { digests: string[] };
      return new Response(JSON.stringify({ missing: digests.map((sha256) => ({ sha256, uploadUrl: `v2/evidence/${sha256}` })) }), {
        status: 200,
      });
    }
    if (code === 200 && url.endsWith('/v2/capabilities')) {
      return new Response(
        JSON.stringify({ contractVersion: '2', signals: ['traces'], recordTypes: ['WorkUnit'], proofs: true, evidence: false }),
        { status: 200 },
      );
    }
    return new Response(code === 204 ? null : '{}', { status: code });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('ingest queue: evidence a receiver cannot store, and Kerno consent at send time', () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let evidenceFile: string;
  let evidence: { sha256: string; size: number; mediaType: string };

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-consent-')));
    process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmp, 'telemetry.json');
    process.env.HAR_CONTROL_DISABLED = 'false';
    process.env.HAR_CONTROL_API_URL = MC;
    process.env.HAR_OTEL_HOOKS_HOME = path.join(tmp, 'otel-hooks');
    process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
    process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
    process.env.HAR_TELEMETRY_SPOOL_DIR = path.join(tmp, 'spool');
    process.env.HAR_PORTAL_TARGETS_PATH = path.join(tmp, 'portal-targets.json');
    process.env.HAR_CREDENTIALS_PATH = path.join(tmp, 'credentials.json');
    process.env.HAR_SESSIONS_DIR = path.join(tmp, 'sessions');
    process.env.HAR_PORTAL_URL = 'http://hq.test';
    process.env.HAR_PORTAL_TOKEN = 'org-a-key';
    const bytes = Buffer.from('[har] stage log\n');
    evidenceFile = path.join(tmp, 'stage.log');
    fs.writeFileSync(evidenceFile, bytes);
    evidence = { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, mediaType: 'text/plain' };
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const hqFor = (repoPath: string): HarDestination => ({
    ...buildHqDestination({ baseUrl: HQ }),
    signals: ['traces'],
    repositories: [{ path: repoPath, url: REPO_URL, scope: 'full', content: 'raw' }],
  });
  const plainReceiver: IngestReceiver = { name: 'mission-control', baseUrl: `${MC}/api`, headers: {} };
  const later = (ms = 60 * 60_000) => () => Date.now() + ms;
  const queueEvidence = (name = 'mission-control') =>
    enqueueIngest(name, 'evidence', { files: [evidence] }, { sources: new Map([[evidence.sha256, evidenceFile]]) });
  const queueRecords = (name = 'mission-control') =>
    enqueueIngest(name, 'records', { records: ingestV2FixtureRecords().slice(0, 1) });

  describe('finding 1: evidence 501 never blocks what is queued after it', () => {
    it('[evidence(501), record(200)]: the record is delivered, the evidence is dead-lettered, not retried', async () => {
      const receiver = fakeFetch((url) => (url.includes('/v2/evidence') ? 501 : 200));
      expect(queueEvidence()).toBe(true);
      expect(queueRecords()).toBe(true);

      const drained = await drainIngestQueues({ fetchImpl: receiver.fetchImpl, resolveReceiver: () => plainReceiver });
      expect(drained).toMatchObject({ sent: 1, retried: 0, dead: 1, pending: 0 });
      expect(receiver.calls.map((call) => call.url.slice(MC.length))).toEqual([
        '/api/v2/capabilities',
        '/api/v2/evidence/missing',
        '/api/v2/records',
      ]);
      const summary = summarizeIngestQueues()[0];
      expect(summary).toMatchObject({ depth: 0, dead: 1 });
      expect(summary.lastError).toContain('stores no evidence');
      // The blob is not kept for a receiver that will not take it.
      expect(fs.readdirSync(path.join(tmp, 'queue', 'mission-control', 'blobs'))).toEqual([]);

      // For an hour, evidence for that receiver is neither queued nor sent.
      expect(queueEvidence()).toBe(false);
      const again = await drainIngestQueues({ fetchImpl: receiver.fetchImpl, resolveReceiver: () => plainReceiver });
      expect(again).toMatchObject({ sent: 0, dead: 0, pending: 0 });
      expect(receiver.calls).toHaveLength(3);
    });

    it('a 501 on the upload (PUT) is the same: dead-lettered, later records still go', async () => {
      const receiver = fakeFetch((url, method) => (method === 'PUT' ? 501 : 200));
      queueEvidence();
      queueRecords();
      const drained = await drainIngestQueues({ fetchImpl: receiver.fetchImpl, resolveReceiver: () => plainReceiver });
      expect(drained).toMatchObject({ sent: 1, dead: 1, pending: 0 });
      expect(receiver.calls.at(-1)?.url).toBe(`${MC}/api/v2/records`);
    });

    it('evidence is tried again once the hour is over', async () => {
      const receiver = fakeFetch((url) => (url.includes('/v2/evidence') ? 501 : 200));
      queueEvidence();
      await drainIngestQueues({ fetchImpl: receiver.fetchImpl, resolveReceiver: () => plainReceiver });
      expect(enqueueIngest('mission-control', 'evidence', { files: [evidence] }, {
        sources: new Map([[evidence.sha256, evidenceFile]]),
        now: later(EVIDENCE_REFUSED_TTL_MS + 1),
      })).toBe(true);
    });

    it('capabilities.evidence false (doctor) skips evidence without a request; records still go', async () => {
      queueEvidence();
      queueRecords();
      const receiver = fakeFetch();
      const check = await checkReceiverCapabilities(plainReceiver, { fetchImpl: receiver.fetchImpl });
      expect(check.capabilities?.evidence).toBe(false);
      const drained = await drainIngestQueues({ fetchImpl: receiver.fetchImpl, resolveReceiver: () => plainReceiver });
      expect(drained).toMatchObject({ sent: 1, dead: 1, pending: 0 });
      expect(receiver.calls.map((call) => call.url.slice(MC.length))).toEqual(['/api/v2/capabilities', '/api/v2/records']);
      expect(queueEvidence()).toBe(false);
    });

    it('404/405 on records still mean "no ingest v2 yet": retried, queue kept in order', async () => {
      for (const status of [404, 405]) {
        fs.rmSync(path.join(tmp, 'queue'), { recursive: true, force: true });
        const receiver = fakeFetch(() => status);
        queueRecords();
        enqueueIngest('mission-control', 'records', { records: ingestV2FixtureRecords().slice(1, 2) });
        const drained = await drainIngestQueues({ fetchImpl: receiver.fetchImpl, resolveReceiver: () => plainReceiver });
        expect(drained).toMatchObject({ sent: 0, retried: 1, dead: 0, pending: 1 });
        expect(summarizeIngestQueues()[0].depth).toBe(2);
      }
    });
  });

  describe('finding 2: Kerno data is sent only with the consent it was queued under', () => {
    const records = () => ({ records: ingestV2FixtureRecords().slice(0, 2) });
    const hqCalls = (calls: Call[]) => calls.filter((call) => call.url.startsWith(HQ));
    const queueForHq = async () => {
      const destinations = [hqFor(tmp)];
      writeDestinations({ version: 2, destinations });
      const result = await publishIngest(records(), { destinations, repoPath: tmp, drain: false });
      return result.queued;
    };

    it('binds each Kerno entry to the login and repository, never the key', async () => {
      expect(await queueForHq()).toEqual(['hq']);
      const dir = path.join(tmp, 'queue', 'hq');
      const [name] = fs.readdirSync(dir).filter((file) => file.endsWith('.json'));
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      expect(JSON.parse(text).consent).toEqual({ identity: hqConnectionIdentity(), repoPath: tmp });
      expect(text).not.toContain('org-a-key');
    });

    it('queues nothing for Kerno while logged out (Mission Control still gets it)', async () => {
      delete process.env.HAR_PORTAL_TOKEN;
      const destinations = [buildMissionControlDestination(), hqFor(tmp)];
      writeDestinations({ version: 2, destinations });
      const result = await publishIngest(records(), { destinations, repoPath: tmp, drain: false });
      expect(result.queued).toEqual(['mission-control']);
      expect(fs.existsSync(path.join(tmp, 'queue', 'hq'))).toBe(false);
    });

    it('sends while the login is unchanged', async () => {
      await queueForHq();
      const receiver = fakeFetch();
      const drained = await drainIngestQueues({ fetchImpl: receiver.fetchImpl });
      expect(drained).toMatchObject({ sent: 1, dead: 0 });
      expect(hqCalls(receiver.calls).map((call) => call.method)).toEqual(['GET', 'POST']);
    });

    it('deletes, unsent, what was queued for another login', async () => {
      await queueForHq();
      process.env.HAR_PORTAL_TOKEN = 'org-b-key';
      const receiver = fakeFetch();
      const drained = await drainIngestQueues({ fetchImpl: receiver.fetchImpl });
      expect(drained).toMatchObject({ sent: 0, dead: 1, pending: 0 });
      expect(hqCalls(receiver.calls)).toHaveLength(0);
      // Deleted, not kept in dead/ either.
      expect(summarizeIngestQueues().find((q) => q.destination === 'hq')).toMatchObject({ depth: 0, dead: 0 });
    });

    it('deletes, unsent, what was queued for a repository no longer listed', async () => {
      await queueForHq();
      writeDestinations({ version: 2, destinations: [{ ...hqFor(tmp), repositories: [{ path: tmp, url: REPO_URL, scope: 'off' }] }] });
      const receiver = fakeFetch();
      const drained = await drainIngestQueues({ fetchImpl: receiver.fetchImpl });
      expect(drained).toMatchObject({ sent: 0, dead: 1 });
      expect(hqCalls(receiver.calls)).toHaveLength(0);
    });

    describe('a repository lowered to the usage scope (evidence only at outline and full)', () => {
      const queueRecordsAndEvidence = async () => {
        const destinations = [hqFor(tmp)];
        writeDestinations({ version: 2, destinations });
        const result = await publishIngest(
          { ...records(), evidence: { files: [evidence], sources: new Map([[evidence.sha256, evidenceFile]]) } },
          { destinations, repoPath: tmp, drain: false },
        );
        expect(result.queued).toEqual(['hq']);
        expect(summarizeIngestQueues().find((q) => q.destination === 'hq')?.depth).toBe(2);
        writeDestinations({ version: 2, destinations: [{ ...hqFor(tmp), repositories: [{ path: tmp, url: REPO_URL, scope: 'usage' }] }] });
      };
      const queuedKinds = () => {
        const dir = path.join(tmp, 'queue', 'hq');
        return fs
          .readdirSync(dir)
          .filter((file) => file.endsWith('.json') && file !== 'state.json')
          .map((file) => (JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as { kind: string }).kind);
      };

      it('pruneHqOutbox drops the queued evidence and keeps the records', async () => {
        await queueRecordsAndEvidence();
        expect(pruneHqOutbox()).toEqual({ queued: 1, spooled: 0 });
        expect(queuedKinds()).toEqual(['records']);
      });

      it('the drain deletes the evidence unsent and still sends the records', async () => {
        await queueRecordsAndEvidence();
        const receiver = fakeFetch();
        const drained = await drainIngestQueues({ fetchImpl: receiver.fetchImpl });
        expect(drained).toMatchObject({ sent: 1, dead: 1, pending: 0 });
        const urls = hqCalls(receiver.calls).map((call) => call.url.slice(HQ.length));
        expect(urls).toEqual(['/v2/capabilities', '/v2/records']);
      });

      it('nothing new is queued as evidence for it', async () => {
        const destination: HarDestination = { ...hqFor(tmp), repositories: [{ path: tmp, url: REPO_URL, scope: 'usage' }] };
        writeDestinations({ version: 2, destinations: [destination] });
        await publishIngest(
          { ...records(), evidence: { files: [evidence], sources: new Map([[evidence.sha256, evidenceFile]]) } },
          { destinations: [destination], repoPath: tmp, drain: false },
        );
        expect(queuedKinds()).toEqual(['records']);
      });
    });

    it('does not send a Kerno entry queued without a binding (older CLI)', async () => {
      writeDestinations({ version: 2, destinations: [hqFor(tmp)] });
      enqueueIngest('hq', 'records', records());
      const receiver = fakeFetch();
      const drained = await drainIngestQueues({ fetchImpl: receiver.fetchImpl });
      expect(drained).toMatchObject({ sent: 0, dead: 1 });
      expect(hqCalls(receiver.calls)).toHaveLength(0);
    });

    it('the identity is the org a destination is bound to, stable across token refresh', () => {
      delete process.env.HAR_PORTAL_TOKEN;
      const orgA = { org: 'http://hq.test#org-a' };
      const orgB = { org: 'http://hq.test#org-b' };
      expect(hqConnectionIdentity()).toBeUndefined();
      connectPortal({ portalUrl: 'http://hq.test', workspaceId: 'org-a', token: 't1' });
      // One login: a destination bound to no org (written by an earlier CLI) sends with it.
      expect(hqConnectionIdentity()).toBe(orgA.org);
      expect(hqConnectionIdentity(process.env, orgA)).toBe(orgA.org);
      connectPortal({ portalUrl: 'http://hq.test', workspaceId: 'org-a', token: 't2' });
      expect(hqConnectionIdentity(process.env, orgA)).toBe(orgA.org);
      // A second org is added next to the first, never in its place.
      connectPortal({ portalUrl: 'http://hq.test', workspaceId: 'org-b', token: 't3' });
      expect(hqConnectionIdentity(process.env, orgA)).toBe(orgA.org);
      expect(hqConnectionIdentity(process.env, orgB)).toBe(orgB.org);
      // Bound to no org while two are logged in: no login, nothing sent.
      expect(hqConnectionIdentity()).toBeUndefined();
      disconnectPortal(orgA.org);
      expect(hqConnectionIdentity(process.env, orgA)).toBeUndefined();
      expect(hqConnectionIdentity(process.env, orgB)).toBe(orgB.org);
      disconnectPortal();
      expect(hqConnectionIdentity(process.env, orgB)).toBeUndefined();
    });

    describe('purge', () => {
      const spoolHqCopy = (consent?: { identity: string; repositoryUrl?: string }) =>
        spoolOtlpPayload({ kind: 'destination', name: 'hq' }, { resourceSpans: [] }, [], consent ? { consent } : {});

      it('on disconnect: every Kerno queue entry and spool copy goes; Mission Control keeps its own', async () => {
        await queueForHq();
        enqueueIngest('mission-control', 'records', records());
        spoolHqCopy({ identity: hqConnectionIdentity() as string, repositoryUrl: REPO_URL });
        spoolOtlpPayload({ kind: 'control' }, { resourceSpans: [] }, []);

        const purged = purgeHqOutbox();
        expect(purged).toEqual({ queued: 1, spooled: 1 });
        const queues = summarizeIngestQueues();
        expect(queues.find((q) => q.destination === 'hq')?.depth).toBe(0);
        expect(queues.find((q) => q.destination === 'mission-control')?.depth).toBe(1);
        expect(summarizeTelemetrySpool().map((s) => s.receiver)).toEqual(['mission-control']);
      });

      it('on logging out of one org: its queue and spool go, the other org keeps its own', async () => {
        delete process.env.HAR_PORTAL_TOKEN;
        connectPortal({ portalUrl: 'http://hq.test', workspaceId: 'org-a', token: 'key-a' });
        connectPortal({ portalUrl: 'http://hq.test', workspaceId: 'org-b', token: 'key-b' });
        const other = fs.mkdtempSync(path.join(tmp, 'other-'));
        const orgA: HarDestination = { ...hqFor(tmp), org: 'http://hq.test#org-a' };
        const orgB: HarDestination = {
          ...hqFor(other),
          name: 'kerno-b',
          org: 'http://hq.test#org-b',
          repositories: [{ path: other, scope: 'usage' }],
        };
        writeDestinations({ version: 2, destinations: [orgA, orgB] });
        await publishIngest(records(), { destinations: [orgA], repoPath: tmp, drain: false });
        await publishIngest(records(), { destinations: [orgB], repoPath: other, drain: false });
        spoolHqCopy({ identity: 'http://hq.test#org-a', repositoryUrl: REPO_URL });
        const depth = (name: string) => summarizeIngestQueues().find((q) => q.destination === name)?.depth;
        expect([depth('hq'), depth('kerno-b')]).toEqual([1, 1]);

        expect(purgeHqOutbox(process.env, { org: 'http://hq.test#org-a' })).toEqual({ queued: 1, spooled: 1 });
        expect([depth('hq'), depth('kerno-b')]).toEqual([0, 1]);
      });

      it('not on a login to an org already logged in', async () => {
        await queueForHq();
        alignHqDestinationAfterLogin({ org: 'http://hq.test#org-a' });
        expect(summarizeIngestQueues().find((q) => q.destination === 'hq')?.depth).toBe(1);
      });

      it('on har kerno repos remove: that repository only', async () => {
        const other = fs.mkdtempSync(path.join(tmp, 'other-'));
        const destination: HarDestination = {
          ...hqFor(tmp),
          repositories: [
            { path: tmp, url: REPO_URL, scope: 'full', content: 'raw' },
            { path: other, url: 'https://example.test/acme/other.git', scope: 'usage' },
          ],
        };
        writeDestinations({ version: 2, destinations: [destination] });
        await publishIngest(records(), { destinations: [destination], repoPath: tmp, drain: false });
        await publishIngest({ records: ingestV2FixtureRecords().slice(2, 3) }, { destinations: [destination], repoPath: other, drain: false });
        const identity = hqConnectionIdentity() as string;
        spoolHqCopy({ identity, repositoryUrl: REPO_URL });
        spoolHqCopy({ identity, repositoryUrl: 'https://example.test/acme/other.git' });
        expect(summarizeIngestQueues().find((q) => q.destination === 'hq')?.depth).toBe(2);

        expect(removeHqRepositories([{ path: tmp }])).toHaveLength(1);
        const dir = path.join(tmp, 'queue', 'hq');
        const left = fs.readdirSync(dir).filter((file) => file.endsWith('.json') && file !== 'state.json');
        expect(left).toHaveLength(1);
        expect(JSON.parse(fs.readFileSync(path.join(dir, left[0]), 'utf8')).consent.repoPath).toBe(other);
        expect(summarizeTelemetrySpool().find((s) => s.receiver === 'hq')?.batches).toBe(1);
        // Idempotent.
        expect(pruneHqOutbox()).toEqual({ queued: 0, spooled: 0 });
      });
    });

    describe('OTLP spool', () => {
      const flush = (fetchImpl: typeof fetch) => flushTelemetrySpool({ fetchImpl, now: later() });

      beforeEach(() => writeDestinations({ version: 2, destinations: [hqFor(tmp)] }));

      it('sends a Kerno copy for the login and repository it was spooled for', async () => {
        spoolOtlpPayload({ kind: 'destination', name: 'hq' }, { resourceSpans: [] }, [], {
          consent: { identity: hqConnectionIdentity() as string, repositoryUrl: REPO_URL },
        });
        const receiver = fakeFetch();
        expect(await flush(receiver.fetchImpl)).toMatchObject({ sent: 1, dropped: 0 });
        expect(receiver.calls[0].url).toBe(`${HQ}/otel/v1/traces`);
      });

      it('a verification trace Kerno did not take is spooled bound to the login and its repository', async () => {
        writeTelemetryLevel('full');
        const down = (async () => {
          throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        }) as typeof fetch;
        const delivery = await deliverVerificationTrace(
          () => ({
            id: '11111111-2222-4333-8444-555555555555',
            full: true,
            verification: { status: 'pass', agent_id: 5, total_ms: 10, stages: [{ name: 'build', pass: true, ms: 10 }] },
            startedAtMs: Date.now() - 1000,
            finishedAtMs: Date.now(),
            treeHash: 'a'.repeat(40),
            repositoryUrl: REPO_URL,
            checkoutPath: tmp,
          }),
          { fetchImpl: down, controlApiUrl: false },
        );
        expect(delivery.delivery?.spooled ?? 0).toBe(1);
        const dir = path.join(tmp, 'spool');
        const [name] = fs.readdirSync(dir).filter((file) => file.endsWith('.json'));
        const entry = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        expect(entry.consent).toEqual({ identity: hqConnectionIdentity(), repositoryUrl: REPO_URL });
        expect(JSON.stringify(entry)).not.toContain('org-a-key');
      });

      it('drops, unsent, a copy for another login, an unbound copy, or a repository no longer sent', async () => {
        spoolOtlpPayload({ kind: 'destination', name: 'hq' }, { resourceSpans: [] }, [], {
          consent: { identity: hqConnectionIdentity() as string, repositoryUrl: REPO_URL },
        });
        spoolOtlpPayload({ kind: 'destination', name: 'hq' }, { resourceSpans: [] }, []);
        spoolOtlpPayload({ kind: 'destination', name: 'hq' }, { resourceSpans: [] }, [], {
          consent: { identity: hqConnectionIdentity() as string, repositoryUrl: 'https://example.test/acme/unlisted.git' },
        });
        process.env.HAR_PORTAL_TOKEN = 'org-b-key';
        const receiver = fakeFetch();
        expect(await flush(receiver.fetchImpl)).toMatchObject({ sent: 0, dropped: 3 });
        expect(receiver.calls).toHaveLength(0);
      });
    });
  });
});
