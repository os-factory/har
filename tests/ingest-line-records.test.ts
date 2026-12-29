import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The gate's stages are not what is under test: what `har pipeline gate` sends is.
jest.mock('../src/core/stage-run', () => ({ runStage: jest.fn() }));

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { addLine, requireLine, runLineGate, unrequireLine } from '../src/core/lines';
import { runStage } from '../src/core/stage-run';
import {
  INGEST_QUEUE_MAX_AGE_MS,
  drainIngestQueues,
  readIngestQueueState,
  resolveQueueReceiver,
  summarizeIngestQueues,
} from '../src/core/ingest-queue';
import { buildFactoryRunRecords, publishFactoryRun, publishIngest, queueFactoryLines } from '../src/core/ingest-publish';
import { chooseHqRepositories } from '../src/core/hq-repositories';
import { handleTelemetryFlush } from '../src/cli/commands/telemetry-destination';
import {
  buildHqDestination,
  buildMissionControlDestination,
  writeDestinations,
} from '../src/core/telemetry-destinations';
import { writeTelemetryLevel } from '../src/core/telemetry-config';
import { ingestV2FixtureRecords } from '../packages/schemas/src/ingest-v2-fixtures';
import {
  IngestV2CapabilitiesSchema,
  IngestV2ExtensionRecordSchema,
  IngestV2RecordSchema,
  type DestinationRepositoryScope,
  type HarDestination,
  type ValidationRecord,
} from '../src/harness/schema';

const runStageMock = runStage as jest.Mock;

const HQ = 'http://hq.test/ingest';
const MC = 'http://mc.test:3847';
const REPO_URL = 'https://github.com/acme/app.git';
const ENV_KEYS = [
  'HAR_TELEMETRY',
  'HAR_TELEMETRY_CONFIG_PATH',
  'HAR_CONTROL_DISABLED',
  'HAR_CONTROL_API_URL',
  'HAR_OTEL_HOOKS_HOME',
  'HAR_DESTINATIONS_DIR',
  'HAR_INGEST_QUEUE_DIR',
  'HAR_PORTAL_URL',
  'HAR_PORTAL_TOKEN',
  'HAR_SESSIONS_DIR',
] as const;

interface Call {
  method: string;
  url: string;
  body?: string;
}

