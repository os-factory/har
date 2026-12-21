import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { maintainHarness } from '../src/core/harness';
import { checkCommitGate } from '../src/core/hooks';
import { checkRequiredLines } from '../src/core/line-results';
import { recordValidation } from '../src/core/validations';
import { computeWorktreeSnapshot } from '../src/core/change-batch';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { createLine } from '../src/harness/line-create';
import { readLineLedger } from '../src/harness/line-ledger';
import { requireLine } from '../src/harness/line-require';
import { applyLine, listInstalledLineIds, readInstalledLineProgram } from '../src/harness/lines';
import { runDoctor } from '../src/harness/doctor';
import { readCommittedStageRegistry } from '../src/harness/stages';
import { migrateVerificationStagesToVerifyLine } from '../src/harness/verify-line-migration';
import { readVerifyLineProgram } from '../src/harness/verify-line';

// BE-3859: upgrading a repo that lists verificationStages moves it to the verify line.

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

type Registry = { verificationStages?: string[]; stages: unknown[]; commitGate?: unknown };

function patchRegistry(repo: string, patch: (registry: Registry) => void): void {
  const file = path.join(repo, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  patch(registry);
  fs.writeFileSync(file, JSON.stringify(registry, null, 2) + '\n');
}

/** A 2.0-shaped harness: the cli profile with a verificationStages list and no verify line. */
function makeRepo(list: string[] = ['typecheck', 'unit-tests', 'lint', 'readiness'], git = false): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-verify-migrate-')));
  tempDirs.push(dir);
  if (git) {
    sh(dir, 'git init -q -b main');
    sh(dir, 'git config user.email har@test.local');
    sh(dir, 'git config user.name har');
  }
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(dir, { force: true, profile: 'cli' });
  patchRegistry(dir, (registry) => {
    registry.verificationStages = list;
  });
  if (git) {
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m init');
  }
  return dir;
}

const gate = (repo: string) =>
  readVerifyLineProgram(repo)?.gate.stages.map((stage) => `${stage.id}@${stage.fromStation}`) ?? [];

