import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';

// What runs and what is reused is under test: stub the stage runner.
jest.mock('../src/core/stage-run', () => ({ runStage: jest.fn() }));

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyLine } from '../src/harness/lines';
import { createLine } from '../src/harness/line-create';
import { runLineGate, runLineGates } from '../src/core/lines';
import { listLineGateRuns } from '../src/core/line-gates';
import { runStage } from '../src/core/stage-run';

const runStageMock = runStage as jest.Mock;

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

function sh(cwd: string, command: string): void {
  execSync(command, { cwd, stdio: 'ignore' });
}

/**
 * A committed git repo with team lines alpha-line (S1, S2) and beta-line (S1).
 * beta-line's gate also has alpha-line-gate: the stage the two lines share.
 */
function makeRepo(): string {
  const repoPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'line-gates-reuse-')));
  sh(repoPath, 'git init -q -b main');
  sh(repoPath, 'git config user.email har@test.local');
  sh(repoPath, 'git config user.name har');
  fs.writeFileSync(path.join(repoPath, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
  createLine(repoPath, { id: 'alpha-line', title: 'Alpha', stations: ['S1', 'S2'] });
  applyLine(repoPath, 'alpha-line');
  createLine(repoPath, { id: 'beta-line', title: 'Beta', stations: ['S1'] });
  applyLine(repoPath, 'beta-line');

  const programPath = path.join(repoPath, '.har', 'lines', 'beta-line', 'line.json');
  const program = JSON.parse(fs.readFileSync(programPath, 'utf8'));
  program.gate.stages.unshift({ id: 'alpha-line-gate', fromStation: 'S1', tier: 'full' });
  fs.writeFileSync(programPath, JSON.stringify(program, null, 2));

  const registryPath = path.join(repoPath, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  for (const stage of registry.stages) {
    if (['alpha-line-gate', 'beta-line-gate'].includes(stage.id)) stage.requiresAgentId = false;
  }
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));

  sh(repoPath, 'git add -A');
  sh(repoPath, 'git commit -q -m init');
  return repoPath;
}

const passed = () => ({ status: 'pass', durationMs: 1, data: { runId: crypto.randomUUID() } });
const failed = () => ({ status: 'fail', durationMs: 1, logs: [], data: { runId: crypto.randomUUID() } });
const ranStages = () => runStageMock.mock.calls.map(([options]) => options.stageId);

let repoPath: string;

beforeEach(() => {
  runStageMock.mockReset();
  runStageMock.mockImplementation(async () => passed());
  repoPath = makeRepo();
});

afterEach(() => {
  fs.rmSync(repoPath, { recursive: true, force: true });
});

describe('a stage several lines share, within one call', () => {
  it('runs once and counts for each line, marked reused', async () => {
    const result = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });

    expect(ranStages()).toEqual(['alpha-line-gate', 'beta-line-gate']);
    const alphaRun = result.lines[0].stages.find((s) => s.stageId === 'alpha-line-gate')!;
    const beta = result.lines[1];
    expect(beta.stages.map((s) => [s.stageId, s.status, s.reused ?? false])).toEqual([
      ['alpha-line-gate', 'pass', true],
      ['beta-line-gate', 'pass', false],
    ]);
    // The reused result points at the run that produced it.
    expect(beta.stages[0].runId).toBe(alphaRun.runId);
    expect(result.pass).toBe(true);
  });

  it('fails every line that has it when the shared stage fails', async () => {
    runStageMock.mockImplementation(async ({ stageId }) => (stageId === 'alpha-line-gate' ? failed() : passed()));

    const result = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });

    expect(ranStages().filter((id) => id === 'alpha-line-gate')).toHaveLength(1);
    expect(result.lines.map((l) => [l.lineId, l.pass])).toEqual([
      ['alpha-line', false],
      ['beta-line', false],
    ]);
    expect(result.pass).toBe(false);
  });
});

