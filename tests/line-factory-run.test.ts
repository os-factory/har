import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';

// Which stages pass is under test, not how they run: stub the stage runner.
jest.mock('../src/core/stage-run', () => ({ runStage: jest.fn() }));

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyLine } from '../src/harness/lines';
import { createLine } from '../src/harness/line-create';
import { addLine, runLineGate, runLineGates } from '../src/core/lines';
import { runStage } from '../src/core/stage-run';
import { linePolicyId } from '../src/core/proof';
import { summarizeIngestQueues } from '../src/core/ingest-queue';
import {
  buildHqDestination,
  buildMissionControlDestination,
  writeDestinations,
} from '../src/core/telemetry-destinations';
import { writeTelemetryLevel } from '../src/core/telemetry-config';
import { IngestV2RecordSchema } from '../src/harness/schema';

// Reuse of an earlier pass is under test, which happens outside CI only
// (ci.lines: rerun makes CI run every line): run as on a developer's machine.
const savedCi = process.env.CI;
beforeAll(() => {
  delete process.env.CI;
});
afterAll(() => {
  if (savedCi === undefined) delete process.env.CI;
  else process.env.CI = savedCi;
});

// BE-3855: every team line run that ran stages reaches Mission Control and
// HQ as its own FactoryRun, with its line, station and line policy.

const runStageMock = runStage as jest.Mock;
const FAKE_BIN = path.join(__dirname, 'fixtures', 'factory-commits', 'fake-git-factory');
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
  'HAR_FACTORY_PROOF_BIN',
  'FAKE_GIT_FACTORY_LOG',
] as const;

type Sent = { type: string } & Record<string, unknown>;

