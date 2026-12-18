import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

// What verify hands the publishers is not under test here.
jest.mock('../src/core/ingest-publish', () => ({
  ...jest.requireActual('../src/core/ingest-publish'),
  publishFactoryRun: jest.fn(async () => ({ queued: [] })),
  publishLineGateRun: jest.fn(async () => ({ queued: [] })),
  publishSlotRecords: jest.fn(async () => ({ queued: [] })),
}));

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { createLine } from '../src/harness/line-create';
import { applyLine } from '../src/harness/lines';
import { requireLine } from '../src/harness/line-require';
import { completeEnvironment, runVerification } from '../src/core/run-service';
import { handleMcpToolCall } from '../src/mcp/server';
import { listLineGateRuns } from '../src/core/line-gates';
import { checkRequiredLines } from '../src/core/line-results';
import { resolveVerifyLineStation } from '../src/core/line-programs';
import { buildVerifyPlan } from '../src/runtime';
import { getVerifyStageIds, listImplicitLineIds, readVerifyLineProgram, resolveVerifyLinePlan } from '../src/harness/verify-line';
import { lineProgramHash } from '../src/harness/lines';
import { readPolicyDigest } from '../src/core/proof';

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

// BE-3858: in a repo with the `verify` line and no verificationStages,
// `har env verify` runs that line (quick, or full plus the other required lines).

// Each test builds a repo and runs real stage scripts: slow under a loaded full verify.
jest.setTimeout(60_000);

const SURFACE_VARS = [
  'WORK_DIR',
  'ENV_FILE',
  'AGENT_ID',
  'HAR_AGENT_ID',
  'HAR_HARNESS_DIR',
  'HAR_DEFINITION_DIR',
  'HAR_STAGE_LOG_DIR',
  'HAR_VERIFY_STAGES',
  'HAR_VERIFY_LINE',
];
const saved: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

