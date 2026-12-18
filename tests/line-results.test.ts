import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';

// The gate's bookkeeping is under test, not the stages: stub the runner.
jest.mock('../src/core/stage-run', () => ({ runStage: jest.fn() }));

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyLine } from '../src/harness/lines';
import { createLine } from '../src/harness/line-create';
import { computeWorktreeSnapshot } from '../src/core/change-batch';
import { runLineGate } from '../src/core/lines';
import {
  findLineTreeResults,
  getLineStationResult,
  recordLineTreeResult,
} from '../src/core/line-results';
import { writeSlotRegistry } from '../src/core/slot-registry';
import { listValidations } from '../src/core/validations';
import { runStage } from '../src/core/stage-run';

const runStageMock = runStage as jest.Mock;

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function tempDir(name: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
}

function gitInit(dir: string): void {
  sh(dir, 'git init -q -b main');
  sh(dir, 'git config user.email har@test.local');
  sh(dir, 'git config user.name har');
}

/** A committed git repo with a scaffolded harness and two team lines. */
function makeRepo(): string {
  const repoPath = tempDir('line-results');
  gitInit(repoPath);
  fs.writeFileSync(path.join(repoPath, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
  applyLine(repoPath, 'example-line');
  createLine(repoPath, { id: 'alpha-line', title: 'Alpha', stations: ['S1', 'S2'] });
  applyLine(repoPath, 'alpha-line');
  // Let the scaffolded gate stage run outside a slot too.
  const registryPath = path.join(repoPath, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  for (const stage of registry.stages) if (stage.id === 'alpha-line-gate') stage.requiresAgentId = false;
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
  sh(repoPath, 'git add -A');
  sh(repoPath, 'git commit -q -m init');
  return repoPath;
}

const result = (status: 'pass' | 'fail' | 'skipped') => ({
  status,
  gateRunId: crypto.randomUUID(),
  scope: 'team' as const,
  finishedAt: new Date().toISOString(),
});

let repoPath: string;

beforeEach(() => {
  runStageMock.mockReset();
  repoPath = makeRepo();
});

afterEach(() => {
  fs.rmSync(repoPath, { recursive: true, force: true });
});

describe('pipeline results per tree', () => {
  it('keys a result by the working-tree hash and keeps other pipelines and stations', () => {
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'changed\n');
    const { treeHash } = computeWorktreeSnapshot(repoPath);

    recordLineTreeResult({ checkoutDir: repoPath, harnessRoot: repoPath, lineId: 'alpha-line', stationId: 'S1', result: result('pass') });
    recordLineTreeResult({ checkoutDir: repoPath, harnessRoot: repoPath, lineId: 'alpha-line', stationId: 'S2', result: result('fail') });
    const recorded = recordLineTreeResult({
      checkoutDir: repoPath,
      harnessRoot: repoPath,
      lineId: 'example-line',
      stationId: 'S3',
      result: result('pass'),
    });

    expect(recorded?.treeHash).toBe(treeHash);
    expect(fs.existsSync(path.join(repoPath, '.har', 'validations', 'lines', `${treeHash}.json`))).toBe(true);
    const stored = findLineTreeResults(repoPath, treeHash);
    expect(getLineStationResult(stored, 'alpha-line', 'S1')?.status).toBe('pass');
    expect(getLineStationResult(stored, 'alpha-line', 'S2')?.status).toBe('fail');
    expect(getLineStationResult(stored, 'example-line', 'S3')?.status).toBe('pass');
    // Not a validation record: verify's store does not list it.
    expect(listValidations(repoPath)).toEqual([]);
  });

  it('a changed tree has no results', () => {
    recordLineTreeResult({ checkoutDir: repoPath, harnessRoot: repoPath, lineId: 'alpha-line', stationId: 'S1', result: result('pass') });
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'changed after the gate\n');
    expect(findLineTreeResults(repoPath, computeWorktreeSnapshot(repoPath).treeHash)).toBeUndefined();
  });

  it('records nothing outside a git checkout root', () => {
    const plain = tempDir('not-a-repo');
    expect(
      recordLineTreeResult({ checkoutDir: plain, harnessRoot: plain, lineId: 'alpha-line', stationId: 'S1', result: result('pass') }),
    ).toBeUndefined();
    fs.rmSync(plain, { recursive: true, force: true });
  });
});

describe('runLineGate records its result for the tree', () => {
  it('records pass and fail per station', async () => {
    runStageMock.mockResolvedValue({ status: 'pass', durationMs: 1, data: { runId: crypto.randomUUID() } });
    const passed = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S1' });
    runStageMock.mockResolvedValue({ status: 'fail', durationMs: 1, logs: [], data: {} });
    const failed = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S2' });

    expect(passed.treeHash).toBe(computeWorktreeSnapshot(repoPath).treeHash);
    expect(failed.treeHash).toBe(passed.treeHash);
    const stored = findLineTreeResults(repoPath, passed.treeHash as string);
    expect(getLineStationResult(stored, 'alpha-line', 'S1')).toMatchObject({
      status: 'pass',
      gateRunId: passed.gateRunId,
      scope: 'team',
    });
    expect(getLineStationResult(stored, 'alpha-line', 'S2')).toMatchObject({
      status: 'fail',
      gateRunId: failed.gateRunId,
    });
  });

  it('records a skipped gate as skipped, not passed', async () => {
    const programPath = path.join(repoPath, '.har', 'lines', 'alpha-line', 'line.json');
    const program = JSON.parse(fs.readFileSync(programPath, 'utf8'));
    program.gate.optInEnv = 'HAR_TEST_LINE_RESULTS_OPT_IN';
    fs.writeFileSync(programPath, JSON.stringify(program, null, 2));
    delete process.env.HAR_TEST_LINE_RESULTS_OPT_IN;

    const gate = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S1' });

    expect(gate.skipped).toBe(true);
    expect(getLineStationResult(findLineTreeResults(repoPath, gate.treeHash as string), 'alpha-line', 'S1')?.status).toBe(
      'skipped',
    );
  });

  it('records a nested harness gate against the git checkout root, as verify and the commit gate key it', async () => {
    // A monorepo like this one: a root harness, and control/ with its own.
    const root = tempDir('line-results-nested');
    gitInit(root);
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"root","version":"1.0.0"}\n');
    scaffoldHarnessBoilerplate(root, { force: true, profile: 'cli' });
    const nested = path.join(root, 'control');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'package.json'), '{"name":"c","version":"1.0.0"}\n');
    scaffoldHarnessBoilerplate(nested, { force: true, profile: 'cli' });
    createLine(nested, { id: 'alpha-line', title: 'Alpha', stations: ['S1'] });
    applyLine(nested, 'alpha-line');
    const registryPath = path.join(nested, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    for (const stage of registry.stages) if (stage.id === 'alpha-line-gate') stage.requiresAgentId = false;
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
    sh(root, 'git add -A');
    sh(root, 'git commit -q -m init');
    runStageMock.mockResolvedValue({ status: 'pass', durationMs: 1, data: { runId: crypto.randomUUID() } });

    const gate = await runLineGate({ repoPath: nested, lineId: 'alpha-line', station: 'S1' });

    expect(gate.treeHash).toBe(computeWorktreeSnapshot(root).treeHash);
    expect(getLineStationResult(findLineTreeResults(root, gate.treeHash as string), 'alpha-line', 'S1')?.status).toBe(
      'pass',
    );
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('records nothing for a nested harness whose checkout root has no .har/', async () => {
    const root = tempDir('line-results-nested-only');
    gitInit(root);
    const nested = path.join(root, 'control');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'package.json'), '{"name":"c","version":"1.0.0"}\n');
    scaffoldHarnessBoilerplate(nested, { force: true, profile: 'cli' });
    createLine(nested, { id: 'alpha-line', title: 'Alpha', stations: ['S1'] });
    applyLine(nested, 'alpha-line');
    const registryPath = path.join(nested, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    for (const stage of registry.stages) if (stage.id === 'alpha-line-gate') stage.requiresAgentId = false;
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
    sh(root, 'git add -A');
    sh(root, 'git commit -q -m init');
    runStageMock.mockResolvedValue({ status: 'pass', durationMs: 1, data: { runId: crypto.randomUUID() } });

    const gate = await runLineGate({ repoPath: nested, lineId: 'alpha-line', station: 'S1' });

    expect(gate.treeHash).toBeUndefined();
    expect(fs.existsSync(path.join(root, '.har'))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('records a slot gate against the slot worktree tree, mirrored to the main checkout', async () => {
    const workDir = tempDir('line-results-slot');
    sh(repoPath, `git worktree add -q -b slot-1 ${workDir}`);
    fs.writeFileSync(path.join(workDir, 'feature.txt'), 'slot change\n');
    writeSlotRegistry(repoPath, {
      agentId: 1,
      projectName: 't',
      mode: 'worktree',
      workDir,
      worktreePath: workDir,
      notifyControl: false,
    });
    runStageMock.mockResolvedValue({ status: 'pass', durationMs: 1, data: { runId: crypto.randomUUID() } });

    const gate = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S1', agentId: 1 });

    const slotTree = computeWorktreeSnapshot(workDir).treeHash;
    expect(gate.treeHash).toBe(slotTree);
    expect(getLineStationResult(findLineTreeResults(workDir, slotTree), 'alpha-line', 'S1')?.status).toBe('pass');
    expect(getLineStationResult(findLineTreeResults(repoPath, slotTree), 'alpha-line', 'S1')?.status).toBe('pass');
    fs.rmSync(workDir, { recursive: true, force: true });
  });
});
