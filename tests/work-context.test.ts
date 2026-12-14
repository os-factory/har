import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../src/core/control-notify', () => ({
  notifyControlSync: jest.fn(),
}));

const mockSlotEntry: { current: Record<string, unknown> | null } = { current: null };

jest.mock('../src/runtime', () => {
  const actual = jest.requireActual('../src/runtime');
  const fsMod = jest.requireActual('fs');
  const pathMod = jest.requireActual('path');
  return {
    ...actual,
    launchSession: jest.fn(
      async (options: { repoPath: string; agentId: number; workUnitId?: string; attemptId?: string }) => {
        const file = pathMod.join(options.repoPath, '.har', 'slots', `agent-${options.agentId}.json`);
        fsMod.mkdirSync(pathMod.dirname(file), { recursive: true });
        fsMod.writeFileSync(
          file,
          JSON.stringify({ ...mockSlotEntry.current, workUnitId: options.workUnitId, attemptId: options.attemptId }),
        );
        return { code: 0 };
      },
    ),
    // The slot's worktree is kept (an externally owned one), so only the explicit removal clears its context.
    teardownSession: jest.fn(async (options: { repoPath: string; agentId: number }) => {
      fsMod.rmSync(pathMod.join(options.repoPath, '.har', 'slots', `agent-${options.agentId}.json`), { force: true });
      return { code: 0 };
    }),
  };
});

import {
  WORK_CONTEXT_MAX_BYTES,
  WorkContextSchema,
  parseWorkContext,
  workContextDeclaresWork,
  type WorkContext,
} from '../packages/schemas/src/index';
import { checkoutGitDirs } from '../src/utils/git-checkout';
import {
  ensureRepositoryWorkContext,
  readWorkContextFile,
  removeSlotWorkContext,
  slotWorkContextGitDir,
  workContextFile,
  writeSlotWorkContext,
} from '../src/core/work-context';
import { bindWorkUnit } from '../src/core/work-bind';
import { getSlotRegistryPath, writeSlotRegistry } from '../src/core/slot-registry';
import { createWorkAttempt, upsertWorkUnit } from '../src/core/work-units';
import { launchEnvironment, teardownEnvironment } from '../src/core/run-service';

/** ADR 0004 section 2a: work context files in the git directory. */

const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');
const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const OTHER_ATTEMPT = '22222222-2222-4222-8222-222222222222';
const REPO_URL = 'https://github.com/acme/widgets.git';
const SESSION_VARS = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CURSOR_CONVERSATION_ID'];

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

let tmp: string;
let repo: string;
let worktree: string;
let home: string;
const savedSessionsDir = process.env.HAR_SESSIONS_DIR;
const savedSessionVars = Object.fromEntries(SESSION_VARS.map((name) => [name, process.env[name]]));

/** A harness repo with an `origin` carrying credentials, and one linked worktree. */
function makeRepo(): void {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-work-context-'));
  repo = path.join(tmp, 'repo');
  worktree = path.join(tmp, 'repo-har-agent-1-wxyz');
  fs.mkdirSync(repo);
  fs.cpSync(path.join(FIXTURE, '.har'), path.join(repo, '.har'), { recursive: true });
  for (const name of ['runs', 'slots', 'work-units', 'work-attempts', 'validation-bindings', 'session-bindings', 'artifacts']) {
    fs.rmSync(path.join(repo, '.har', name), { recursive: true, force: true });
  }
  fs.appendFileSync(path.join(repo, '.har', 'harness.env'), '\nHAR_FACTORY_PROOF=off\n');
  sh(repo, 'git init -q -b main');
  sh(repo, 'git config user.email har@test.local');
  sh(repo, 'git config user.name har');
  sh(repo, 'git remote add origin https://user:token@github.com/acme/widgets.git');
  fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n');
  sh(repo, 'git add -A');
  sh(repo, 'git commit -q -m init');
  sh(repo, `git worktree add -q -b main-abcd-har-agent-1-wxyz ${JSON.stringify(worktree)}`);
}

function gitDirOf(dir: string): string {
  return fs.realpathSync(path.resolve(dir, sh(dir, 'git rev-parse --absolute-git-dir')));
}

function commonDirOf(dir: string): string {
  return fs.realpathSync(path.resolve(dir, sh(dir, 'git rev-parse --git-common-dir')));
}

function readJson(file: string): WorkContext {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as WorkContext;
}

