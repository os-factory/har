import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';

// Which stages pass is under test, not how they run: stub the stage runner.
jest.mock('../src/core/stage-run', () => ({ runStage: jest.fn() }));

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { ensureVerifyLine } from '../src/harness/verification';
import { runLineGate } from '../src/core/lines';
import { runStage } from '../src/core/stage-run';
import { checkCommitGate, recordCommitAssociation } from '../src/core/hooks';
import { findValidation, recordValidation } from '../src/core/validations';
import { lineAttestationFilePath } from '../src/core/proof';
import { buildMissionControlDestination, writeDestinations } from '../src/core/telemetry-destinations';
import { writeTelemetryLevel } from '../src/core/telemetry-config';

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

// A run of the team's `verify` line is a verify, whichever command runs it:
// `har line gate` leaves the records `har env verify` leaves (the validation
// the commit gate reads, the `har-verify-full` proof, a verify factory run).

const runStageMock = runStage as jest.Mock;
const FAKE_BIN = path.join(__dirname, 'fixtures', 'factory-commits', 'fake-git-factory');
const MC = 'http://mc.test:3847';
const ENV_KEYS = [
  'HAR_TELEMETRY',
  'HAR_TELEMETRY_CONFIG_PATH',
  'HAR_CONTROL_DISABLED',
  'HAR_CONTROL_API_URL',
  'HAR_OTEL_HOOKS_HOME',
  'HAR_DESTINATIONS_DIR',
  'HAR_INGEST_QUEUE_DIR',
  'HAR_SESSIONS_DIR',
  'HAR_FACTORY_PROOF_BIN',
  'FAKE_GIT_FACTORY_LOG',
  'HAR_SKIP_GATE',
] as const;

type Sent = { type: string } & Record<string, unknown>;