beforeEach(() => {
  for (const name of SURFACE_VARS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of SURFACE_VARS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

function writeScript(root: string, id: string, body: string): void {
  const file = path.join(root, '.har', 'stages', `${id}.sh`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
}

type Registry = { verificationStages?: string[]; stages: Array<Record<string, unknown>> };

function editStages(root: string, edit: (registry: Registry) => void): void {
  const file = path.join(root, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(registry);
  fs.writeFileSync(file, JSON.stringify(registry, null, 2) + '\n');
}

/** Point a line's gate at registered stages: [stageId, fromStation][]. */
function setGate(root: string, lineId: string, stages: Array<[string, string]>): void {
  const file = path.join(root, '.har', 'lines', lineId, 'line.json');
  const program = JSON.parse(fs.readFileSync(file, 'utf8'));
  program.gate.stages = stages.map(([id, fromStation]) => ({ id, fromStation, tier: 'full' }));
  fs.writeFileSync(file, JSON.stringify(program, null, 2) + '\n');
}

/**
 * A committed repo whose `verify` line runs `smoke` at quick and `unit` from
 * full, plus `other-line` (gate: `other-gate`) required at S1, and a slot
 * worktree for agent 1. `legacy` keeps a verificationStages list instead.
 */
function makeRepo(options: { legacy?: boolean; otherFails?: boolean } = {}): { main: string; slot: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-verify-line-')));
  tempDirs.push(base);
  const main = path.join(base, 'main');
  fs.mkdirSync(main);
  fs.writeFileSync(path.join(main, 'package.json'), '{"name":"app","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(main, { force: true, profile: 'cli' });
  writeScript(main, 'smoke', 'echo smoke');
  writeScript(main, 'unit', 'echo unit');
  writeScript(main, 'legacy', 'echo legacy');
  writeScript(main, 'other-gate', options.otherFails ? 'echo "other broke" >&2\nexit 1' : 'echo other');
  editStages(main, (registry) => {
    registry.stages = registry.stages.filter((stage) => !['test', 'custom'].includes(String(stage.kind)));
    for (const [id, tier] of [
      ['smoke', 'quick'],
      ['unit', 'full'],
      ['legacy', 'full'],
      ['other-gate', 'full'],
    ]) {
      registry.stages.push({ id, kind: 'test', tier, script: `stages/${id}.sh`, requiresAgentId: false });
    }
    if (options.legacy) registry.verificationStages = ['legacy'];
    else delete registry.verificationStages;
  });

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

  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 'har@test.local');
  git(main, 'config', 'user.name', 'har');
  git(main, 'config', 'commit.gpgsign', 'false');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');

  const slot = path.join(base, 'slot');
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
  return { main, slot };
}

describe('the verify pipeline plan', () => {
  it('quick runs the quick station, full every stage up to full, in gate order', () => {
    const { slot } = makeRepo();
    expect(resolveVerifyLinePlan(slot, { full: false })).toEqual({ lineId: 'verify', station: 'quick', stageIds: ['smoke'] });
    expect(resolveVerifyLinePlan(slot, { full: true })).toEqual({
      lineId: 'verify',
      station: 'full',
      stageIds: ['smoke', 'unit'],
    });
    expect(getVerifyStageIds(slot)).toEqual(['smoke', 'unit']);
  });

  it('is off while the repo still lists verificationStages', () => {
    const { slot } = makeRepo({ legacy: true });
    expect(resolveVerifyLinePlan(slot, { full: true })).toBeUndefined();
    expect(getVerifyStageIds(slot)).toEqual(['legacy']);
    const plan = buildVerifyPlan(slot, 1, ['--full'], process.env);
    expect(plan.shellCommand).toContain('unset HAR_VERIFY_STAGES HAR_VERIFY_LINE');
  });

  it("the verify policy digest is the verify line's program hash, and changes with its gate", () => {
    const { slot } = makeRepo();
    const before = readPolicyDigest(slot);
    expect(before).toBe(lineProgramHash(readVerifyLineProgram(slot)!));

    setGate(slot, 'verify', [['smoke', 'quick']]);
    const after = readPolicyDigest(slot);
    expect(after).toBe(lineProgramHash(readVerifyLineProgram(slot)!));
    expect(after).not.toBe(before);
  });

  it('a repo that lists verificationStages keeps the digest of .har/stages.json', () => {
    const { slot } = makeRepo({ legacy: true });
    const bytes = fs.readFileSync(path.join(slot, '.har', 'stages.json'));
    expect(readPolicyDigest(slot)).toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
  });

  it('hands the runner the station stage ids', () => {
    const { slot } = makeRepo();
    const plan = buildVerifyPlan(slot, 1, [], process.env);
    expect(plan.shellCommand).toContain(`export HAR_VERIFY_STAGES='["smoke"]'`);
    expect(plan.shellCommand).toContain(`export HAR_VERIFY_LINE='verify@quick'`);
  });

  it('leaves verify out when --pipeline is omitted, unless it is the only pipeline', () => {
    const { slot } = makeRepo();
    expect(listImplicitLineIds(slot)).toEqual(['other-line']);
    expect(resolveVerifyLineStation(slot, { station: 'S1' })).toEqual({ factoryLine: 'other-line', station: 'S1' });
    fs.rmSync(path.join(slot, '.har', 'lines', 'other-line'), { recursive: true });
    const ledgerFile = path.join(slot, '.har', 'lines.json');
    const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    ledger.lines = ledger.lines.filter((line: { id: string }) => line.id !== 'other-line');
    fs.writeFileSync(ledgerFile, JSON.stringify(ledger, null, 2));
    expect(listImplicitLineIds(slot)).toEqual(['verify']);
  });
});

describe('har env verify with the verify pipeline (BE-3858)', () => {
  it('quick runs verify@quick only and records it as the pipeline gate', async () => {
    const { main, slot } = makeRepo();
    const result = await runVerification({ repoPath: slot, agentId: 1, capture: true });

    expect(result.verification?.status).toBe('pass');
    expect(result.verification?.stages.map((stage) => stage.name)).toEqual(['smoke']);
    expect(result.verifyLine).toMatchObject({ lineId: 'verify', station: 'quick' });
    expect(result.requiredLines).toBeUndefined();
    expect(result.validation).toMatchObject({ full: false, factoryLine: 'verify', station: 'quick' });

    const [gate] = listLineGateRuns(main, { lineId: 'verify' });
    expect(gate).toMatchObject({ stationId: 'quick', pass: true, gateRunId: result.verifyLine?.gateRunId });
    expect(gate.stages.map((stage) => [stage.stageId, stage.fromStation, stage.status])).toEqual([
      ['smoke', 'quick', 'pass'],
    ]);
  });

  it('full runs verify@full, then the other required pipelines; the commit gate sees both', async () => {
    const { main, slot } = makeRepo();
    const result = await runVerification({ repoPath: slot, agentId: 1, full: true, capture: true });

    expect(result.code).toBe(0);
    expect(result.verification?.stages.map((stage) => stage.name)).toEqual(['smoke', 'unit']);
    expect(result.verifyLine).toMatchObject({ lineId: 'verify', station: 'full' });
    expect(result.validation).toMatchObject({ status: 'pass', full: true, factoryLine: 'verify', station: 'full' });
    expect(result.validation?.stageResults?.map((stage) => [stage.stageId, stage.addedBy])).toEqual([
      ['smoke', 'policy'],
      ['unit', 'policy'],
    ]);

    // verify is reused (it just passed on this tree); other-line runs.
    expect(result.requiredLines?.pass).toBe(true);
    const byLine = Object.fromEntries(result.requiredLines!.lines.map((line) => [line.lineId, line]));
    expect(byLine.verify.reusedFrom).toBe(result.verifyLine?.gateRunId);
    expect(byLine['other-line']).toMatchObject({ station: 'S1', pass: true });
    expect(byLine['other-line'].reusedFrom).toBeUndefined();

    const check = checkRequiredLines(slot, slot, result.validation!.treeHash);
    expect(check.satisfied).toBe(true);
    expect(listLineGateRuns(main, { lineId: 'other-line' })).toHaveLength(1);
  });

  it("full does not run the verify pipeline twice when a stage reads outside the tree", async () => {
    const { main, slot } = makeRepo();
    editStages(slot, (registry) => {
      registry.stages.find((stage) => stage.id === 'unit')!.reuse = false;
    });
    const result = await runVerification({ repoPath: slot, agentId: 1, full: true, capture: true });

    expect(result.requiredLines?.pass).toBe(true);
    const verify = result.requiredLines!.lines.find((line) => line.lineId === 'verify');
    expect(verify?.reusedFrom).toBe(result.verifyLine?.gateRunId);
    expect(listLineGateRuns(main, { lineId: 'verify' }).filter((run) => !run.reusedFrom)).toHaveLength(1);
  });

  it('full fails when another required pipeline fails', async () => {
    const { slot } = makeRepo({ otherFails: true });
    const result = await runVerification({ repoPath: slot, agentId: 1, full: true, capture: true });

    expect(result.verification?.status).toBe('pass');
    expect(result.requiredLines?.pass).toBe(false);
    expect(result.code).toBe(1);

    // The MCP result says fail in status too, not only in code and requiredLines.
    const mcp = JSON.parse(
      (await handleMcpToolCall('har_run_verification', { repo: slot, agentId: 1, full: true })).content[0].text,
    );
    expect(mcp).toMatchObject({ code: 1, verification: { status: 'fail' }, requiredLines: { pass: false } });
    const check = checkRequiredLines(slot, slot, result.validation!.treeHash);
    expect(check.lines.map((line) => [line.lineId, line.state])).toEqual([
      ['other-line', 'failed'],
      ['verify', 'passed'],
    ]);
  });

  it('complete --verify names the required line that failed, not the verify', async () => {
    const { main } = makeRepo({ otherFails: true });
    const result = await completeEnvironment({ repoPath: main, agentId: 1, verify: true, capture: true });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Required pipelines did not pass — session NOT completed.');
    expect(result.stderr).toContain('other-line@S1: FAILED');
    expect(result.stderr).not.toContain('Verification failed');
    expect(result.verification?.status).toBe('fail');
  });

  it('a failing verify pipeline runs no other pipeline', async () => {
    const { slot } = makeRepo();
    writeScript(slot, 'unit', 'echo "unit broke" >&2\nexit 1');
    const result = await runVerification({ repoPath: slot, agentId: 1, full: true, capture: true });

    expect(result.verification?.status).toBe('fail');
    expect(result.requiredLines).toBeUndefined();
    const check = checkRequiredLines(slot, slot, result.validation!.treeHash);
    expect(check.lines.find((line) => line.lineId === 'verify')?.state).toBe('failed');
  });

  it('a repo that lists verificationStages verifies exactly as before', async () => {
    const { main, slot } = makeRepo({ legacy: true });
    const result = await runVerification({ repoPath: slot, agentId: 1, full: true, capture: true });

    expect(result.verification?.stages.map((stage) => stage.name)).toEqual(['legacy']);
    expect(result.verifyLine).toBeUndefined();
    expect(result.requiredLines).toBeUndefined();
    expect(result.validation?.factoryLine ?? null).toBeNull();
    expect(listLineGateRuns(main, { lineId: 'verify' })).toEqual([]);
  });
});