describe('a line that already passed on the tree, across calls', () => {
  it('runs nothing the second time, and everything again after a file change', async () => {
    const first = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });
    expect(first.lines.every((l) => l.reusedFrom === undefined)).toBe(true);
    runStageMock.mockClear();

    const second = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });
    expect(runStageMock).not.toHaveBeenCalled();
    expect(second.lines.map((l) => l.reusedFrom)).toEqual(first.lines.map((l) => l.gateRunId));
    expect(second.pass).toBe(true);
    // Its record points at the gate run that passed, with that run's stages.
    const record = listLineGateRuns(repoPath, { lineId: 'beta-line' }).find(
      (run) => run.gateRunId === second.lines[1].gateRunId,
    );
    expect(record).toMatchObject({ reusedFrom: first.lines[1].gateRunId, pass: true });
    expect(record?.stages.every((s) => s.reused)).toBe(true);

    fs.writeFileSync(path.join(repoPath, 'changed.txt'), 'x\n');
    const third = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });
    expect(ranStages()).toEqual(['alpha-line-gate', 'beta-line-gate']);
    expect(third.lines.every((l) => l.reusedFrom === undefined)).toBe(true);
  });

  it('counts a pass at a later station, never an earlier one', async () => {
    // Passed S2: S1 is covered (its stages are a subset).
    const s2 = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S2' });
    runStageMock.mockClear();
    const s1 = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S1' });
    expect(s1.reusedFrom).toBe(s2.gateRunId);
    expect(runStageMock).not.toHaveBeenCalled();

    // On a new tree, passing only S1 does not cover S2.
    fs.writeFileSync(path.join(repoPath, 'changed.txt'), 'x\n');
    await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S1' });
    runStageMock.mockClear();
    const s2Again = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S2' });
    expect(s2Again.reusedFrom).toBeUndefined();
    expect(runStageMock).toHaveBeenCalled();
  });

  it('does not reuse a failed or skipped run', async () => {
    runStageMock.mockImplementation(async () => failed());
    await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });
    runStageMock.mockImplementation(async () => passed());
    const again = await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });
    expect(again.reusedFrom).toBeUndefined();
    expect(again.pass).toBe(true);
  });

  it('runs again when the gate now needs a stage the earlier pass did not run', async () => {
    // A personal line's program lives in ignored .har/local/: editing it leaves the tree unchanged.
    createLine(repoPath, { id: 'mine-line', title: 'Mine', stations: ['S1'], scope: 'personal' });
    applyLine(repoPath, 'mine-line', { scope: 'personal' });
    await runLineGate({ repoPath, lineId: 'mine-line', station: 'S1', agentId: 1 });
    expect(ranStages()).toEqual(['mine-line-gate']);

    const programPath = path.join(repoPath, '.har', 'local', 'lines', 'mine-line', 'line.json');
    const program = JSON.parse(fs.readFileSync(programPath, 'utf8'));
    program.gate.stages.unshift({ id: 'alpha-line-gate', fromStation: 'S1', tier: 'full' });
    fs.writeFileSync(programPath, JSON.stringify(program, null, 2));
    runStageMock.mockClear();

    const widened = await runLineGate({ repoPath, lineId: 'mine-line', station: 'S1', agentId: 1 });
    expect(widened.reusedFrom).toBeUndefined();
    expect(ranStages()).toEqual(['alpha-line-gate', 'mine-line-gate']);

    runStageMock.mockClear();
    const again = await runLineGate({ repoPath, lineId: 'mine-line', station: 'S1', agentId: 1 });
    expect(again.reusedFrom).toBe(widened.gateRunId);
    expect(runStageMock).not.toHaveBeenCalled();
  });

  it('never reuses a single stage across calls', async () => {
    // alpha passed on this tree; beta has not run. beta reruns the shared stage.
    await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S2' });
    runStageMock.mockClear();
    const beta = await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });
    expect(ranStages()).toEqual(['alpha-line-gate', 'beta-line-gate']);
    expect(beta.stages.some((s) => s.reused)).toBe(false);
  });
});

describe('--rerun', () => {
  it('turns off both kinds of reuse', async () => {
    await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });
    runStageMock.mockClear();

    const result = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'], rerun: true });

    expect(ranStages()).toEqual(['alpha-line-gate', 'alpha-line-gate', 'beta-line-gate']);
    expect(result.lines.every((l) => l.reusedFrom === undefined)).toBe(true);
    expect(result.lines.flatMap((l) => l.stages).some((s) => s.reused)).toBe(false);
  });
});

describe('a stage that reads input outside the tree (reuse: false)', () => {
  function markReadsOutsideTree(stageId: string): void {
    const registryPath = path.join(repoPath, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    registry.stages.find((stage: { id: string }) => stage.id === stageId).reuse = false;
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
  }

  it('makes every line that needs it run again on the same tree', async () => {
    markReadsOutsideTree('alpha-line-gate');
    await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });
    runStageMock.mockClear();

    const second = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });

    // Both lines need alpha-line-gate: both run (the stage itself once, shared in the call).
    expect(ranStages()).toEqual(['alpha-line-gate', 'beta-line-gate']);
    expect(second.lines.every((l) => l.reusedFrom === undefined)).toBe(true);
  });

  it('leaves a pipeline without such a stage reusable', async () => {
    markReadsOutsideTree('beta-line-gate');
    await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });
    runStageMock.mockClear();

    const second = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });

    // alpha-line is reused; beta-line runs whole (a single stage is never reused across calls).
    expect(ranStages()).toEqual(['alpha-line-gate', 'beta-line-gate']);
    expect(second.lines[0].reusedFrom).toBeDefined();
    expect(second.lines[1].reusedFrom).toBeUndefined();
  });

  it('reuses a gate run the same command just made (freshGateRunIds)', async () => {
    markReadsOutsideTree('alpha-line-gate');
    const first = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S2' });
    runStageMock.mockClear();

    const second = await runLineGates({ repoPath, lineIds: ['alpha-line'], freshGateRunIds: [first.gateRunId] });

    expect(runStageMock).not.toHaveBeenCalled();
    expect(second.lines[0].reusedFrom).toBe(first.gateRunId);
  });
});
