import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { createLine } from '../src/harness/line-create';
import { applyLine } from '../src/harness/lines';
import { requireLine } from '../src/harness/line-require';
import { runLineGate, runLineGates } from '../src/core/lines';
import { listLineGateRuns } from '../src/core/line-gates';
import { runVerification, verifyLineRunner } from '../src/core/run-service';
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
// `har pipeline gate` runs it through `har env verify` (RunService.runVerification),
// so it leaves exactly the records `har env verify` leaves — the validation the
// commit gate reads with each stage's log, the `har-verify-full` proof, a verify
// factory run — and no line proof or line factory run of its own.

// Each test builds a repo and runs real stage scripts: slow under a loaded full verify.
jest.setTimeout(60_000);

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
  'WORK_DIR',
  'ENV_FILE',
  'AGENT_ID',
  'HAR_AGENT_ID',
  'HAR_HARNESS_DIR',
  'HAR_DEFINITION_DIR',
  'HAR_STAGE_LOG_DIR',
  'HAR_VERIFY_STAGES',
  'HAR_VERIFY_LINE',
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function writeScript(root: string, id: string, body: string): void {
  const file = path.join(root, '.har', 'stages', `${id}.sh`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
}

function setGate(root: string, lineId: string, stages: Array<[string, string]>): void {
  const file = path.join(root, '.har', 'lines', lineId, 'line.json');
  const program = JSON.parse(fs.readFileSync(file, 'utf8'));
  program.gate.stages = stages.map(([id, fromStation]) => ({ id, fromStation, tier: 'full' }));
  fs.writeFileSync(file, JSON.stringify(program, null, 2) + '\n');
}

/**
 * A committed repo whose `verify` line (required at full) runs `smoke` at quick
 * and `unit` from full, plus `other-line` (gate: `other-gate`) required at S1;
 * a blocking commit gate, proofs as notes, and a slot worktree for agent 1
 * with an uncommitted change staged.
 */
function makeRepo(tmp: string): { main: string; slot: string } {
  const main = path.join(tmp, 'main');
  fs.mkdirSync(main);
  fs.writeFileSync(path.join(main, 'package.json'), '{"name":"app","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(main, { force: true, profile: 'cli' });
  writeScript(main, 'smoke', 'echo smoke');
  writeScript(main, 'unit', 'echo unit');
  writeScript(main, 'other-gate', 'echo other');
  const registryPath = path.join(main, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  registry.stages = registry.stages.filter((stage: { kind: string }) => !['test', 'custom'].includes(stage.kind));
  for (const [id, tier] of [
    ['smoke', 'quick'],
    ['unit', 'full'],
    ['other-gate', 'full'],
  ]) {
    registry.stages.push({ id, kind: 'test', tier, script: `stages/${id}.sh`, requiresAgentId: false });
  }
  delete registry.verificationStages;
  registry.commitGate = { enabled: true, mode: 'block', scope: 'all' };
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n');

  createLine(main, { id: 'verify', title: 'Verify', stations: ['quick', 'full'], gateStage: false });
  setGate(main, 'verify', [
    ['smoke', 'quick'],
    ['unit', 'full'],
  ]);
  applyLine(main, 'verify');
  requireLine(main, 'verify', 'full');
  createLine(main, { id: 'other-line', title: 'Other', stations: ['S1', 'S2'], gateStage: false });
  setGate(main, 'other-line', [['other-gate', 'S1']]);
  applyLine(main, 'other-line');
  requireLine(main, 'other-line', 'S1');
  fs.appendFileSync(path.join(main, '.har', 'harness.env'), '\nHAR_FACTORY_PROOF=notes\n');

  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 'har@test.local');
  git(main, 'config', 'user.name', 'har');
  git(main, 'config', 'commit.gpgsign', 'false');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');

  const slot = path.join(tmp, 'slot');
  git(main, 'worktree', 'add', '-q', '-b', 'session', slot);
  fs.writeFileSync(path.join(slot, '.env.agent.1'), 'AGENT_ID=1\n');
  const slotsDir = path.join(main, '.har', 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });
  fs.writeFileSync(
    path.join(slotsDir, 'agent-1.json'),
    JSON.stringify({
      version: 1,
      agentId: 1,
      projectName: 'app',
      mode: 'worktree',
      workDir: slot,
      worktreePath: slot,
      branch: 'session',
      status: 'active',
      createdAt: new Date().toISOString(),
    }),
  );
  fs.writeFileSync(path.join(slot, 'change.txt'), 'a change\n');
  git(slot, 'add', '-A');
  return { main, slot };
}

function noteStatements(checkout: string): string[] {
  try {
    const raw = git(checkout, 'notes', '--ref', 'refs/notes/factory', 'show', 'HEAD');
    return JSON.parse(raw).attestations.map(
      (entry: { envelope: { payload: string } }) =>
        JSON.parse(Buffer.from(entry.envelope.payload, 'base64').toString('utf8')).predicate.policy.id,
    );
  } catch {
    return [];
  }
}

describe('har pipeline gate on the verify pipeline records a verify', () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let main: string;
  let slot: string;
  let fetchSpy: jest.SpyInstance | undefined;
  let mc: ReturnType<typeof fakeMissionControl>;

  const gate = (station: string) =>
    runLineGate({ repoPath: main, lineId: 'verify', station, agentId: 1, runVerifyLine: verifyLineRunner });

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-verify-line-gate-')));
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
    mc = fakeMissionControl();
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(mc.fetchImpl);
    ({ main, slot } = makeRepo(tmp));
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

  it('at full: the same evidence as env verify --full, and its proof is har-verify-full, never a line:verify one', async () => {
    const result = await gate('full');

    expect(result.pass).toBe(true);
    expect(result.stages.map((stage) => [stage.stageId, stage.status])).toEqual([
      ['smoke', 'pass'],
      ['unit', 'pass'],
    ]);
    const validation = findValidation(slot, result.treeHash!);
    expect(validation).toMatchObject({ status: 'pass', full: true });
    // The verify's run id, and each stage's log kept and hashed, as env verify --full keeps them.
    expect(validation?.runId).toEqual(expect.any(String));
    expect(result.stages.every((stage) => stage.runId === validation?.runId)).toBe(true);
    expect(validation?.stageResults?.map((stage) => [stage.stageId, stage.logDigest !== null])).toEqual([
      ['smoke', true],
      ['unit', true],
    ]);
    expect(result.proof?.status).toBe('attested');
    // No line proof of its own: the verify line's proof is the verify's.
    expect(fs.existsSync(lineAttestationFilePath(main, result.treeHash!, 'verify', 'full'))).toBe(false);

    // Only the verify line ran: the other required line is left to its own gate,
    // so the commit gate still waits for it.
    expect(listLineGateRuns(main, { lineId: 'other-line' })).toEqual([]);
    expect(checkCommitGate(slot).messages.join('\n')).toContain('other-line');
    await runLineGate({ repoPath: main, lineId: 'other-line', station: 'S1', agentId: 1, runVerifyLine: verifyLineRunner });
    expect(checkCommitGate(slot).exitCode).toBe(0);

    process.env.HAR_SKIP_GATE = '1';
    git(slot, 'commit', '-q', '-m', 'change');
    delete process.env.HAR_SKIP_GATE;
    await recordCommitAssociation(slot);
    // The verify's proof, and the other line's next to it; never a line:verify one.
    expect(noteStatements(slot)).toEqual(['har-verify-full', 'line:other-line/S1']);

    const runs = mc.factoryRuns().filter((run) => run.factoryLine === 'verify');
    expect(runs.map((run) => (run.policy as { id: string }).id)).toEqual(['har-verify-full']);
    expect(runs[0]).toMatchObject({ tree: result.treeHash, verdict: 'pass', factoryLine: 'verify', station: 'full' });
  });

  it('records what env verify --full records for the same tree', async () => {
    const viaGate = await gate('full');
    const fromGate = findValidation(slot, viaGate.treeHash!);
    const viaVerify = await runVerification({ repoPath: main, agentId: 1, full: true, capture: true });
    const fromVerify = viaVerify.validation!;

    expect(fromVerify.treeHash).toBe(fromGate?.treeHash);
    const shape = (v: typeof fromVerify | undefined) =>
      v?.stageResults?.map((stage) => ({ stageId: stage.stageId, status: stage.status, hasLog: stage.logDigest !== null }));
    expect(shape(fromGate)).toEqual(shape(fromVerify));
    expect(Boolean(fromGate?.runId)).toBe(Boolean(fromVerify.runId));
  });

  it('at quick: a quick verify — the commit gate still needs full, and it is sent as har-verify-quick', async () => {
    const result = await gate('quick');

    expect(result.pass).toBe(true);
    expect(result.stages.map((stage) => stage.stageId)).toEqual(['smoke']);
    expect(findValidation(slot, result.treeHash!)).toMatchObject({ status: 'pass', full: false });
    expect(result.proof).toBeUndefined();
    expect(checkCommitGate(slot).exitCode).toBe(1);
    expect(mc.factoryRuns().map((run) => (run.policy as { id: string }).id)).toEqual(['har-verify-quick']);
  });

  it('a failing run is a failed verify, with the stage that failed: the commit gate refuses it', async () => {
    writeScript(slot, 'unit', 'echo "unit broke" >&2\nexit 1');
    git(slot, 'add', '-A');

    const result = await gate('full');

    expect(result.pass).toBe(false);
    expect(result.stages.find((stage) => stage.stageId === 'unit')?.status).toBe('fail');
    expect(findValidation(slot, result.treeHash!)).toMatchObject({ status: 'fail', full: true });
    const commitGate = checkCommitGate(slot);
    expect(commitGate.exitCode).toBe(1);
    expect(commitGate.messages.join('\n')).toContain('FAILED');
  });

  it('reuses its pass while the full verify stands, and runs again after a quick verify replaced it', async () => {
    await runLineGate({ repoPath: main, lineId: 'other-line', station: 'S1', agentId: 1, runVerifyLine: verifyLineRunner });
    const first = await gate('full');
    expect(first.pass).toBe(true);

    const again = await gate('full');
    expect(again.reusedFrom).toBe(first.gateRunId);

    // A quick verify of the same tree replaces the full record: the gate blocks again.
    recordValidation({ checkoutDir: slot, harnessRoot: main, status: 'pass', full: false });
    expect(checkCommitGate(slot).exitCode).toBe(1);

    const rerun = await gate('full');
    expect(rerun.reusedFrom).toBeUndefined();
    expect(findValidation(slot, rerun.treeHash!)).toMatchObject({ status: 'pass', full: true });
    expect(checkCommitGate(slot).exitCode).toBe(0);
  });

  it('the required lines: the verify pipeline runs once, as a verify, and the other pipeline once', async () => {
    const result = await runLineGates({ repoPath: main, agentId: 1, runVerifyLine: verifyLineRunner });

    expect(result.pass).toBe(true);
    expect(result.lines.map((line) => [line.lineId, line.station, line.pass])).toEqual([
      ['other-line', 'S1', true],
      ['verify', 'full', true],
    ]);
    expect(listLineGateRuns(main, { lineId: 'verify' })).toHaveLength(1);
    expect(listLineGateRuns(main, { lineId: 'other-line' })).toHaveLength(1);
    expect(findValidation(slot, result.lines[1].treeHash!)).toMatchObject({ status: 'pass', full: true });
  });

  it('refuses to run it as a verify without the verify runner', async () => {
    await expect(runLineGate({ repoPath: main, lineId: 'verify', station: 'full', agentId: 1 })).rejects.toThrow(
      'runVerifyLine',
    );
  });

  it('without a slot (no --agent) it stays a pipeline run', async () => {
    const result = await runLineGate({ repoPath: main, lineId: 'verify', station: 'full' });

    expect(result.pass).toBe(true);
    expect(findValidation(main, result.treeHash!)).toBeUndefined();
  });
});
