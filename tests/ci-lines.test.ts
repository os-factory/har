import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';

// How CI checks lines (BE-3860) is under test: stub the stage runner.
jest.mock('../src/core/stage-run', () => ({ runStage: jest.fn() }));

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyLine } from '../src/harness/lines';
import { createLine } from '../src/harness/line-create';
import { requireLine } from '../src/harness/line-require';
import { resolveCiLineCheck, runLineGates } from '../src/core/lines';
import { runStage } from '../src/core/stage-run';
import { CiConfigSchema, HarnessStageRegistrySchema } from '../src/harness/schema';
import { isCi } from '../src/utils/ci';

const runStageMock = runStage as jest.Mock;
const savedCi = process.env.CI;

function sh(cwd: string, command: string): void {
  execSync(command, { cwd, stdio: 'ignore' });
}

/** A committed repo with one required team line, alpha-line (S1). */
function makeRepo(): string {
  const repoPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ci-lines-')));
  sh(repoPath, 'git init -q -b main');
  sh(repoPath, 'git config user.email har@test.local');
  sh(repoPath, 'git config user.name har');
  fs.writeFileSync(path.join(repoPath, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
  createLine(repoPath, { id: 'alpha-line', title: 'Alpha', stations: ['S1'] });
  applyLine(repoPath, 'alpha-line');
  requireLine(repoPath, 'alpha-line');
  const registryPath = path.join(repoPath, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  for (const stage of registry.stages) if (stage.id === 'alpha-line-gate') stage.requiresAgentId = false;
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
  sh(repoPath, 'git add -A');
  sh(repoPath, 'git commit -q -m init');
  return repoPath;
}

let repoPath: string;

beforeEach(() => {
  runStageMock.mockReset();
  runStageMock.mockImplementation(async () => ({ status: 'pass', durationMs: 1, data: { runId: crypto.randomUUID() } }));
  repoPath = makeRepo();
});

afterEach(() => {
  fs.rmSync(repoPath, { recursive: true, force: true });
  if (savedCi === undefined) delete process.env.CI;
  else process.env.CI = savedCi;
});

describe('the ci setting', () => {
  it('defaults to rerun with requireLines off, and accepts no other pipelines value yet', () => {
    expect(CiConfigSchema.parse({})).toEqual({ lines: 'rerun', requireLines: false });
    expect(CiConfigSchema.parse({ requireLines: true })).toEqual({ lines: 'rerun', requireLines: true });
    expect(HarnessStageRegistrySchema.safeParse({ stages: [], ci: { lines: 'rerun' } }).success).toBe(true);
    expect(HarnessStageRegistrySchema.safeParse({ stages: [], ci: { lines: 'proofs' } }).success).toBe(false);
  });

  it('applies in CI only', () => {
    expect(isCi({ CI: 'true' })).toBe(true);
    expect(isCi({ CI: '1' })).toBe(true);
    expect(isCi({ CI: 'false' })).toBe(false);
    expect(isCi({ CI: '0' })).toBe(false);
    expect(isCi({})).toBe(false);
    expect(resolveCiLineCheck(repoPath, { CI: 'true' })).toBe('rerun');
    expect(resolveCiLineCheck(repoPath, {})).toBeUndefined();
  });
});

describe('har pipeline gate in CI', () => {
  it('runs a required pipeline again where a local run takes the earlier pass on the tree', async () => {
    delete process.env.CI;
    await runLineGates({ repoPath });
    expect(runStageMock).toHaveBeenCalledTimes(1);

    // Locally: the pass on this exact tree is reused.
    const local = await runLineGates({ repoPath });
    expect(local.lines[0].reusedFrom).toBeDefined();
    expect(local.ciLines).toBeUndefined();
    expect(runStageMock).toHaveBeenCalledTimes(1);

    // In CI: the line runs again.
    process.env.CI = 'true';
    const ci = await runLineGates({ repoPath });
    expect(ci.lines[0].reusedFrom).toBeUndefined();
    expect(ci.ciLines).toBe('rerun');
    expect(ci.pass).toBe(true);
    expect(runStageMock).toHaveBeenCalledTimes(2);

    // Still in CI: a run this same command just made counts (verify --full's verify line).
    const fresh = await runLineGates({ repoPath, freshGateRunIds: [ci.lines[0].gateRunId] });
    expect(fresh.lines[0].reusedFrom).toBe(ci.lines[0].gateRunId);
    expect(runStageMock).toHaveBeenCalledTimes(2);
  });

  it('warns when there is no required pipeline to check, fails with ci.requireLines, and says how to fix it', async () => {
    const ledgerPath = path.join(repoPath, '.har', 'lines.json');
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    for (const line of ledger.lines) delete line.required;
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));

    delete process.env.CI;
    expect((await runLineGates({ repoPath })).pass).toBe(true);

    process.env.CI = 'true';
    // Internal callers (verify --full, complete) are not affected.
    expect((await runLineGates({ repoPath })).pass).toBe(true);
    // Default: a warning, and the CI step still passes.
    const warned = await runLineGates({ repoPath, requireLinesInCi: true });
    expect(warned).toMatchObject({ pass: true, warning: true, ciLines: 'rerun' });
    expect(warned.message).toContain('har pipeline require');
    expect(warned.message).toContain('"requireLines": true');

    // ci.requireLines: true makes it a failure.
    const registryPath = path.join(repoPath, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    registry.ci = { lines: 'rerun', requireLines: true };
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
    const none = await runLineGates({ repoPath, requireLinesInCi: true });
    expect(none).toMatchObject({ pass: false, ciLines: 'rerun' });
    expect(none.warning).toBeUndefined();
    expect(none.message).toContain('har pipeline require');

    registry.verificationStages = ['typecheck'];
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
    expect((await runLineGates({ repoPath, requireLinesInCi: true })).message).toContain('har env maintain');

    // Outside CI, ci.requireLines changes nothing.
    delete process.env.CI;
    expect((await runLineGates({ repoPath, requireLinesInCi: true })).pass).toBe(true);
    process.env.CI = 'true';

    // Named lines are not affected.
    expect((await runLineGates({ repoPath, lineIds: ['alpha-line'], requireLinesInCi: true })).pass).toBe(true);
    expect(runStageMock).toHaveBeenCalledTimes(1);
  });

  it('fails when a required pipeline fails', async () => {
    process.env.CI = 'true';
    runStageMock.mockImplementation(async () => ({ status: 'fail', durationMs: 1, logs: [], data: {} }));
    const result = await runLineGates({ repoPath });
    expect(result.pass).toBe(false);
  });
});
