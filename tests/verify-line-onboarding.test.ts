import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { initHarness, maintainHarness } from '../src/core/harness';
import { checkRequiredLines } from '../src/core/line-results';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyLine, listInstalledLineIds } from '../src/harness/lines';
import { readLineLedger } from '../src/harness/line-ledger';
import { applyPlugin } from '../src/harness/plugins';
import { readCommittedStageRegistry } from '../src/harness/stages';
import { ensureVerifyLine } from '../src/harness/verification';
import { readVerifyLineProgram, resolveVerifyLinePlan } from '../src/harness/verify-line';

// BE-3857: onboarding creates a required `verify` line instead of writing a
// verificationStages list.

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-verify-line-init-')));
  tempDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'app', version: '1.0.0', scripts: { test: 'jest', lint: 'eslint .' } }) + '\n',
  );
  return dir;
}

/** The verify line's gate as `stage@station`. */
function gate(repoPath: string): string[] {
  return readVerifyLineProgram(repoPath)?.gate.stages.map((stage) => `${stage.id}@${stage.fromStation}`) ?? [];
}

const verifyLineFile = (repoPath: string) => path.join(repoPath, '.har', 'lines', 'verify', 'line.json');

describe('onboarding creates the verify pipeline (BE-3857)', () => {
  // Each profile's gate is the list its template used to write, in the same order.
  it.each([
    ['default', ['typecheck@quick', 'api-health@quick', 'unit-tests@full', 'lint@full', 'readiness@full']],
    ['cli', ['typecheck@quick', 'unit-tests@full', 'lint@full', 'readiness@full']],
  ] as const)('%s profile: a required verify pipeline and no verificationStages', async (profile, expected) => {
    const repo = makeRepo();
    await initHarness({ repoPath: repo, profile });

    expect(readCommittedStageRegistry(repo).verificationStages).toBeUndefined();
    expect(gate(repo)).toEqual(expected);
    expect(readVerifyLineProgram(repo)?.stations.map((station) => station.id)).toEqual(['quick', 'full']);
    expect(readLineLedger(repo, 'team')?.lines).toEqual([
      expect.objectContaining({ id: 'verify', source: 'local', stageIds: [], required: { station: 'full' } }),
    ]);
    expect(listInstalledLineIds(repo)).toEqual(['verify']);
    // The stage definitions stay in stages.json.
    const registered = readCommittedStageRegistry(repo).stages.map((stage) => stage.id);
    for (const entry of expected) expect(registered).toContain(entry.split('@')[0]);
    // No adaptation prompt for the line: the init prompt covers it.
    expect(fs.existsSync(path.join(repo, '.har', 'ADAPT-PROMPT-line-verify.md'))).toBe(false);
  });

  it('quick runs the quick-tier stages, full every stage', async () => {
    const repo = makeRepo();
    await initHarness({ repoPath: repo, profile: 'cli' });
    expect(resolveVerifyLinePlan(repo, { full: false })?.stageIds).toEqual(['typecheck']);
    expect(resolveVerifyLinePlan(repo, { full: true })?.stageIds).toEqual(['typecheck', 'unit-tests', 'lint', 'readiness']);
  });

  it('the commit gate needs verify@full on the change, as it needs a full verify today', async () => {
    const repo = makeRepo();
    await initHarness({ repoPath: repo, profile: 'cli' });
    const check = checkRequiredLines(repo, repo, '0'.repeat(40));
    expect(check.satisfied).toBe(false);
    expect(check.lines).toEqual([expect.objectContaining({ lineId: 'verify', requiredStation: 'full', state: 'not-run' })]);
  });

  it('leaves out the stages another pipeline registered', () => {
    const repo = makeRepo();
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    applyLine(repo, 'example-line');
    expect(readCommittedStageRegistry(repo).stages.some((stage) => stage.id === 'example-gate')).toBe(true);

    expect(ensureVerifyLine(repo)).toBe(true);
    expect(gate(repo)).not.toContain('example-gate@full');
    expect(gate(repo)).toEqual(['typecheck@quick', 'unit-tests@full', 'lint@full', 'readiness@full']);
  });

  it('does nothing when the pipeline exists or the repo still lists verificationStages', () => {
    const repo = makeRepo();
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    expect(ensureVerifyLine(repo)).toBe(true);
    const before = fs.readFileSync(verifyLineFile(repo), 'utf8');
    expect(ensureVerifyLine(repo)).toBe(false);
    expect(fs.readFileSync(verifyLineFile(repo), 'utf8')).toBe(before);

    const legacy = makeRepo();
    scaffoldHarnessBoilerplate(legacy, { force: true, profile: 'cli' });
    const registryFile = path.join(legacy, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    registry.verificationStages = ['typecheck'];
    fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2));
    expect(ensureVerifyLine(legacy)).toBe(false);
    expect(readVerifyLineProgram(legacy)).toBeNull();
  });
});

describe('maintain and add-plugin with the verify pipeline (BE-3857)', () => {
  it('maintain only reports a missing verify pipeline; --verify-line creates it, and leaves it alone after', async () => {
    const repo = makeRepo();
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    expect(readVerifyLineProgram(repo)).toBeNull();

    // A required line makes commits depend on it: plain maintain writes nothing.
    const plain = await maintainHarness({ repoPath: repo, finalize: false });
    expect(plain.verifyLine).toBe('missing');
    expect(readVerifyLineProgram(repo)).toBeNull();
    expect(readLineLedger(repo, 'team')).toBeNull();

    const asked = await maintainHarness({ repoPath: repo, finalize: false, verifyLine: true });
    expect(asked.verifyLine).toBe('created');
    expect(gate(repo)).toEqual(['typecheck@quick', 'unit-tests@full', 'lint@full', 'readiness@full']);

    // A stage the team removed from the line stays removed.
    const file = verifyLineFile(repo);
    const program = JSON.parse(fs.readFileSync(file, 'utf8'));
    program.gate.stages = program.gate.stages.filter((stage: { id: string }) => stage.id !== 'lint');
    fs.writeFileSync(file, JSON.stringify(program, null, 2) + '\n');
    const again = await maintainHarness({ repoPath: repo, finalize: false, verifyLine: true });
    expect(again.verifyLine).toBeUndefined();
    expect(gate(repo)).toEqual(['typecheck@quick', 'unit-tests@full', 'readiness@full']);
  });

  it('maintain moves a repo that lists verificationStages to the pipeline (BE-3859)', async () => {
    const repo = makeRepo();
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    const registryFile = path.join(repo, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    registry.verificationStages = ['typecheck', 'unit-tests'];
    fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2));

    await maintainHarness({ repoPath: repo, finalize: false });
    expect(readCommittedStageRegistry(repo).verificationStages).toBeUndefined();
    // Exactly the listed stages: maintain adds no default stage to a migrated line.
    expect(gate(repo)).toEqual(['typecheck@quick', 'unit-tests@full']);
  });

  it("add-plugin puts the plugin's stages on the pipeline's full station", async () => {
    const repo = makeRepo();
    await initHarness({ repoPath: repo, profile: 'cli' });
    applyPlugin(repo, 'gitleaks', { skipCi: true });

    expect(readCommittedStageRegistry(repo).verificationStages).toBeUndefined();
    expect(gate(repo)).toEqual(['typecheck@quick', 'unit-tests@full', 'lint@full', 'readiness@full', 'secrets-scan@full']);
  });
});
