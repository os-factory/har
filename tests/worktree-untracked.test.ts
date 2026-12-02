import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  carryUncommittedHarness,
  formatUntrackedWorktreeWarning,
  listUncommittedHarness,
  listUntrackedAbsentFromWorktree,
  summarizeCarriedPaths,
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
    expect(warning).toContain('They are only in the main checkout');
    expect(warning).toContain('--no-worktree');
  });

  it('stays singular for one path and caps the listed remainder', () => {
    expect(formatUntrackedWorktreeWarning(['.env'])).toContain('1 untracked path will not appear');
    expect(formatUntrackedWorktreeWarning(['.env'])).toContain('It is only in the main checkout');
    const many = Array.from({ length: 10 }, (_, i) => `note-${i}.txt`);
    const warning = formatUntrackedWorktreeWarning(many, 8);
    expect(warning).toContain('10 untracked paths');
    expect(warning).toContain('(+2 more)');
  });
});

/** What `har env init` leaves behind in a repository that has never committed a harness. */
function initialisedRepo(root = ''): { repo: string; harnessRoot: string } {
  const repo = makeRepo({ [`${root}AGENTS.md`]: '# app\n' }, [`${root}AGENTS.md`]);
  const harnessRoot = path.join(repo, root);
  write(harnessRoot, '.har/stages.json', '{"version":"1","stages":[]}\n');
  write(harnessRoot, '.har/.gitignore', 'runs/\nslots/\n');
  write(harnessRoot, '.har/runs/2026-01-01/run.json', '{}\n');
  write(harnessRoot, '.har/stages/smoke.sh', '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(harnessRoot, '.har/stages/smoke.sh'), 0o755);
  write(
    harnessRoot,
    '.har/manifest.json',
    JSON.stringify({
      version: '1',
      profile: 'cli',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      generatedFiles: [],
      scaffoldedAgentFiles: [
        { path: '.claude/skills/har-wt/SKILL.md', agent: 'claude', skill: 'har-wt', checksum: 'x', scope: 'repo' },
        { path: '.cursor/commands/har-wt.md', agent: 'cursor', skill: 'har-wt', checksum: 'x', scope: 'repo' },
      ],
    }),
  );
  write(harnessRoot, '.claude/skills/har-wt/SKILL.md', '# har-wt\n');
  write(harnessRoot, '.cursor/commands/har-wt.md', '# har-wt\n');
  write(harnessRoot, 'AGENTS.md', '# app\n<!-- har:agent-environment:start -->\n<!-- har:agent-environment:end -->\n');
  write(harnessRoot, '.gitignore', '.env.agent.*\n');
  write(harnessRoot, 'notes.txt', 'scratch\n');
  return { repo, harnessRoot };
}

describe('an uncommitted harness (first launch after har env init)', () => {
  it('lists .har/ and the agent files init wrote, not ignored state or unrelated files', () => {
    const { repo } = initialisedRepo();
    const found = listUncommittedHarness(repo);
    expect(found?.prefix).toBe('');
    expect(found?.paths).toEqual([
      '.claude/skills/har-wt/SKILL.md',
      '.cursor/commands/har-wt.md',
      '.gitignore',
      '.har/.gitignore',
      '.har/manifest.json',
      '.har/stages.json',
      '.har/stages/smoke.sh',
      'AGENTS.md',
    ]);
    expect(summarizeCarriedPaths(found?.paths ?? [])).toEqual([
      '.claude/',
      '.cursor/',
      '.gitignore',
      '.har/',
      'AGENTS.md',
    ]);
  });

  it('is nothing once HEAD tracks .har/, or without a harness', () => {
    const { repo } = initialisedRepo();
    git(repo, 'add .har');
    git(repo, 'commit -qm harness');
    expect(listUncommittedHarness(repo)).toBeUndefined();
    expect(listUncommittedHarness(makeRepo({ 'CLAUDE.md': '# rules\n' }))).toBeUndefined();
  });

  it('carries it into a worktree created from HEAD, and stops reporting it as absent', () => {
    const { repo } = initialisedRepo();
    expect(listUntrackedAbsentFromWorktree(repo)).toEqual(['notes.txt']);

    const worktree = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'har-carry-wt-')), 'wt');
    tmpDirs.push(path.dirname(worktree));
    git(repo, `worktree add -q "${worktree}" -b session`);
    expect(fs.existsSync(path.join(worktree, '.har'))).toBe(false);

    const carried = carryUncommittedHarness(repo, worktree);
    expect(carried).toHaveLength(8);
    expect(fs.readFileSync(path.join(worktree, 'AGENTS.md'), 'utf8')).toContain('har:agent-environment');
    expect(fs.statSync(path.join(worktree, '.har/stages/smoke.sh')).mode & 0o111).not.toBe(0);
    expect(fs.existsSync(path.join(worktree, '.har/runs'))).toBe(false);
    expect(fs.existsSync(path.join(worktree, 'notes.txt'))).toBe(false);

    // Committing in the worktree commits exactly the harness.
    git(worktree, 'add -A');
    git(worktree, 'commit -qm "chore: add har agent harness"');
    expect(execSync('git show --name-only --format= HEAD', { cwd: worktree, encoding: 'utf8' }).trim().split('\n'))
      .toEqual(carried);
  });

  it('works for a harness in a subdirectory of the repository', () => {
    const { repo, harnessRoot } = initialisedRepo('app/');
    const found = listUncommittedHarness(harnessRoot);
    expect(found?.prefix).toBe('app/');
    expect(found?.paths).toContain('app/.har/stages.json');
    expect(found?.paths).toContain('app/AGENTS.md');
    expect(summarizeCarriedPaths(found?.paths ?? [], 'app/')).toEqual([
      'app/.claude/',
      'app/.cursor/',
      'app/.gitignore',
      'app/.har/',
      'app/AGENTS.md',
    ]);
    const worktree = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'har-carry-wt-')), 'wt');
    tmpDirs.push(path.dirname(worktree));
    git(repo, `worktree add -q "${worktree}" -b session`);
    carryUncommittedHarness(harnessRoot, worktree);
    expect(fs.existsSync(path.join(worktree, 'app/.har/stages.json'))).toBe(true);
  });
});
