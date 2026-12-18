import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyLine } from '../src/harness/lines';
import { createLine } from '../src/harness/line-create';
import { requireLine } from '../src/harness/line-require';
import { checkCommitGate } from '../src/core/hooks';
import { checkRequiredLines, describeUnmetRequiredLines, recordLineTreeResult } from '../src/core/line-results';
import { recordValidation } from '../src/core/validations';
import { computeWorktreeSnapshot } from '../src/core/change-batch';

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

/** A committed harness with team lines alpha-line (S1, S2) and beta-line (S1), some required. */
function initRepo(required: Array<[string, string?]>, gate?: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-required-lines-'));
  sh(dir, 'git init -q -b main');
  sh(dir, 'git config user.email har@test.local');
  sh(dir, 'git config user.name har');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(dir, { force: true, profile: 'cli' });
  createLine(dir, { id: 'alpha-line', title: 'Alpha', stations: ['S1', 'S2'] });
  applyLine(dir, 'alpha-line');
  createLine(dir, { id: 'beta-line', title: 'Beta', stations: ['S1'] });
  applyLine(dir, 'beta-line');
  for (const [id, station] of required) requireLine(dir, id, station);
  if (gate) {
    const registryPath = path.join(dir, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    registry.commitGate = { ...(registry.commitGate ?? {}), ...gate };
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
  }
  sh(dir, 'git add -A');
  sh(dir, 'git commit -q -m init');
  return dir;
}

function addAgentWorktree(dir: string, id = 1): string {
  const worktree = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-required-wt-')), 'wt');
  sh(dir, `git worktree add -q "${worktree}" -b har-agent-${id}`);
  return worktree;
}

let gateRun = 0;
function recordLine(checkoutDir: string, harnessRoot: string, lineId: string, stationId: string, status: 'pass' | 'fail' | 'skipped') {
  gateRun += 1;
  return recordLineTreeResult({
    checkoutDir,
    harnessRoot,
    lineId,
    stationId,
    result: {
      status,
      gateRunId: `00000000-0000-4000-8000-${String(gateRun).padStart(12, '0')}`,
      scope: 'team',
      finishedAt: new Date().toISOString(),
    },
  });
}

/** A changed, staged worktree with a passing full verify for its tree. */
function verifiedChange(dir: string): string {
  const worktree = addAgentWorktree(dir);
  fs.writeFileSync(path.join(worktree, 'a.txt'), 'change\n');
  recordValidation({ checkoutDir: worktree, harnessRoot: dir, status: 'pass', full: true });
  sh(worktree, 'git add -A');
  return worktree;
}

const treeOf = (dir: string) => computeWorktreeSnapshot(dir).treeHash;

describe('checkRequiredLines', () => {
  it('is satisfied with no required pipeline', () => {
    const dir = initRepo([]);
    expect(checkRequiredLines(dir, dir, treeOf(dir))).toEqual({ lines: [], satisfied: true });
  });

  it('counts a pass at a later station, not at an earlier one', () => {
    const dir = initRepo([['alpha-line', 'S1'], ['beta-line']]);
    recordLine(dir, dir, 'alpha-line', 'S2', 'pass');
    recordLine(dir, dir, 'beta-line', 'S1', 'pass');
    expect(checkRequiredLines(dir, dir, treeOf(dir)).satisfied).toBe(true);

    const atS2 = initRepo([['alpha-line', 'S2']]);
    recordLine(atS2, atS2, 'alpha-line', 'S1', 'pass');
    const check = checkRequiredLines(atS2, atS2, treeOf(atS2));
    expect(check.lines).toEqual([expect.objectContaining({ lineId: 'alpha-line', state: 'earlier-station', station: 'S1' })]);
    expect(check.satisfied).toBe(false);
    expect(describeUnmetRequiredLines(check)).toEqual(['alpha-line (required at S2): only passed up to S1']);
  });

  it('reports each required line: failed, skipped, not run', () => {
    const dir = initRepo([['alpha-line', 'S1'], ['beta-line']]);
    const tree = treeOf(dir);
    expect(checkRequiredLines(dir, dir, tree).lines.map((l) => l.state)).toEqual(['not-run', 'not-run']);

    recordLine(dir, dir, 'alpha-line', 'S1', 'fail');
    recordLine(dir, dir, 'beta-line', 'S1', 'skipped');
    const check = checkRequiredLines(dir, dir, tree);
    expect(check.lines.map((l) => [l.lineId, l.state])).toEqual([
      ['alpha-line', 'failed'],
      ['beta-line', 'skipped'],
    ]);
    // A pass at the required station wins over an earlier failure there.
    recordLine(dir, dir, 'alpha-line', 'S1', 'pass');
    expect(checkRequiredLines(dir, dir, tree).lines[0].state).toBe('passed');
  });

  it('ignores results recorded for another tree', () => {
    const dir = initRepo([['beta-line']]);
    recordLine(dir, dir, 'beta-line', 'S1', 'pass');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'later\n');
    expect(checkRequiredLines(dir, dir, treeOf(dir)).lines[0].state).toBe('not-run');
  });

  it('flags a required station the pipeline does not have', () => {
    const dir = initRepo([['beta-line']]);
    const ledgerPath = path.join(dir, '.har', 'lines.json');
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    ledger.lines.find((l: { id: string }) => l.id === 'beta-line').required.station = 'S9';
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
    expect(checkRequiredLines(dir, dir, treeOf(dir)).lines[0].state).toBe('unknown-station');
  });
});

describe('checkCommitGate with required pipelines', () => {
  it('allows a verified batch as before when no pipeline is required', () => {
    const dir = initRepo([]);
    const worktree = verifiedChange(dir);
    expect(checkCommitGate(worktree).exitCode).toBe(0);
  });

  it('blocks a verified batch until its required pipelines pass on the same tree', () => {
    const dir = initRepo([['alpha-line', 'S1'], ['beta-line']]);
    const worktree = verifiedChange(dir);

    const blocked = checkCommitGate(worktree);
    expect(blocked.exitCode).toBe(1);
    const text = blocked.messages.join('\n');
    expect(text).toContain('required pipelines have not passed on this exact change batch');
    expect(text).toContain('alpha-line (required at S1): not run on this exact tree');
    expect(text).toContain('beta-line (required at S1): not run on this exact tree');
    expect(text).toContain('har pipeline gate --agent <agentId>');
    expect(text).not.toContain('no passing verification');

    recordLine(worktree, dir, 'alpha-line', 'S1', 'pass');
    recordLine(worktree, dir, 'beta-line', 'S1', 'fail');
    const oneFailing = checkCommitGate(worktree).messages.join('\n');
    expect(oneFailing).toContain('beta-line (required at S1): FAILED at S1');
    expect(oneFailing).not.toContain('alpha-line (required');

    recordLine(worktree, dir, 'beta-line', 'S1', 'pass');
    expect(checkCommitGate(worktree).exitCode).toBe(0);
  });

  it('asks for verify and then the pipelines when neither ran', () => {
    const dir = initRepo([['beta-line']]);
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'change\n');
    sh(worktree, 'git add -A');
    const text = checkCommitGate(worktree).messages.join('\n');
    expect(text).toContain('no passing verification');
    expect(text).toContain('Then the required pipelines: har pipeline gate --agent <agentId>');
  });

  it('only warns in warn mode', () => {
    const dir = initRepo([['beta-line']], { mode: 'warn' });
    const worktree = verifiedChange(dir);
    const result = checkCommitGate(worktree);
    expect(result.exitCode).toBe(0);
    expect(result.messages.join('\n')).toContain('har: warning — required pipelines have not passed');
  });
});