describe('migrateVerificationStagesToVerifyLine', () => {
  it('moves the default list to the verify pipeline, required at full, and removes the list', () => {
    const repo = makeRepo();
    const result = migrateVerificationStagesToVerifyLine(repo);

    expect(result).toEqual({
      migrated: true,
      stageIds: ['typecheck', 'unit-tests', 'lint', 'readiness'],
      renamed: [],
      unknownStageIds: [],
    });
    expect(gate(repo)).toEqual(['typecheck@quick', 'unit-tests@full', 'lint@full', 'readiness@full']);
    expect(readCommittedStageRegistry(repo).verificationStages).toBeUndefined();
    expect(readLineLedger(repo, 'team')?.lines).toEqual([
      expect.objectContaining({ id: 'verify', required: { station: 'full' } }),
    ]);
  });

  it('keeps custom stages, tiers and list order, and adds no stage', () => {
    const repo = makeRepo(['smoke', 'unit-tests', 'fast-lint']);
    patchRegistry(repo, (registry) => {
      registry.stages.push(
        { id: 'smoke', kind: 'custom', tier: 'full', description: 'Smoke', command: 'true' },
        { id: 'fast-lint', kind: 'test', tier: 'quick', description: 'Fast lint', command: 'true' },
      );
    });
    migrateVerificationStagesToVerifyLine(repo);
    // fast-lint is quick even though it comes last; nothing else (typecheck, lint, readiness) is added.
    expect(gate(repo)).toEqual(['smoke@full', 'unit-tests@full', 'fast-lint@quick']);
  });

  it('keeps commitGate as it was, including off', () => {
    const repo = makeRepo();
    patchRegistry(repo, (registry) => {
      registry.commitGate = { enabled: false, mode: 'warn', scope: 'all' };
    });
    migrateVerificationStagesToVerifyLine(repo);
    expect(readCommittedStageRegistry(repo).commitGate).toEqual({ enabled: false, mode: 'warn', scope: 'all' });
  });

  it('renames an existing verify pipeline and keeps it required', () => {
    const repo = makeRepo();
    createLine(repo, { id: 'verify', title: 'Our verify', stations: ['S1', 'S2'] });
    applyLine(repo, 'verify');
    requireLine(repo, 'verify', 'S1');

    const result = migrateVerificationStagesToVerifyLine(repo);

    expect(result.renamed).toEqual([{ from: 'verify', to: 'verify-team', scope: 'team' }]);
    expect(listInstalledLineIds(repo).sort()).toEqual(['verify', 'verify-team']);
    const renamed = readInstalledLineProgram(repo, 'verify-team', 'team');
    expect(renamed).toMatchObject({ id: 'verify-team', title: 'Our verify' });
    expect(readLineLedger(repo, 'team')?.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'verify-team',
          spec: 'verify-team',
          programPath: '.har/lines/verify-team/line.json',
          required: { station: 'S1' },
        }),
        expect.objectContaining({ id: 'verify', required: { station: 'full' } }),
      ]),
    );
    expect(fs.existsSync(path.join(repo, '.har', 'ADAPT-PROMPT-line-verify-team.md'))).toBe(true);
    expect(fs.existsSync(path.join(repo, '.har', 'ADAPT-PROMPT-line-verify.md'))).toBe(false);
    expect(gate(repo)).toEqual(['typecheck@quick', 'unit-tests@full', 'lint@full', 'readiness@full']);
  });

  it("adds a list written back next to HAR's own verify pipeline to that line, and never renames it", () => {
    const repo = makeRepo();
    migrateVerificationStagesToVerifyLine(repo);
    // An agent following old docs writes the list back, with one new stage.
    patchRegistry(repo, (registry) => {
      registry.stages.push({ id: 'semgrep', kind: 'test', command: 'echo semgrep' });
      registry.verificationStages = ['lint', 'semgrep'];
    });

    const result = migrateVerificationStagesToVerifyLine(repo);

    expect(result).toMatchObject({ migrated: true, renamed: [], addedToVerifyLine: ['semgrep'] });
    expect(listInstalledLineIds(repo)).toEqual(['verify']);
    expect(gate(repo)).toEqual(['typecheck@quick', 'unit-tests@full', 'lint@full', 'readiness@full', 'semgrep@full']);
    expect(readCommittedStageRegistry(repo).verificationStages).toBeUndefined();
    expect(readLineLedger(repo, 'team')?.lines.find((line) => line.id === 'verify')?.required).toEqual({ station: 'full' });
  });

  it('picks the next free name when verify-team is taken', () => {
    const repo = makeRepo();
    for (const id of ['verify', 'verify-team']) {
      createLine(repo, { id, title: id, stations: ['S1'] });
      applyLine(repo, id);
    }
    expect(migrateVerificationStagesToVerifyLine(repo).renamed).toEqual([
      { from: 'verify', to: 'verify-team-2', scope: 'team' },
    ]);
  });

  it('leaves the repo on its list when the list names an unknown stage', () => {
    const repo = makeRepo(['typecheck', 'e2e']);
    const result = migrateVerificationStagesToVerifyLine(repo);
    expect(result).toMatchObject({ migrated: false, unknownStageIds: ['e2e'] });
    expect(readCommittedStageRegistry(repo).verificationStages).toEqual(['typecheck', 'e2e']);
    expect(readVerifyLineProgram(repo)).toBeNull();
  });

  it('does nothing the second time', () => {
    const repo = makeRepo();
    migrateVerificationStagesToVerifyLine(repo);
    const snapshot = () =>
      ['stages.json', 'lines.json', 'lines/verify/line.json'].map((file) =>
        fs.readFileSync(path.join(repo, '.har', file), 'utf8'),
      );
    const before = snapshot();
    expect(migrateVerificationStagesToVerifyLine(repo)).toEqual({
      migrated: false,
      stageIds: [],
      renamed: [],
      unknownStageIds: [],
    });
    expect(snapshot()).toEqual(before);
  });
});

describe('har env maintain upgrades the repo (BE-3859)', () => {
  it('moves the list to the verify pipeline and reports it; doctor warned before and not after', async () => {
    const repo = makeRepo();
    const warning = (report: ReturnType<typeof runDoctor>) =>
      report.findings.some((finding) => finding.message.includes('still lists verificationStages'));
    expect(warning(runDoctor(repo))).toBe(true);

    const result = await maintainHarness({ repoPath: repo, finalize: false });

    expect(result.verifyLineMigration).toMatchObject({ migrated: true });
    expect(gate(repo)).toEqual(['typecheck@quick', 'unit-tests@full', 'lint@full', 'readiness@full']);
    expect(readCommittedStageRegistry(repo).verificationStages).toBeUndefined();
    expect(warning(runDoctor(repo))).toBe(false);

    const again = await maintainHarness({ repoPath: repo, finalize: false });
    expect(again.verifyLineMigration).toMatchObject({ migrated: false });
  });
});