/** Mission Control (`mc.test`, no extension types) and Kerno (`hq.test`, extension types unless `old`). */
function fakeReceivers(options: { hqExtensions?: string[] } = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      method: init?.method ?? 'GET',
      url,
      ...(init?.body !== undefined ? { body: String(init.body) } : {}),
    });
    if (url.endsWith('/v2/capabilities')) {
      const hq = new URL(url).host === 'hq.test';
      return new Response(
        JSON.stringify({
          contractVersion: '2',
          signals: ['traces'],
          recordTypes: ['WorkUnit'],
          proofs: true,
          evidence: true,
          ...(hq && options.hqExtensions ? { extensionRecordTypes: options.hqExtensions } : {}),
        }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const posted = (host: string): Array<Array<{ type: string } & Record<string, unknown>>> =>
    calls
      .filter((call) => new URL(call.url).host === host && call.url.endsWith('/v2/records'))
      .map(
        (call) =>
          (
            JSON.parse(call.body ?? '{}') as {
              records: Array<{ type: string }>;
            }
          ).records,
      );
  return { calls, fetchImpl, posted };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function makeRepo(tmp: string): string {
  const repoPath = path.join(tmp, 'repo');
  fs.mkdirSync(repoPath);
  fs.writeFileSync(path.join(repoPath, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
  git(repoPath, 'init', '-q', '-b', 'main');
  git(repoPath, '-c', 'user.email=har@test.local', '-c', 'user.name=har', 'commit', '-q', '--allow-empty', '-m', 'init');
  // Credentials in the remote never leave the machine.
  git(repoPath, 'remote', 'add', 'origin', 'https://x-access-token:s3cret@github.com/acme/app.git');
  return repoPath;
}

const hqFor = (repoPath: string, scope: DestinationRepositoryScope): HarDestination => ({
  ...buildHqDestination({ baseUrl: HQ }),
  repositories: [
    {
      path: repoPath,
      url: REPO_URL,
      scope,
      ...(scope === 'full' ? { content: 'none' as const } : {}),
    },
  ],
});

describe('verification pipelines and pipeline gate runs reach Kerno', () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let repoPath: string;
  let fetchSpy: jest.SpyInstance | undefined;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-line-ingest-')));
    delete process.env.HAR_TELEMETRY;
    process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmp, 'telemetry.json');
    process.env.HAR_CONTROL_DISABLED = 'false';
    process.env.HAR_CONTROL_API_URL = MC;
    process.env.HAR_OTEL_HOOKS_HOME = path.join(tmp, 'otel-hooks');
    process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
    process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
    process.env.HAR_SESSIONS_DIR = path.join(tmp, 'sessions');
    process.env.HAR_PORTAL_URL = 'http://hq.test';
    process.env.HAR_PORTAL_TOKEN = 'hq-ingest-key';
    writeTelemetryLevel('full');
    runStageMock.mockReset();
    repoPath = makeRepo(tmp);
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const useReceivers = (receivers: ReturnType<typeof fakeReceivers>) => {
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(receivers.fetchImpl);
  };

  describe('schemas', () => {
    it('extension records parse on their own schema, never as contract records', () => {
      const gate = {
        type: 'LineGateRun',
        gateRunId: crypto.randomUUID(),
        repositoryUrl: REPO_URL,
        lineId: 'example-line',
        stationId: 'S2',
        stages: [
          {
            stageId: 'example-gate',
            fromStation: 'S2',
            status: 'fail',
            runId: null,
            durationMs: 3,
            reason: 'boom',
          },
        ],
        pass: false,
        skipped: false,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      expect(IngestV2ExtensionRecordSchema.safeParse(gate).success).toBe(true);
      expect(IngestV2RecordSchema.safeParse(gate).success).toBe(false);
      expect(
        IngestV2ExtensionRecordSchema.safeParse({
          ...gate,
          repositoryUrl: '/home/me/app',
        }).success,
      ).toBe(false);
      expect(
        IngestV2ExtensionRecordSchema.safeParse({
          ...gate,
          repositoryUrl: null,
        }).success,
      ).toBe(false);
      expect(
        IngestV2ExtensionRecordSchema.safeParse({
          type: 'FactoryLines',
          repositoryUrl: REPO_URL,
          lines: [
            {
              id: 'l',
              title: 'L',
              programPath: '../../etc/line.json',
              programHash: 'a'.repeat(64),
              program: {},
            },
          ],
        }).success,
      ).toBe(false);
      const line = { id: 'l', title: 'L', programHash: 'a'.repeat(64), program: {} };
      const linesWith = (required: unknown) =>
        IngestV2ExtensionRecordSchema.safeParse({ type: 'FactoryLines', repositoryUrl: REPO_URL, lines: [{ ...line, required }] });
      expect(linesWith({ station: 'S2' }).success).toBe(true);
      expect(linesWith(null).success).toBe(true);
      expect(linesWith(undefined).success).toBe(true);
      expect(linesWith({ station: '' }).success).toBe(false);
      expect(linesWith({ station: 'S 2' }).success).toBe(false);
      expect(linesWith('S2').success).toBe(false);
    });

    it('capabilities: extensionRecordTypes is optional and may name types this CLI does not know', () => {
      const base = {
        contractVersion: '2',
        signals: [],
        recordTypes: [],
        proofs: true,
        evidence: true,
      };
      expect(IngestV2CapabilitiesSchema.parse(base).extensionRecordTypes).toBeUndefined();
      expect(
        IngestV2CapabilitiesSchema.parse({
          ...base,
          extensionRecordTypes: ['LineGateRun', 'Future'],
        }).extensionRecordTypes,
      ).toEqual(['LineGateRun', 'Future']);
    });
  });

  describe('har pipeline gate', () => {
    it('sends the team pipeline gate run and the pipeline list to a receiver that lists them, never to one that does not', async () => {
      addLine(repoPath, 'example-line');
      writeDestinations({
        version: 2,
        destinations: [buildMissionControlDestination(), hqFor(repoPath, 'outline')],
      });
      const receivers = fakeReceivers({
        hqExtensions: ['FactoryLines', 'LineGateRun'],
      });
      useReceivers(receivers);
      const runId = crypto.randomUUID();
      runStageMock.mockResolvedValue({
        status: 'fail',
        durationMs: 12.6,
        data: { runId },
        logs: [{ stream: 'stderr', content: 'example-gate: assertion failed' }],
      });

      const result = await runLineGate({ repoPath, station: 'S2', agentId: 1 });

      const hq = receivers.posted('hq.test').flat();
      const gate = hq.find((record) => record.type === 'LineGateRun');
      expect(gate).toEqual({
        type: 'LineGateRun',
        gateRunId: result.gateRunId,
        repositoryUrl: REPO_URL,
        lineId: 'example-line',
        stationId: 'S2',
        agentId: 1,
        branch: 'main',
        headSha: expect.stringMatching(/^[0-9a-f]{40}$/),
        workUnitId: null,
        attemptId: null,
        stages: [
          {
            stageId: 'example-gate',
            fromStation: 'S2',
            status: 'fail',
            runId,
            durationMs: 13,
            reason: 'example-gate: assertion failed',
          },
        ],
        pass: false,
        skipped: false,
        skipReason: null,
        startedAt: expect.any(String),
        finishedAt: expect.any(String),
      });
      const lines = hq.find((record) => record.type === 'FactoryLines') as { lines: Array<{ id: string }> } | undefined;
      expect(lines?.lines.map((line) => line.id)).toEqual(['example-line']);
      // No local path and no credential reaches the receiver.
      const sent = receivers.calls.map((call) => call.body ?? '').join('\n');
      expect(sent).not.toContain(tmp);
      expect(sent).not.toContain('s3cret');

      // Mission Control lists no extension type: it gets only the run as a factory run (BE-3855), and nothing waits for it.
      expect(receivers.posted('mc.test:3847').flat().map((record) => record.type)).toEqual(['FactoryRun', 'StageResult']);
      expect(summarizeIngestQueues().every((queue) => queue.depth === 0)).toBe(true);
    });

    it("keeps a personal pipeline's gate run local", async () => {
      addLine(repoPath, 'example-line', { scope: 'personal' });
      writeDestinations({
        version: 2,
        destinations: [hqFor(repoPath, 'full')],
      });
      const receivers = fakeReceivers({
        hqExtensions: ['FactoryLines', 'LineGateRun'],
      });
      useReceivers(receivers);
      runStageMock.mockResolvedValue({
        status: 'pass',
        durationMs: 1,
        data: { runId: crypto.randomUUID() },
        logs: [],
      });

      await runLineGate({ repoPath, station: 'S2', agentId: 1 });

      expect(receivers.posted('hq.test')).toEqual([]);
      expect(summarizeIngestQueues().every((queue) => queue.depth === 0)).toBe(true);
    });

    it("leaves out the stages' failure output where the scope takes no stage logs (usage)", async () => {
      addLine(repoPath, 'example-line');
      writeDestinations({
        version: 2,
        destinations: [hqFor(repoPath, 'usage')],
      });
      const receivers = fakeReceivers({
        hqExtensions: ['FactoryLines', 'LineGateRun'],
      });
      useReceivers(receivers);
      runStageMock.mockResolvedValue({
        status: 'fail',
        durationMs: 2,
        data: { runId: crypto.randomUUID() },
        logs: [{ stream: 'stderr', content: 'secret output' }],
      });

      await runLineGate({ repoPath, station: 'S2', agentId: 1 });

      const gate = receivers
        .posted('hq.test')
        .flat()
        .find((record) => record.type === 'LineGateRun') as { stages: Array<Record<string, unknown>> } | undefined;
      expect(gate?.stages[0]).toMatchObject({
        stageId: 'example-gate',
        status: 'fail',
      });
      expect(gate?.stages[0]).not.toHaveProperty('reason');
    });
  });

  describe('capability gating', () => {
    it('Kerno before it lists them: kept queued, the contract records queued after them still go', async () => {
      const destinations = [hqFor(repoPath, 'outline')];
      writeDestinations({ version: 2, destinations });
      addLine(repoPath, 'example-line');
      const receivers = fakeReceivers();
      expect(queueFactoryLines(repoPath, { destinations })).toEqual(['hq']);
      await publishIngest({ records: ingestV2FixtureRecords().slice(0, 1) }, { destinations, repoPath, drain: false });

      const drained = await drainIngestQueues({ fetchImpl: receivers.fetchImpl, destinations: ['hq'] });

      expect(drained).toMatchObject({ sent: 1, dead: 0, skipped: 0, retried: 0, pending: 0, held: { hq: 1 } });
      expect(receivers.posted('hq.test').map((batch) => batch.map((record) => record.type))).toEqual([['WorkUnit']]);
      expect(readIngestQueueState(path.join(tmp, 'queue'), 'hq').capabilities?.extensionRecordTypes).toEqual([]);
      // The cached answer does not stop a new line list from being queued either.
      addLine(repoPath, 'example-line', { force: true });
      expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')).toMatchObject({ queued: { records: 2 } });
      const again = await drainIngestQueues({ fetchImpl: receivers.fetchImpl, destinations: ['hq'] });
      expect(again).toMatchObject({ sent: 0, dead: 0, held: { hq: 2 } });
      expect(receivers.calls.filter((call) => call.url.endsWith('/v2/capabilities'))).toHaveLength(1);
    });

    it('Kerno: what was held is sent once it lists them', async () => {
      const destinations = [hqFor(repoPath, 'outline')];
      writeDestinations({ version: 2, destinations });
      addLine(repoPath, 'example-line');
      let clock = Date.now();
      const now = () => clock;
      const old = fakeReceivers();
      const held = await drainIngestQueues({ fetchImpl: old.fetchImpl, destinations: ['hq'], now });
      expect(held).toMatchObject({ sent: 0, held: { hq: 1 } });
      expect(old.posted('hq.test')).toEqual([]);

      // HQ upgrades; the next capability check (an hour later) sees it.
      clock += 60 * 60_000;
      const upgraded = fakeReceivers({ hqExtensions: ['FactoryLines', 'LineGateRun'] });
      const drained = await drainIngestQueues({ fetchImpl: upgraded.fetchImpl, destinations: ['hq'], now });

      expect(drained).toMatchObject({ sent: 1, held: {} });
      expect(upgraded.posted('hq.test').map((batch) => batch.map((record) => record.type))).toEqual([['FactoryLines']]);
      expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')).toMatchObject({ depth: 0 });
    });

    it('Kerno: what is still held at the maximum age expires', async () => {
      const destinations = [hqFor(repoPath, 'outline')];
      writeDestinations({ version: 2, destinations });
      addLine(repoPath, 'example-line');
      let clock = Date.now();
      const now = () => clock;
      const receivers = fakeReceivers();
      await drainIngestQueues({ fetchImpl: receivers.fetchImpl, destinations: ['hq'], now });

      clock += INGEST_QUEUE_MAX_AGE_MS + 1;
      const drained = await drainIngestQueues({ fetchImpl: receivers.fetchImpl, destinations: ['hq'], now });

      expect(drained).toMatchObject({ sent: 0, dead: 1, held: {} });
      expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')).toMatchObject({ depth: 0, dead: 1 });
      expect(receivers.posted('hq.test')).toEqual([]);
    });

    it('Mission Control is never queued them', async () => {
      const destinations = [buildMissionControlDestination(), hqFor(repoPath, 'outline')];
      writeDestinations({ version: 2, destinations });
      addLine(repoPath, 'example-line');
      const mc = destinations[0].name;
      // It takes the repository's contract records…
      const contract = await publishIngest(
        { records: ingestV2FixtureRecords().slice(0, 1) },
        { destinations, repoPath, drain: false },
      );
      expect(contract.queued).toContain(mc);
      // …but no line record is queued for it, whatever it last said.
      expect(queueFactoryLines(repoPath, { destinations })).toEqual(['hq']);
      expect(summarizeIngestQueues().find((queue) => queue.destination === mc)).toMatchObject({ depth: 1 });
    });

    it('another receiver that does not list them has them dropped unsent, counted apart from rejections', async () => {
      const destinations = [hqFor(repoPath, 'outline')];
      writeDestinations({ version: 2, destinations });
      addLine(repoPath, 'example-line');
      const receivers = fakeReceivers();
      const notHq = (name: string) => {
        const receiver = resolveQueueReceiver(name, process.env, destinations);
        return receiver !== 'withdrawn' && !('error' in receiver)
          ? { ...receiver, holdsExtensionRecords: false }
          : receiver;
      };

      const drained = await drainIngestQueues({
        fetchImpl: receivers.fetchImpl,
        destinations: ['hq'],
        resolveReceiver: notHq,
      });

      expect(drained).toMatchObject({ sent: 0, dead: 0, skipped: 1, held: {} });
      expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')).toMatchObject({ depth: 0, dead: 0 });
    });

    it('har telemetry flush reports held pipeline records apart from rejections, and does not fail on them', async () => {
      const destinations = [hqFor(repoPath, 'outline')];
      writeDestinations({ version: 2, destinations });
      addLine(repoPath, 'example-line');
      useReceivers(fakeReceivers());
      const lines: string[] = [];
      const errSpy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
      const exitCode = process.exitCode;
      try {
        await handleTelemetryFlush({ json: false });
        const output = lines.join('\n');
        expect(output).toContain('0 rejected, withdrawn or expired');
        expect(output).toContain('1 held for Kerno');
        expect(output).toContain('hq: 1 held until Kerno takes pipeline records');
        expect(output).not.toContain('still queued');
        expect(process.exitCode).toBe(exitCode);
      } finally {
        errSpy.mockRestore();
        process.exitCode = exitCode;
      }
    });

    it('a receiver that lists them is asked once and then sent them', async () => {
      const destinations = [hqFor(repoPath, 'usage')];
      writeDestinations({ version: 2, destinations });
      addLine(repoPath, 'example-line');
      const receivers = fakeReceivers({
        hqExtensions: ['FactoryLines', 'LineGateRun'],
      });
      queueFactoryLines(repoPath, { destinations });
      await drainIngestQueues({ fetchImpl: receivers.fetchImpl, destinations: ['hq'] });
      addLine(repoPath, 'example-line', { force: true });
      await drainIngestQueues({ fetchImpl: receivers.fetchImpl, destinations: ['hq'] });

      expect(receivers.calls.filter((call) => call.url.endsWith('/v2/capabilities'))).toHaveLength(1);
      expect(receivers.posted('hq.test').map((batch) => batch.map((record) => record.type))).toEqual([
        ['FactoryLines'],
        ['FactoryLines'],
      ]);
    });

    it('a receiver that cannot be asked keeps the entry queued for a retry', async () => {
      const destinations = [hqFor(repoPath, 'usage')];
      writeDestinations({ version: 2, destinations });
      addLine(repoPath, 'example-line');
      queueFactoryLines(repoPath, { destinations });
      const down = (async () => {
        throw Object.assign(new Error('fetch failed'), {
          cause: { code: 'ECONNREFUSED' },
        });
      }) as unknown as typeof fetch;

      const drained = await drainIngestQueues({ fetchImpl: down, destinations: ['hq'] });

      expect(drained).toMatchObject({ sent: 0, retried: 1, dead: 0 });
      expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')).toMatchObject({ depth: 1 });
    });
  });

  describe('pipeline changes and HQ connect queue the full team pipeline list', () => {
    it('har pipeline add: every team pipeline, personal pipelines left out, no local path', () => {
      const destinations = [hqFor(repoPath, 'usage')];
      writeDestinations({ version: 2, destinations });
      addLine(repoPath, 'example-line');
      const entries = fs
        .readdirSync(path.join(tmp, 'queue', 'hq'))
        .filter((name) => name.endsWith('.json') && name !== 'state.json')
        .map((name) => JSON.parse(fs.readFileSync(path.join(tmp, 'queue', 'hq', name), 'utf8')));
      expect(entries).toHaveLength(1);
      const [record] = entries[0].body.records;
      expect(record).toMatchObject({
        type: 'FactoryLines',
        repositoryUrl: REPO_URL,
        lines: [
          {
            id: 'example-line',
            source: 'bundled',
            programPath: '.har/lines/example-line/line.json',
            stageIds: ['example-gate'],
            programHash: expect.stringMatching(/^[0-9a-f]{64}$/),
            program: expect.objectContaining({ id: 'example-line' }),
          },
        ],
      });
      expect(JSON.stringify(entries)).not.toContain(path.join(tmp, 'repo', '.har'));
    });

    it("har pipeline require and unrequire queue the pipeline list with each line's policy", () => {
      writeDestinations({ version: 2, destinations: [hqFor(repoPath, 'usage')] });
      addLine(repoPath, 'example-line');
      const queued = () =>
        fs
          .readdirSync(path.join(tmp, 'queue', 'hq'))
          .filter((name) => name.endsWith('.json') && name !== 'state.json')
          .sort()
          .map((name) => JSON.parse(fs.readFileSync(path.join(tmp, 'queue', 'hq', name), 'utf8')))
          .map((entry) => entry.body.records[0].lines[0].required);

      const { station } = requireLine(repoPath, 'example-line');
      const afterRequire = queued();
      fs.rmSync(path.join(tmp, 'queue', 'hq'), { recursive: true, force: true });
      unrequireLine(repoPath, 'example-line');
      const afterUnrequire = queued();
      unrequireLine(repoPath, 'example-line');

      expect(afterRequire).toEqual([null, { station }]);
      expect(afterUnrequire).toEqual([null]);
      expect(queued()).toEqual([null]);
    });

    it('har pipeline add --personal queues nothing', () => {
      writeDestinations({
        version: 2,
        destinations: [hqFor(repoPath, 'usage')],
      });
      addLine(repoPath, 'example-line', { scope: 'personal' });
      expect(summarizeIngestQueues().every((queue) => queue.depth === 0)).toBe(true);
    });

    it('choosing the repository for Kerno (connect, repos add) queues its lines', () => {
      addLine(repoPath, 'example-line');
      chooseHqRepositories([{ reference: { path: repoPath, url: REPO_URL }, scope: 'usage' }]);
      expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')).toMatchObject({
        queued: { records: 1 },
      });
    });

    it('a repository chosen at off queues nothing', () => {
      addLine(repoPath, 'example-line');
      chooseHqRepositories([{ reference: { path: repoPath, url: REPO_URL }, scope: 'off' }]);
      expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')?.depth ?? 0).toBe(0);
    });
  });
});

describe('FactoryRun.evidenceScope', () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let repoPath: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-evidence-scope-')));
    process.env.HAR_CONTROL_DISABLED = 'false';
    process.env.HAR_CONTROL_API_URL = MC;
    process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
    process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
    process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmp, 'telemetry.json');
    process.env.HAR_PORTAL_URL = 'http://hq.test';
    process.env.HAR_PORTAL_TOKEN = 'hq-ingest-key';
    repoPath = makeRepo(tmp);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function failedValidation(): ValidationRecord {
    const now = new Date().toISOString();
    return {
      validationId: crypto.randomUUID(),
      treeHash: 'b'.repeat(40),
      workDir: repoPath,
      harnessRoot: repoPath,
      status: 'fail',
      full: true,
      changedFiles: [],
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      finishedAt: now,
      stageResults: [],
    };
  }

  function failedRun(): unknown[] {
    return buildFactoryRunRecords(failedValidation(), { harnessRoot: repoPath });
  }

  const factoryRunsSent = (receivers: ReturnType<typeof fakeReceivers>, host: string) =>
    receivers
      .posted(host)
      .flat()
      .filter((record) => record.type === 'FactoryRun');

  it.each(['usage', 'outline', 'full'] as const)(
    'stamps the scope Kerno has for the repository: %s',
    async (scope) => {
      const destinations = [buildMissionControlDestination(), hqFor(repoPath, scope)];
      writeDestinations({ version: 2, destinations });
      const receivers = fakeReceivers();

      await publishIngest({ records: failedRun() }, { destinations, repoPath, fetchImpl: receivers.fetchImpl });

      expect(factoryRunsSent(receivers, 'hq.test')).toEqual([
        expect.objectContaining({ verdict: 'fail', evidenceScope: scope }),
      ]);
      // Mission Control has no per-repository scope: nothing to stamp.
      expect(factoryRunsSent(receivers, 'mc.test:3847')[0]).not.toHaveProperty('evidenceScope');
    },
  );
  it("carries the checkout's credential-free repository, so a run without an attempt can be placed", async () => {
    expect(failedRun()[0]).toMatchObject({ attemptId: null, repositoryUrl: REPO_URL });
    const destinations = [buildMissionControlDestination(), hqFor(repoPath, 'usage')];
    writeDestinations({ version: 2, destinations });
    const receivers = fakeReceivers();

    // A verify outside a slot: no attempt, no slot work dir.
    await publishFactoryRun(
      { harnessRoot: repoPath, checkoutDir: repoPath, validation: failedValidation(), evidence: false },
      { destinations, fetchImpl: receivers.fetchImpl },
    );

    for (const host of ['hq.test', 'mc.test:3847']) {
      expect(factoryRunsSent(receivers, host)).toEqual([expect.objectContaining({ attemptId: null, repositoryUrl: REPO_URL })]);
    }
    expect(JSON.stringify(receivers.posted('hq.test'))).not.toContain('s3cret');
  });

  it.each([
    ['outline', 1],
    ['usage', 0],
  ] as const)("a failed full verify's stage log is queued where the scope takes evidence (%s)", async (scope, queued) => {
    const destinations = [hqFor(repoPath, scope)];
    writeDestinations({ version: 2, destinations });
    const validationId = crypto.randomUUID();
    const log = Buffer.from('[har] unit-tests\nexpected 1, got 2\n');
    const name = `${validationId}/unit-tests.log`;
    fs.mkdirSync(path.join(repoPath, '.har', 'artifacts', validationId), { recursive: true });
    fs.writeFileSync(path.join(repoPath, '.har', 'artifacts', name), log);
    const sha256 = crypto.createHash('sha256').update(log).digest('hex');
    const now = new Date().toISOString();
    const validation: ValidationRecord = {
      validationId,
      treeHash: 'c'.repeat(40),
      workDir: repoPath,
      harnessRoot: repoPath,
      status: 'fail',
      full: true,
      changedFiles: [],
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      finishedAt: now,
      stageResults: [
        {
          stageId: 'unit-tests',
          status: 'failed',
          addedBy: 'policy',
          durationMs: 5,
          logDigest: sha256,
          artifacts: [{ name, sha256, size: log.length, mediaType: 'text/plain; charset=utf-8' }],
        },
      ],
    };

    await publishFactoryRun(
      { harnessRoot: repoPath, checkoutDir: repoPath, validation, evidence: true },
      { destinations, drain: false },
    );

    expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')?.queued).toEqual({
      records: 1,
      proofs: 0,
      evidence: queued,
    });
  });
});
