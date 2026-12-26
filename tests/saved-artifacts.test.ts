import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SAVED_ARTIFACTS_INDEX,
  SAVED_ARTIFACTS_KEEP,
  saveSlotArtifacts,
  saveVerifyArtifacts,
} from '../src/core/saved-artifacts';
import { hashFile, type StageEvidence } from '../src/core/stage-evidence';
import { writeSlotRegistry } from '../src/core/slot-registry';
import { teardownSession } from '../src/runtime/teardown';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
}

describe('slot artifacts are saved in the main checkout', () => {
  let home: string;
  let repo: string;

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-saved-')));
    repo = path.join(home, 'repo');
    fs.mkdirSync(path.join(repo, '.har'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.har', 'harness.env'), 'HARNESS_PROJECT_NAME=saved\n');
    fs.writeFileSync(path.join(repo, '.har', '.gitignore'), 'artifacts/\nslots/\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'init');
  });

  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  function slot(id: number): string {
    const branch = `main-abcd-har-agent-${id}-wxyz`;
    const worktree = path.join(home, 'worktrees', branch);
    git(repo, 'worktree', 'add', '-q', '-b', branch, worktree);
    writeSlotRegistry(repo, {
      agentId: id, projectName: 'saved', mode: 'worktree', workDir: worktree, worktreePath: worktree, branch, notifyControl: false,
    });
    return worktree;
  }

  function write(root: string, name: string, text: string): string {
    const file = path.join(root, '.har', 'artifacts', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }

  /** One verify of `workDir`: a stage log and one report. */
  function verify(workDir: string, report: string) {
    const factoryRunId = crypto.randomUUID();
    const names = [`${factoryRunId}/scan.log`, 'scan/report.json'];
    write(workDir, names[0], `log ${report}`);
    write(workDir, names[1], report);
    const evidence: StageEvidence[] = [{
      stageId: 'scan',
      logDigest: null,
      files: names.map((name) => ({
        name, ...hashFile(path.join(workDir, '.har', 'artifacts', name)), mediaType: 'text/plain',
      })),
    }];
    return saveVerifyArtifacts({
      harnessRoot: repo, artifactsRoot: path.join(workDir, '.har', 'artifacts'), factoryRunId, evidence,
    });
  }

  const read = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), 'utf8');

  it('keeps the same stage of two slots apart, and an earlier run of one slot', () => {
    const one = slot(1);
    const saved = [verify(one, 'one'), verify(slot(2), 'two'), verify(one, 'one again')].map((s) => s!.dir);

    expect(new Set(saved).size).toBe(3);
    expect(saved.map((dir) => read(dir, 'scan/report.json'))).toEqual(['one', 'two', 'one again']);
    expect(read(saved[0], 'scan.log')).toBe('log one');
    expect(saved.every((dir) => path.dirname(dir) === path.join(repo, '.har', 'artifacts'))).toBe(true);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('teardown saves only what no verify saved, then removes the slot', async () => {
    const workDir = slot(3);
    verify(workDir, 'verified');
    write(workDir, 'lint/report.txt', 'from run-stage');
    const lines: string[] = [];

    const result = await teardownSession({
      repoPath: repo, agentId: 3, homeDir: home, exec: () => ({ stdout: '', code: 0 }), out: (line) => lines.push(line),
    });

    expect(result.code).toBe(0);
    expect(fs.existsSync(workDir)).toBe(false);
    const dir = path.join(repo, lines.join('\n').match(/✓ Saved 1 stage file\(s\): (\S+)/)![1]);
    expect(read(dir, 'lint/report.txt')).toBe('from run-stage');
    expect(fs.existsSync(path.join(dir, 'scan'))).toBe(false);
  });

  it('prunes the oldest saves, and never a folder it did not write', () => {
    const root = path.join(repo, '.har', 'artifacts');
    const own = path.join(root, crypto.randomUUID());
    fs.mkdirSync(own, { recursive: true });
    const old = Array.from({ length: SAVED_ARTIFACTS_KEEP }, (_, i) => {
      const dir = path.join(root, crypto.randomUUID());
      fs.mkdirSync(dir);
      const savedAt = new Date(Date.UTC(2020, 0, 1, 0, i)).toISOString();
      fs.writeFileSync(path.join(dir, SAVED_ARTIFACTS_INDEX), JSON.stringify({ savedAt, workDir: '/x', files: [] }));
      return dir;
    });

    verify(slot(1), 'new');

    expect(fs.existsSync(old[0])).toBe(false);
    expect(fs.existsSync(old[1])).toBe(true);
    expect(fs.existsSync(own)).toBe(true);
  });

  it('writes nothing when git does not ignore the folder, or the slot is the main checkout', () => {
    const workDir = slot(1);
    write(workDir, 'lint/report.txt', 'x');
    expect(saveSlotArtifacts({ harnessRoot: repo, workDir: repo })).toBeUndefined();
    fs.writeFileSync(path.join(repo, '.har', '.gitignore'), 'slots/\n');
    expect(saveSlotArtifacts({ harnessRoot: repo, workDir })).toBeUndefined();
    expect(fs.existsSync(path.join(repo, '.har', 'artifacts'))).toBe(false);
  });
});
