import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  formatIgnoredHarnessPaths,
  formatUntrackedWorktreeWarning,
  ignoredHarnessPathFix,
  listHarnessPathsIgnoredByRepo,
  listUntrackedAbsentFromWorktree,
  verifyPipelineMissingFromHead,
} from '../src/core/worktree-untracked';

const tmpDirs: string[] = [];

function git(cwd: string, args: string): void {
  execSync(
    `git -c user.email=har@example.com -c user.name=har -c commit.gpgsign=false ${args}`,
    { cwd, stdio: 'ignore' },
  );
}

function write(repo: string, relPath: string, contents = 'x\n'): void {
  const target = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}

function makeRepo(files: Record<string, string> = {}, tracked: string[] = []): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'har-worktree-untracked-'));
  tmpDirs.push(repo);
  git(repo, 'init -q');
  write(repo, 'tracked.txt');
  for (const [relPath, contents] of Object.entries(files)) {
    write(repo, relPath, contents);
  }
  git(
    repo,
    'add tracked.txt' + (tracked.length ? ' ' + tracked.map((p) => `"${p}"`).join(' ') : ''),
  );
  git(repo, 'commit -qm init');
  return repo;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('listUntrackedAbsentFromWorktree', () => {
  it('returns nothing outside a git checkout', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-not-a-repo-')));
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# rules\n');
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = dir;
    try {
      expect(listUntrackedAbsentFromWorktree(dir)).toEqual([]);
    } finally {
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    }
  });

  it('lists untracked files and collapses an untracked directory', () => {
    const repo = makeRepo({
      'CLAUDE.md': '# rules\n',
      '.claude/skills/review/SKILL.md': '# skill\n',
    });
    expect(listUntrackedAbsentFromWorktree(repo)).toEqual(['.claude/', 'CLAUDE.md']);
  });

  it('does not list tracked or gitignored paths', () => {
    const repo = makeRepo(
      {
        '.gitignore': 'node_modules/\n.env\n*.md\n!README.md\n',
        'README.md': '# app\n',
        'CLAUDE.md': '# rules\n',
        '.env': 'TOKEN=abc\n',
        'notes.txt': 'scratch\n',
        'node_modules/left-pad/readme.md': 'x\n',
      },
      ['.gitignore', 'README.md'],
    );
    expect(listUntrackedAbsentFromWorktree(repo)).toEqual(['notes.txt']);
  });

  it('does not list tracked context files', () => {
    const repo = makeRepo({ 'CLAUDE.md': '# rules\n' }, ['CLAUDE.md']);
    expect(listUntrackedAbsentFromWorktree(repo)).toEqual([]);
  });
});

describe('formatUntrackedWorktreeWarning', () => {
  it('returns undefined when there is nothing to report', () => {
    expect(formatUntrackedWorktreeWarning([])).toBeUndefined();
  });

  it('names the count, paths, and the way out', () => {
    const warning = formatUntrackedWorktreeWarning(['CLAUDE.md', '.claude/']);
    expect(warning).toContain('2 untracked paths will not appear in the session worktree');
    expect(warning).toContain('CLAUDE.md, .claude/');
    expect(warning).toContain('They are only in this checkout');
    expect(warning).toContain('--no-worktree');
  });

  it('stays singular for one path and caps the listed remainder', () => {
    expect(formatUntrackedWorktreeWarning(['.env'])).toContain('1 untracked path will not appear');
    expect(formatUntrackedWorktreeWarning(['.env'])).toContain('It is only in this checkout');
    const many = Array.from({ length: 10 }, (_, i) => `note-${i}.txt`);
    const warning = formatUntrackedWorktreeWarning(many, 8);
    expect(warning).toContain('10 untracked paths');
    expect(warning).toContain('(+2 more)');
  });
});

