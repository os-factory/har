import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Which lines run, in what order, and how their results combine is under test: stub the runner.
jest.mock('../src/core/stage-run', () => ({ runStage: jest.fn() }));

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyLine } from '../src/harness/lines';
import { createLine } from '../src/harness/line-create';
import { requireLine } from '../src/harness/line-require';
import { runLineGates } from '../src/core/lines';
import { runStage } from '../src/core/stage-run';

const runStageMock = runStage as jest.Mock;

function patchRegistry(repoPath: string, stageIds: string[]): void {
  const registryPath = path.join(repoPath, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  for (const stage of registry.stages) if (stageIds.includes(stage.id)) stage.requiresAgentId = false;
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
}

/** Team lines alpha-line (S1, S2) and beta-line (S1), plus example-line (S1–S3, gate from S2). */
function makeRepo(): string {
  const repoPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'line-gates-multi-')));
  fs.writeFileSync(path.join(repoPath, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
  applyLine(repoPath, 'example-line');
  createLine(repoPath, { id: 'alpha-line', title: 'Alpha', stations: ['S1', 'S2'] });
  applyLine(repoPath, 'alpha-line');
  createLine(repoPath, { id: 'beta-line', title: 'Beta', stations: ['S1'] });
  applyLine(repoPath, 'beta-line');
  patchRegistry(repoPath, ['alpha-line-gate', 'beta-line-gate']);
  return repoPath;
}

const passed = () => ({ status: 'pass', durationMs: 1, data: { runId: crypto.randomUUID() } });
const failed = () => ({ status: 'fail', durationMs: 1, logs: [], data: {} });
/** Stage ids runStage was called with, in order. */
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

describe('runLineGates: required pipelines by default', () => {
  it('runs nothing and passes when no pipeline is required (outside CI)', async () => {
    const savedCi = process.env.CI;
    delete process.env.CI;
    const result = await runLineGates({ repoPath });
    if (savedCi !== undefined) process.env.CI = savedCi;
    expect(result).toMatchObject({ selection: 'required', targets: [], lines: [], pass: true });
    expect(result.message).toContain('No required pipelines');
    expect(runStageMock).not.toHaveBeenCalled();
  });

  it('runs a required pipeline up to its required station only', async () => {
    requireLine(repoPath, 'alpha-line', 'S1');
    const result = await runLineGates({ repoPath });
    expect(result.targets).toEqual([{ lineId: 'alpha-line', station: 'S1', required: true }]);
    expect(result.lines.map((l) => [l.lineId, l.station, l.pass])).toEqual([['alpha-line', 'S1', true]]);
    expect(ranStages()).toEqual(['alpha-line-gate']);
    expect(result.pass).toBe(true);
  });

  it('runs every required pipeline even when one fails, and fails overall', async () => {
    requireLine(repoPath, 'alpha-line');
    requireLine(repoPath, 'beta-line');
    runStageMock.mockImplementation(async ({ stageId }) => (stageId === 'alpha-line-gate' ? failed() : passed()));

    const result = await runLineGates({ repoPath });

    expect(result.lines.map((l) => [l.lineId, l.pass])).toEqual([
      ['alpha-line', false],
      ['beta-line', true],
    ]);
    expect(result.pass).toBe(false);
  });

  it('counts a skipped required pipeline as not passed', async () => {
    const programPath = path.join(repoPath, '.har', 'lines', 'beta-line', 'line.json');
    const program = JSON.parse(fs.readFileSync(programPath, 'utf8'));
    program.gate.optInEnv = 'HAR_TEST_MULTI_OPT_IN';
    fs.writeFileSync(programPath, JSON.stringify(program, null, 2));
    delete process.env.HAR_TEST_MULTI_OPT_IN;
    requireLine(repoPath, 'beta-line');

    const result = await runLineGates({ repoPath });
    expect(result.lines[0]).toMatchObject({ lineId: 'beta-line', skipped: true });
    expect(result.pass).toBe(false);

    const forced = await runLineGates({ repoPath, force: true });
    expect(forced.lines[0]).toMatchObject({ skipped: false, pass: true });
    expect(forced.pass).toBe(true);
  });
});

describe('runLineGates: named and all pipelines', () => {
  it('runs each named pipeline to its last station, in the order given', async () => {
    const result = await runLineGates({ repoPath, lineIds: ['beta-line', 'alpha-line', 'beta-line'] });
    expect(result.selection).toBe('named');
    expect(result.targets.map((t) => [t.lineId, t.station])).toEqual([
      ['beta-line', 'S1'],
      ['alpha-line', 'S2'],
    ]);
    expect(result.pass).toBe(true);
  });

  it('runs one named pipeline up to the given station', async () => {
    const result = await runLineGates({ repoPath, lineIds: ['example-line'], station: 'S1' });
    // example-gate starts at S2: nothing is required at S1.
    expect(result.lines[0]).toMatchObject({ lineId: 'example-line', station: 'S1', stages: [], pass: true });
  });

  it('refuses a station with several lines, and --all with --pipeline', async () => {
    await expect(runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'], station: 'S1' })).rejects.toThrow(
      'exactly one --pipeline',
    );
    await expect(runLineGates({ repoPath, lineIds: ['alpha-line'], all: true })).rejects.toThrow('either --all or --pipeline');
  });

  it('--all runs every team pipeline but no personal pipeline', async () => {
    createLine(repoPath, { id: 'mine-line', title: 'Mine', stations: ['S1'], scope: 'personal' });
    applyLine(repoPath, 'mine-line', { scope: 'personal' });
    const result = await runLineGates({ repoPath, all: true, agentId: 1 });
    expect(result.selection).toBe('all');
    expect(result.targets.map((t) => t.lineId)).toEqual(['alpha-line', 'beta-line', 'example-line']);
  });

  it('runs a named personal pipeline', async () => {
    createLine(repoPath, { id: 'mine-line', title: 'Mine', stations: ['S1'], scope: 'personal' });
    applyLine(repoPath, 'mine-line', { scope: 'personal' });
    const result = await runLineGates({ repoPath, lineIds: ['mine-line'], agentId: 1 });
    expect(result.lines[0]).toMatchObject({ lineId: 'mine-line', scope: 'personal', pass: true });
    expect(result.targets[0].required).toBe(false);
  });

  it('reports a line that cannot run and still runs the others', async () => {
    // example-gate needs a slot; without --agent its line cannot run.
    const result = await runLineGates({ repoPath, lineIds: ['example-line', 'beta-line'] });
    expect(result.errors).toEqual([
      expect.objectContaining({ lineId: 'example-line', station: 'S3', error: expect.stringContaining('--agent') }),
    ]);
    expect(result.lines.map((l) => l.lineId)).toEqual(['beta-line']);
    expect(result.pass).toBe(false);
  });

  it('refuses a line that is not installed', async () => {
    await expect(runLineGates({ repoPath, lineIds: ['nope-line'] })).rejects.toThrow('Pipeline not installed: nope-line');
  });
});