function fakeMissionControl() {
  const calls: Array<{ url: string; body?: string }> = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, ...(init?.body !== undefined ? { body: String(init.body) } : {}) });
    if (url.endsWith('/v2/capabilities')) {
      return new Response(
        JSON.stringify({ contractVersion: '2', signals: ['traces'], recordTypes: ['WorkUnit'], proofs: true, evidence: true }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const factoryRuns = (): Sent[] =>
    calls
      .filter((call) => call.url.endsWith('/v2/records'))
      .flatMap((call) => (JSON.parse(call.body ?? '{}').records as Sent[]) ?? [])
      .filter((record) => record.type === 'FactoryRun');
  return { fetchImpl, factoryRuns };
}

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

/** A committed repo with the `verify` line (required at full), a blocking commit gate, and proofs as notes. */
function makeRepo(tmp: string): string {
  const repoPath = path.join(tmp, 'repo');
  fs.mkdirSync(repoPath);
  sh(repoPath, 'git init -q -b main');
  sh(repoPath, 'git config user.email har@test.local');
  sh(repoPath, 'git config user.name har');
  fs.writeFileSync(path.join(repoPath, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
  const registryPath = path.join(repoPath, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  delete registry.verificationStages;
  registry.commitGate = { enabled: true, mode: 'block', scope: 'all' };
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
  ensureVerifyLine(repoPath);
  fs.appendFileSync(path.join(repoPath, '.har', 'harness.env'), '\nHAR_FACTORY_PROOF=notes\n');
  sh(repoPath, 'git add -A');
  sh(repoPath, 'git commit -q -m init');
  return repoPath;
}

function noteStatements(repoPath: string): string[] {
  try {
    const raw = sh(repoPath, 'git notes --ref refs/notes/factory show HEAD');
    return JSON.parse(raw).attestations.map(
      (entry: { envelope: { payload: string } }) =>
        JSON.parse(Buffer.from(entry.envelope.payload, 'base64').toString('utf8')).predicate.policy.id,
    );
  } catch {
    return [];
  }
}

const passed = () => ({ status: 'pass', durationMs: 3, data: { runId: crypto.randomUUID() }, logs: [] });

describe('har line gate on the verify line records a verify', () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let repoPath: string;
  let fetchSpy: jest.SpyInstance | undefined;
  let mc: ReturnType<typeof fakeMissionControl>;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-verify-line-gate-')));
    delete process.env.HAR_TELEMETRY;
    delete process.env.HAR_SKIP_GATE;
    process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmp, 'telemetry.json');
    process.env.HAR_CONTROL_DISABLED = 'false';
    process.env.HAR_CONTROL_API_URL = MC;
    process.env.HAR_OTEL_HOOKS_HOME = path.join(tmp, 'otel-hooks');
    process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
    process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
    process.env.HAR_SESSIONS_DIR = path.join(tmp, 'sessions');
    process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
    process.env.FAKE_GIT_FACTORY_LOG = path.join(tmp, 'git-factory.jsonl');
    writeTelemetryLevel('full');
    writeDestinations({ version: 2, destinations: [buildMissionControlDestination()] });
    runStageMock.mockReset();
    runStageMock.mockImplementation(async () => passed());
    mc = fakeMissionControl();
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(mc.fetchImpl);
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

  it('at full: the commit gate passes, the note holds only har-verify-full, and a verify factory run is sent', async () => {
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');
    sh(repoPath, 'git add -A');

    const result = await runLineGate({ repoPath, lineId: 'verify', station: 'full', agentId: 1 });

    expect(result.pass).toBe(true);
    expect(findValidation(repoPath, result.treeHash!)).toMatchObject({ status: 'pass', full: true });
    expect(result.proof?.status).toBe('attested');
    // No line proof of its own: the verify line's proof is the verify's.
    expect(fs.existsSync(lineAttestationFilePath(repoPath, result.treeHash!, 'verify', 'full'))).toBe(false);
    expect(checkCommitGate(repoPath).exitCode).toBe(0);

    sh(repoPath, 'HAR_SKIP_GATE=1 git commit -q -m change');
    await recordCommitAssociation(repoPath);
    expect(noteStatements(repoPath)).toEqual(['har-verify-full']);

    const runs = mc.factoryRuns();
    expect(runs.map((run) => (run.policy as { id: string }).id)).toEqual(['har-verify-full']);
    expect(runs[0]).toMatchObject({ tree: result.treeHash, verdict: 'pass', factoryLine: 'verify', station: 'full' });
  });

  it('at quick: a quick verify — the commit gate still needs full, and it is sent as har-verify-quick', async () => {
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');
    sh(repoPath, 'git add -A');

    const result = await runLineGate({ repoPath, lineId: 'verify', station: 'quick', agentId: 1 });

    expect(result.pass).toBe(true);
    expect(findValidation(repoPath, result.treeHash!)).toMatchObject({ status: 'pass', full: false });
    expect(result.proof).toBeUndefined();
    expect(checkCommitGate(repoPath).exitCode).toBe(1);
    expect(mc.factoryRuns().map((run) => (run.policy as { id: string }).id)).toEqual(['har-verify-quick']);
  });

  it('a failing run is a failed verify: the commit gate refuses it', async () => {
    runStageMock.mockImplementation(async () => ({ ...passed(), status: 'fail' }));
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');
    sh(repoPath, 'git add -A');

    const result = await runLineGate({ repoPath, lineId: 'verify', station: 'full', agentId: 1 });

    expect(result.pass).toBe(false);
    expect(findValidation(repoPath, result.treeHash!)).toMatchObject({ status: 'fail', full: true });
    const gate = checkCommitGate(repoPath);
    expect(gate.exitCode).toBe(1);
    expect(gate.messages.join('\n')).toContain('FAILED');
  });

  it('reuses its pass while the full verify stands, and runs again after a quick verify replaced it', async () => {
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');
    sh(repoPath, 'git add -A');
    const first = await runLineGate({ repoPath, lineId: 'verify', station: 'full', agentId: 1 });
    expect(first.pass).toBe(true);

    const again = await runLineGate({ repoPath, lineId: 'verify', station: 'full', agentId: 1 });
    expect(again.reusedFrom).toBe(first.gateRunId);

    // A quick verify of the same tree replaces the full record: the gate blocks again.
    recordValidation({ checkoutDir: repoPath, harnessRoot: repoPath, status: 'pass', full: false });
    expect(checkCommitGate(repoPath).exitCode).toBe(1);

    const rerun = await runLineGate({ repoPath, lineId: 'verify', station: 'full', agentId: 1 });
    expect(rerun.reusedFrom).toBeUndefined();
    expect(findValidation(repoPath, rerun.treeHash!)).toMatchObject({ status: 'pass', full: true });
    expect(checkCommitGate(repoPath).exitCode).toBe(0);
  });

  it('without a slot (no --agent) it stays a line run', async () => {
    const registryPath = path.join(repoPath, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    for (const stage of registry.stages) stage.requiresAgentId = false;
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));

    const result = await runLineGate({ repoPath, lineId: 'verify', station: 'full' });

    expect(result.pass).toBe(true);
    expect(findValidation(repoPath, result.treeHash!)).toBeUndefined();
  });
});