describe('a full verify recorded before the upgrade counts as verify@full', () => {
  it('passes checkRequiredLines and the commit gate after the upgrade', () => {
    const repo = makeRepo(undefined, true);
    // A slot's change, fully verified while the repo still listed verificationStages.
    const worktree = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-verify-migrate-wt-')), 'wt');
    tempDirs.push(path.dirname(worktree));
    sh(repo, `git worktree add -q "${worktree}" -b har-agent-1`);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'change\n');
    recordValidation({ checkoutDir: worktree, harnessRoot: repo, status: 'pass', full: true });
    sh(worktree, 'git add -A');
    const tree = sh(worktree, 'git write-tree');

    // Then the main checkout upgrades: the gate now requires verify@full.
    migrateVerificationStagesToVerifyLine(repo);

    expect(checkRequiredLines(repo, worktree, tree)).toEqual({
      lines: [expect.objectContaining({ lineId: 'verify', state: 'passed', station: 'full' })],
      satisfied: true,
    });
    expect(checkCommitGate(worktree).exitCode).toBe(0);
  });

  it('does not count for a station after full', () => {
    const repo = makeRepo(undefined, true);
    migrateVerificationStagesToVerifyLine(repo);
    const file = path.join(repo, '.har', 'lines', 'verify', 'line.json');
    const program = JSON.parse(fs.readFileSync(file, 'utf8'));
    program.stations.push({ id: 'e2e', title: 'End to end', description: 'After full' });
    fs.writeFileSync(file, JSON.stringify(program, null, 2) + '\n');
    requireLine(repo, 'verify', 'e2e');
    sh(repo, 'git add -A');
    sh(repo, 'HAR_SKIP_GATE=1 HAR_SKIP_GATE_REASON=test git commit -q -m upgrade');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'change\n');
    const tree = computeWorktreeSnapshot(repo).treeHash;

    recordValidation({ checkoutDir: repo, harnessRoot: repo, status: 'pass', full: true });
    expect(checkRequiredLines(repo, repo, tree).lines[0]).toMatchObject({ requiredStation: 'e2e', state: 'not-run' });
  });

  it('does not count while a verificationStages list is back next to the pipeline', () => {
    // An agent added a stage to the list after the move: verify runs the list,
    // so its full pass says nothing about the verify line's own stages.
    const repo = makeRepo(undefined, true);
    migrateVerificationStagesToVerifyLine(repo);
    const stagesFile = path.join(repo, '.har', 'stages.json');
    const stages = JSON.parse(fs.readFileSync(stagesFile, 'utf8'));
    fs.writeFileSync(stagesFile, JSON.stringify({ ...stages, verificationStages: ['typecheck'] }, null, 2) + '\n');
    sh(repo, 'git add -A');
    sh(repo, 'HAR_SKIP_GATE=1 HAR_SKIP_GATE_REASON=test git commit -q -m list-back');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'change\n');
    const tree = computeWorktreeSnapshot(repo).treeHash;

    recordValidation({ checkoutDir: repo, harnessRoot: repo, status: 'pass', full: true });
    expect(checkRequiredLines(repo, repo, tree).lines[0]).toMatchObject({ lineId: 'verify', state: 'not-run' });
  });

  it("does not count in a slot whose branch put a list back next to the pipeline", () => {
    const repo = makeRepo(undefined, true);
    migrateVerificationStagesToVerifyLine(repo);
    sh(repo, 'git add -A');
    sh(repo, 'HAR_SKIP_GATE=1 HAR_SKIP_GATE_REASON=test git commit -q -m upgrade');
    const worktree = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-verify-list-wt-')), 'wt');
    tempDirs.push(path.dirname(worktree));
    sh(repo, `git worktree add -q "${worktree}" -b har-agent-1`);
    const stagesFile = path.join(worktree, '.har', 'stages.json');
    const stages = JSON.parse(fs.readFileSync(stagesFile, 'utf8'));
    fs.writeFileSync(stagesFile, JSON.stringify({ ...stages, verificationStages: ['typecheck'] }, null, 2) + '\n');
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'change\n');
    sh(worktree, 'git add -A');
    const tree = sh(worktree, 'git write-tree');

    recordValidation({ checkoutDir: worktree, harnessRoot: repo, status: 'pass', full: true });

    expect(checkRequiredLines(worktree, worktree, tree).lines[0]).toMatchObject({ lineId: 'verify', state: 'not-run' });
    expect(checkCommitGate(worktree).exitCode).toBe(1);
  });

  it('does not count a quick verify or a failed one', () => {
    const repo = makeRepo(undefined, true);
    migrateVerificationStagesToVerifyLine(repo);
    sh(repo, 'git add -A');
    sh(repo, 'HAR_SKIP_GATE=1 HAR_SKIP_GATE_REASON=test git commit -q -m upgrade');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'change\n');
    const tree = computeWorktreeSnapshot(repo).treeHash;

    recordValidation({ checkoutDir: repo, harnessRoot: repo, status: 'pass', full: false });
    expect(checkRequiredLines(repo, repo, tree).lines[0].state).toBe('not-run');
    recordValidation({ checkoutDir: repo, harnessRoot: repo, status: 'fail', full: true });
    expect(checkRequiredLines(repo, repo, tree).lines[0].state).toBe('not-run');
  });
});