describe('HAR paths hidden by the repo ignore rules (BE-4015)', () => {
  // nvm's .gitignore has `v*`, which also matches .har/lines/verify/.
  function harRepo(rootIgnore: string): string {
    const repo = makeRepo({
      '.gitignore': rootIgnore,
      '.har/.gitignore': 'artifacts/\nlogs/\n.env.agent.*\n',
      '.har/manifest.json': '{}\n',
      '.har/lines.json': JSON.stringify({
        version: '1',
        lines: [
          {
            id: 'verify',
            source: 'local',
            spec: 'verify',
            stageIds: ['unit-tests'],
            programPath: '.har/lines/verify/line.json',
            installedAt: '2026-12-23T00:00:00.000Z',
          },
        ],
      }),
      '.har/lines/verify/line.json': '{}\n',
      '.har/artifacts/run/report.log': 'x\n',
      '.har/logs/verify.log': 'x\n',
      '.har/.env.agent.1': 'SECRET=1\n',
    });
    git(repo, 'add -A');
    git(repo, 'commit -qm har');
    return fs.realpathSync(repo);
  }

  it('lists the verify pipeline hidden by a pattern in the root .gitignore', () => {
    const repo = harRepo('v*\n');
    const hidden = listHarnessPathsIgnoredByRepo(repo);
    expect(hidden).toEqual([{ path: '.har/lines/verify/', source: '.gitignore', line: 1, pattern: 'v*' }]);
    expect(verifyPipelineMissingFromHead(repo)).toBe('.har/lines/verify/line.json');
    expect(formatIgnoredHarnessPaths(hidden).join('\n')).toContain(
      'Add "!/.har/lines/verify/" to .gitignore below line 1.',
    );
  });

  it('leaves out paths HAR itself ignores, whatever the root .gitignore also matches', () => {
    const repo = harRepo('*.log\nlogs/\n.env*\nartifacts/\n');
    expect(listHarnessPathsIgnoredByRepo(repo)).toEqual([]);
    expect(verifyPipelineMissingFromHead(repo)).toBeUndefined();
  });

  it('suggests a negation that makes git see the path again', () => {
    const repo = harRepo('# tools\nv*\nalias\n');
    const [hidden] = listHarnessPathsIgnoredByRepo(repo);
    expect(ignoredHarnessPathFix(hidden)).toBe('Add "!/.har/lines/verify/" to .gitignore below line 2.');
    const lines = fs.readFileSync(path.join(repo, '.gitignore'), 'utf8').split('\n');
    lines.splice(2, 0, '!/.har/lines/verify/');
    fs.writeFileSync(path.join(repo, '.gitignore'), lines.join('\n'));
    expect(listHarnessPathsIgnoredByRepo(repo)).toEqual([]);
    git(repo, 'add .gitignore .har');
    git(repo, 'commit -qm track');
    expect(verifyPipelineMissingFromHead(repo)).toBeUndefined();
  });

  it('points a pattern from .git/info/exclude at the root .gitignore', () => {
    const repo = harRepo('');
    write(repo, '.har/lines/security/line.json', '{}\n');
    fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'security/\n');
    const hidden = listHarnessPathsIgnoredByRepo(repo);
    expect(hidden.map((h) => [h.path, h.source])).toEqual([['.har/lines/security/', '.git/info/exclude']]);
    expect(ignoredHarnessPathFix(hidden[0])).toBe('Add "!/.har/lines/security/" to .gitignore.');
    fs.writeFileSync(path.join(repo, '.gitignore'), '!/.har/lines/security/\n');
    expect(listHarnessPathsIgnoredByRepo(repo)).toEqual([]);
  });

  it('writes the negation relative to a nested .gitignore', () => {
    expect(
      ignoredHarnessPathFix({ path: 'app/.har/lines/verify/', source: 'app/.gitignore', line: 3, pattern: 'v*' }),
    ).toBe('Add "!/.har/lines/verify/" to app/.gitignore below line 3.');
  });
});