function slot(extra: Record<string, unknown> = {}) {
  return { agentId: 1, workDir: worktree, worktreePath: worktree, branch: 'main-abcd-har-agent-1-wxyz', ...extra };
}

function bindAttempt(attemptId = ATTEMPT, workUnitId = '416'): void {
  upsertWorkUnit(repo, { workUnitId, source: 'github' });
  createWorkAttempt(repo, { attemptId, workUnitId, agentId: 1, createdAt: '2026-11-12T10:00:00.000Z' });
}

beforeEach(() => {
  makeRepo();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'har-home-'));
  process.env.HAR_SESSIONS_DIR = path.join(home, '.har', 'sessions');
  for (const name of SESSION_VARS) delete process.env[name];
});

afterEach(() => {
  process.env.HAR_SESSIONS_DIR = savedSessionsDir;
  for (const name of SESSION_VARS) {
    if (savedSessionVars[name] === undefined) delete process.env[name];
    else process.env[name] = savedSessionVars[name];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

describe('work context schema', () => {
  const example: WorkContext = {
    version: 1,
    scope: 'worktree',
    writtenAt: '2026-12-09T10:00:00.000Z',
    attributes: {
      'factory.work_unit.id': '416',
      'factory.work_unit.source': 'github',
      'factory.attempt.id': ATTEMPT,
      'factory.slot.id': '1',
      'vcs.repository.url.full': 'https://github.com/acme/app',
    },
  };

  it('accepts the ADR example; only an attempt id declares work', () => {
    expect(WorkContextSchema.parse(example)).toEqual(example);
    expect(workContextDeclaresWork(example)).toBe(true);
    const rest = { ...example.attributes };
    delete rest['factory.attempt.id'];
    expect(workContextDeclaresWork({ ...example, attributes: rest })).toBe(false);
    expect(workContextDeclaresWork({ ...example, scope: 'repository' })).toBe(false);
  });

  it('rejects the branch, factory.local.*, paths, and anything but the URL in a repository context', () => {
    for (const attributes of [
      { ...example.attributes, 'vcs.ref.head.name': 'main' },
      { ...example.attributes, 'factory.local.work_dir': 'x' },
      { ...example.attributes, 'factory.slot.id': '/home/me/repo' },
    ]) {
      expect(WorkContextSchema.safeParse({ ...example, attributes }).success).toBe(false);
    }
    expect(WorkContextSchema.safeParse({ ...example, scope: 'repository' }).success).toBe(false);
    expect(
      WorkContextSchema.safeParse({
        ...example,
        scope: 'repository',
        attributes: { 'vcs.repository.url.full': 'https://github.com/acme/app' },
      }).success,
    ).toBe(true);
  });

  it('reads leniently: unknown keys dropped or ignored, anything else invalid is absent', () => {
    const text = JSON.stringify({
      ...example,
      extra: true,
      attributes: { ...example.attributes, 'vcs.ref.head.name': 'main', 'other.key': 'x' },
    });
    expect(parseWorkContext(text)).toEqual(example);
    expect(parseWorkContext(JSON.stringify({ ...example, version: 2 }))).toBeUndefined();
    expect(parseWorkContext('{not json')).toBeUndefined();
    expect(parseWorkContext(JSON.stringify({ ...example, scope: 'session' }))).toBeUndefined();
    const padded = JSON.stringify({ ...example, padding: 'x'.repeat(WORK_CONTEXT_MAX_BYTES) });
    expect(parseWorkContext(padded)).toBeUndefined();
  });
});

describe('checkoutGitDirs', () => {
  it('matches git for the main checkout, a linked worktree and a subdirectory', () => {
    expect(checkoutGitDirs(repo)).toEqual({ gitDir: gitDirOf(repo), commonDir: commonDirOf(repo), linked: false });
    fs.mkdirSync(path.join(worktree, 'pkg'));
    expect(checkoutGitDirs(path.join(worktree, 'pkg'))).toEqual({
      gitDir: gitDirOf(worktree),
      commonDir: commonDirOf(repo),
      linked: true,
    });
    expect(gitDirOf(worktree)).toContain(`${path.sep}worktrees${path.sep}`);
  });

  it('is undefined outside a git checkout', () => {
    expect(checkoutGitDirs(fs.mkdtempSync(path.join(tmp, 'plain-')))).toBeUndefined();
  });
});

describe('slot worktree context', () => {
  it('declares the occupancy in the worktree git dir: segment attributes minus the branch, mode 0644', () => {
    bindAttempt();
    const outcome = writeSlotWorkContext({
      harnessRoot: repo,
      session: slot({ workUnitId: '416', attemptId: ATTEMPT }),
      now: '2026-12-09T10:00:00.000Z',
    });
    const file = workContextFile(gitDirOf(worktree));
    expect(outcome).toEqual({ status: 'written', file });
    expect(readJson(file)).toEqual({
      version: 1,
      scope: 'worktree',
      writtenAt: '2026-12-09T10:00:00.000Z',
      attributes: {
        'factory.work_unit.id': '416',
        'factory.work_unit.source': 'github',
        'factory.attempt.id': ATTEMPT,
        'factory.slot.id': '1',
        'vcs.repository.url.full': REPO_URL,
      },
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
    expect(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    // Nothing in the work tree itself, nothing in the shared git dir.
    expect(fs.existsSync(path.join(worktree, 'work-context.json'))).toBe(false);
    expect(fs.existsSync(workContextFile(commonDirOf(repo)))).toBe(false);
    // Same attributes again: left as written.
    expect(writeSlotWorkContext({ harnessRoot: repo, session: slot({ workUnitId: '416', attemptId: ATTEMPT }) }).status).toBe(
      'unchanged',
    );
  });

  it('a slot without a work unit gets its slot id and repository URL only', () => {
    writeSlotWorkContext({ harnessRoot: repo, session: slot() });
    expect(readJson(workContextFile(gitDirOf(worktree))).attributes).toEqual({
      'factory.slot.id': '1',
      'vcs.repository.url.full': REPO_URL,
    });
  });

  it('writes nothing for a slot in the main checkout: its git dir is the shared one', () => {
    const outcome = writeSlotWorkContext({
      harnessRoot: repo,
      session: { agentId: 1, workDir: repo, workUnitId: '416', attemptId: ATTEMPT },
    });
    expect(outcome.status).toBe('skipped');
    expect(fs.existsSync(workContextFile(commonDirOf(repo)))).toBe(false);
    expect(slotWorkContextGitDir({ agentId: 1, workDir: repo })).toBeUndefined();
  });

  it('fails open: a write that cannot happen is reported, not thrown', () => {
    fs.mkdirSync(workContextFile(gitDirOf(worktree)));
    const outcome = writeSlotWorkContext({ harnessRoot: repo, session: slot() });
    expect(outcome.status).toBe('failed');
    expect(fs.readdirSync(gitDirOf(worktree)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('removal clears only the context of the ending occupancy', () => {
    bindAttempt();
    const session = slot({ workUnitId: '416', attemptId: ATTEMPT });
    writeSlotWorkContext({ harnessRoot: repo, session });
    const gitDir = slotWorkContextGitDir(session);
    const file = workContextFile(gitDir!);

    expect(removeSlotWorkContext({ session: slot({ attemptId: OTHER_ATTEMPT }), gitDir }).status).toBe('skipped');
    expect(removeSlotWorkContext({ session: slot({ agentId: 2 }), gitDir }).status).toBe('skipped');
    expect(fs.existsSync(file)).toBe(true);

    expect(removeSlotWorkContext({ session, gitDir })).toEqual({ status: 'removed', file });
    expect(fs.existsSync(file)).toBe(false);
    expect(removeSlotWorkContext({ session, gitDir }).status).toBe('skipped');

    writeSlotWorkContext({ harnessRoot: repo, session: slot() });
    expect(removeSlotWorkContext({ session: slot(), gitDir }).status).toBe('removed');
  });
});

describe('repository context', () => {
  it('writes the credential-free URL in the common git dir, from any checkout, once', () => {
    const file = workContextFile(commonDirOf(repo));
    expect(ensureRepositoryWorkContext(worktree, { now: '2026-12-09T10:00:00.000Z' })).toEqual({ status: 'written', file });
    expect(readJson(file)).toEqual({
      version: 1,
      scope: 'repository',
      writtenAt: '2026-12-09T10:00:00.000Z',
      attributes: { 'vcs.repository.url.full': REPO_URL },
    });
    expect(ensureRepositoryWorkContext(repo).status).toBe('unchanged');
    expect(readJson(file).writtenAt).toBe('2026-12-09T10:00:00.000Z');

    sh(repo, 'git remote set-url origin git@github.com:acme/gadgets.git');
    expect(ensureRepositoryWorkContext(repo).status).toBe('written');
    expect(readWorkContextFile(file)?.attributes).toEqual({ 'vcs.repository.url.full': 'ssh://github.com/acme/gadgets.git' });
  });

  it('never replaces a worktree-scoped file', () => {
    const file = workContextFile(commonDirOf(repo));
    const worktreeScoped = JSON.stringify({
      version: 1,
      scope: 'worktree',
      writtenAt: '2026-12-09T10:00:00.000Z',
      attributes: { 'factory.slot.id': '1' },
    });
    fs.writeFileSync(file, worktreeScoped);
    expect(ensureRepositoryWorkContext(repo).status).toBe('skipped');
    expect(fs.readFileSync(file, 'utf8')).toBe(worktreeScoped);
  });

  it('skips a checkout without a remote URL', () => {
    sh(repo, 'git remote remove origin');
    expect(ensureRepositoryWorkContext(repo).status).toBe('skipped');
    expect(fs.existsSync(workContextFile(commonDirOf(repo)))).toBe(false);
  });
});

describe('lifecycle: launch, work-bind, teardown', () => {
  function slotEntry(): Record<string, unknown> {
    return {
      version: 1,
      agentId: 1,
      projectName: 'minimal',
      mode: 'external',
      workDir: worktree,
      worktreePath: worktree,
      branch: 'main-abcd-har-agent-1-wxyz',
      createdAt: '2026-11-12T10:00:00.000Z',
      status: 'active',
    };
  }

  it('launch writes the worktree and repository contexts; teardown removes the worktree one', async () => {
    mockSlotEntry.current = slotEntry();
    const launch = await launchEnvironment({ repoPath: repo, agentId: 1, capture: true, workUnitId: '416' });
    expect(launch.code).toBe(0);
    const file = workContextFile(gitDirOf(worktree));
    expect(readJson(file).attributes).toMatchObject({
      'factory.work_unit.id': '416',
      'factory.attempt.id': launch.attemptId,
      'factory.slot.id': '1',
    });
    expect(readJson(workContextFile(commonDirOf(repo))).scope).toBe('repository');

    const teardown = await teardownEnvironment({ repoPath: repo, agentId: 1, capture: true });
    expect(teardown.code).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(worktree)).toBe(true);
    expect(readJson(workContextFile(commonDirOf(repo))).scope).toBe('repository');
  });

  it('a root-mode launch writes the repository context only', async () => {
    mockSlotEntry.current = { ...slotEntry(), mode: 'root', workDir: repo, worktreePath: undefined };
    const launch = await launchEnvironment({ repoPath: repo, agentId: 1, capture: true, workUnitId: '416' });
    expect(launch.code).toBe(0);
    expect(readJson(workContextFile(commonDirOf(repo))).scope).toBe('repository');
    expect(fs.existsSync(workContextFile(gitDirOf(worktree)))).toBe(false);
  });

  it('work-bind declares the bound attempt, a rebind replaces it, binding the same unit keeps it', () => {
    fs.rmSync(getSlotRegistryPath(repo, 1), { force: true });
    writeSlotRegistry(repo, {
      agentId: 1,
      projectName: 'minimal',
      mode: 'worktree',
      workDir: worktree,
      worktreePath: worktree,
      branch: 'main-abcd-har-agent-1-wxyz',
      createdAt: '2026-11-12T10:00:00.000Z',
      notifyControl: false,
    });
    const file = workContextFile(gitDirOf(worktree));

    const first = bindWorkUnit({ repoPath: repo, agentId: 1, workUnitId: 'W-1', source: 'github', env: {} });
    expect(readJson(file).attributes).toEqual({
      'factory.work_unit.id': 'W-1',
      'factory.work_unit.source': 'github',
      'factory.attempt.id': first.attemptId,
      'factory.slot.id': '1',
      'vcs.repository.url.full': REPO_URL,
    });
    const writtenAt = readJson(file).writtenAt;

    const same = bindWorkUnit({ repoPath: repo, agentId: 1, workUnitId: 'W-1', title: 'More detail', env: {} });
    expect(same.changed).toBe(false);
    expect(readJson(file).writtenAt).toBe(writtenAt);

    const second = bindWorkUnit({ repoPath: repo, agentId: 1, workUnitId: 'W-2', env: {} });
    expect(second.attemptId).not.toBe(first.attemptId);
    expect(readJson(file).attributes).toMatchObject({
      'factory.work_unit.id': 'W-2',
      'factory.attempt.id': second.attemptId,
    });
  });
});