function fakeReceivers() {
  const calls: Array<{ url: string; body?: string }> = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, ...(init?.body !== undefined ? { body: String(init.body) } : {}) });
    if (url.endsWith('/v2/capabilities')) {
      return new Response(
        JSON.stringify({
          contractVersion: '2',
          signals: ['traces'],
          recordTypes: ['WorkUnit'],
          proofs: true,
          evidence: true,
          ...(new URL(url).host === 'hq.test' ? { extensionRecordTypes: ['FactoryLines', 'LineGateRun'] } : {}),
        }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const bodies = (host: string, endpoint: string) =>
    calls
      .filter((call) => new URL(call.url).host === host && call.url.endsWith(endpoint))
      .map((call) => JSON.parse(call.body ?? '{}'));
  const records = (host: string): Sent[] => bodies(host, '/v2/records').flatMap((body) => body.records as Sent[]);
  const factoryRuns = (host: string) => records(host).filter((record) => record.type === 'FactoryRun');
  const proofs = (host: string): Array<{ payload: string }> => bodies(host, '/v2/proofs').flatMap((body) => body.envelopes);
  return { fetchImpl, records, factoryRuns, proofs };
}

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

/** A committed repo with team lines alpha-line (S1, S2) and beta-line (S1), and a remote with credentials. */
function makeRepo(tmp: string, proofMode?: string): string {
  const repoPath = path.join(tmp, 'repo');
  fs.mkdirSync(repoPath);
  sh(repoPath, 'git init -q -b main');
  sh(repoPath, 'git config user.email har@test.local');
  sh(repoPath, 'git config user.name har');
  sh(repoPath, 'git remote add origin https://x-access-token:s3cret@github.com/acme/app.git');
  fs.writeFileSync(path.join(repoPath, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
  createLine(repoPath, { id: 'alpha-line', title: 'Alpha', stations: ['S1', 'S2'] });
  applyLine(repoPath, 'alpha-line');
  createLine(repoPath, { id: 'beta-line', title: 'Beta', stations: ['S1'] });
  applyLine(repoPath, 'beta-line');
  const registryPath = path.join(repoPath, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  for (const stage of registry.stages) {
    if (['alpha-line-gate', 'beta-line-gate'].includes(stage.id)) stage.requiresAgentId = false;
  }
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
  if (proofMode) fs.appendFileSync(path.join(repoPath, '.har', 'harness.env'), `\nHAR_FACTORY_PROOF=${proofMode}\n`);
  sh(repoPath, 'git add -A');
  sh(repoPath, 'git commit -q -m init');
  return repoPath;
}

const passed = () => ({ status: 'pass', durationMs: 3.4, data: { runId: crypto.randomUUID() }, logs: [] });
const failed = () => ({ status: 'fail', durationMs: 2, data: { runId: crypto.randomUUID() }, logs: [] });

describe('a pipeline run is sent as its own factory run (BE-3855)', () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let fetchSpy: jest.SpyInstance | undefined;
  let receivers: ReturnType<typeof fakeReceivers>;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-line-factory-run-')));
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
    process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
    process.env.FAKE_GIT_FACTORY_LOG = path.join(tmp, 'git-factory.jsonl');
    writeTelemetryLevel('full');
    runStageMock.mockReset();
    runStageMock.mockImplementation(async () => passed());
    receivers = fakeReceivers();
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(receivers.fetchImpl);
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

  const useDestinations = (repoPath: string) =>
    writeDestinations({
      version: 2,
      destinations: [
        buildMissionControlDestination(),
        {
          ...buildHqDestination({ baseUrl: HQ }),
          repositories: [{ path: repoPath, url: REPO_URL, scope: 'outline' }],
        },
      ],
    });

  it('one line: a FactoryRun with its line, station and pipeline policy, and its stage results, to Mission Control and HQ', async () => {
    const repoPath = makeRepo(tmp);
    useDestinations(repoPath);

    const result = await runLineGate({ repoPath, station: 'S2', lineId: 'alpha-line' });

    expect(result.pass).toBe(true);
    for (const host of ['mc.test:3847', 'hq.test']) {
      const sent = receivers.records(host).filter((record) => record.type !== 'FactoryLines' && record.type !== 'LineGateRun');
      for (const record of sent) expect(IngestV2RecordSchema.safeParse(record).success).toBe(true);
      expect(sent.find((record) => record.type === 'FactoryRun')).toMatchObject({
        factoryRunId: result.gateRunId,
        repositoryUrl: REPO_URL,
        tree: result.treeHash,
        verdict: 'pass',
        policy: {
          id: linePolicyId('alpha-line', 'S2'),
          digest: expect.stringMatching(/^[0-9a-f]{64}$/),
          required: ['alpha-line-gate'],
        },
        factoryLine: 'alpha-line',
        station: 'S2',
        stages: ['alpha-line-gate'],
      });
      expect(sent.filter((record) => record.type === 'StageResult')).toEqual([
        {
          type: 'StageResult',
          factoryRunId: result.gateRunId,
          stageId: 'alpha-line-gate',
          status: 'passed',
          addedBy: 'policy',
          kind: expect.any(String),
          durationMs: 3,
          logDigest: null,
          artifacts: [],
        },
      ]);
    }
    // HQ still gets the gate run itself until the UIs read factory runs only.
    expect(receivers.records('hq.test').map((record) => record.type)).toContain('LineGateRun');
    // The run names its program by the hash HQ already has for the line (FactoryLines programHash).
    const hq = receivers.records('hq.test');
    const factoryLines = hq.find((record) => record.type === 'FactoryLines') as
      | { lines: Array<{ id: string; programHash: string }> }
      | undefined;
    const run = hq.find((record) => record.type === 'FactoryRun') as { policy: { digest: string } } | undefined;
    expect(run?.policy.digest).toBe(factoryLines?.lines.find((line) => line.id === 'alpha-line')?.programHash);
    expect(summarizeIngestQueues().every((queue) => queue.depth === 0)).toBe(true);
  });

  it('two lines in one call: two factory runs for the tree, a failed one with verdict fail', async () => {
    const repoPath = makeRepo(tmp);
    useDestinations(repoPath);
    runStageMock.mockImplementation(async ({ stageId }: { stageId: string }) =>
      stageId === 'beta-line-gate' ? failed() : passed(),
    );

    const result = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });

    expect(result.lines.map((line) => line.pass)).toEqual([true, false]);
    const runs = receivers.factoryRuns('mc.test:3847');
    expect(runs.map((run) => [run.factoryLine, run.station, (run.policy as { id: string }).id, run.verdict])).toEqual([
      ['alpha-line', 'S2', 'line:alpha-line/S2', 'pass'],
      ['beta-line', 'S1', 'line:beta-line/S1', 'fail'],
    ]);
    expect(new Set(runs.map((run) => run.tree)).size).toBe(1);
    expect(runs.map((run) => run.factoryRunId)).toEqual(result.lines.map((line) => line.gateRunId));
    expect(receivers.factoryRuns('hq.test').map((run) => run.factoryRunId)).toEqual(runs.map((run) => run.factoryRunId));
  });

  it('a personal pipeline run is not sent', async () => {
    const repoPath = makeRepo(tmp);
    addLine(repoPath, 'example-line', { scope: 'personal' });
    useDestinations(repoPath);

    await runLineGate({ repoPath, station: 'S2', lineId: 'example-line', agentId: 1 });

    expect(receivers.factoryRuns('mc.test:3847')).toEqual([]);
    expect(receivers.factoryRuns('hq.test')).toEqual([]);
  });

  it('a run that reuses an earlier pass on the tree sends no new factory run', async () => {
    const repoPath = makeRepo(tmp);
    useDestinations(repoPath);

    const first = await runLineGate({ repoPath, station: 'S2', lineId: 'alpha-line' });
    const second = await runLineGate({ repoPath, station: 'S2', lineId: 'alpha-line' });

    expect(second.reusedFrom).toBe(first.gateRunId);
    expect(receivers.factoryRuns('mc.test:3847').map((run) => run.factoryRunId)).toEqual([first.gateRunId]);
  });

  it('with proofs on, the run carries its proof', async () => {
    const repoPath = makeRepo(tmp, 'notes');
    useDestinations(repoPath);

    const result = await runLineGate({ repoPath, station: 'S2', lineId: 'alpha-line' });

    expect(result.proof?.status).toBe('attested');
    const predicates = receivers
      .proofs('mc.test:3847')
      .map((envelope) => JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8')).predicate);
    expect(predicates).toEqual([
      expect.objectContaining({ run: expect.objectContaining({ id: result.gateRunId }), verdict: 'pass' }),
    ]);
  });
});
