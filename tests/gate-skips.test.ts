import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  BYPASS_HINT,
  detectGateSkip,
  SKIP_REASON_REQUIRED_MESSAGE,
  checkCommitGate,
  describeGateHooksRefresh,
  refreshGateHooks,
  formatGateSkipMessage,
  installHooks,
  recordCommitAssociation,
  runPreCommitWorker,
} from '../src/core/hooks';
import { GATE_RAN_MARKER, listGateSkips, markGateRan, recordGateSkip } from '../src/core/gate-skips';
import { recordValidation } from '../src/core/validations';
import { buildCommitGateSkipRecord } from '../src/core/ingest-publish';
import { queueHqBackfill } from '../src/core/hq-backfill';
import { summarizeIngestQueues } from '../src/core/ingest-queue';
import { buildHqDestination, writeDestinations } from '../src/core/telemetry-destinations';
import { writeTelemetryLevel } from '../src/core/telemetry-config';
import {
  INGEST_V2_EXTENSION_RECORD_TYPES,
  IngestV2ExtensionRecordSchema,
  IngestV2RecordSchema,
  ingestV2ExtensionRecordKey,
  type CommitGateSkip,
} from '../src/harness/schema';

const REPO_URL = 'https://github.com/acme/app.git';

function sh(cwd: string, command: string, env: NodeJS.ProcessEnv = {}): string {
  return execSync(command, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HAR_SKIP_GATE: '', HAR_SKIP_GATE_REASON: '', ...env },
  }).trim();
}

/** A repo with a commit gate, hooks wired to a no-op worker unless `hooks: false`. */
function initRepo(options: { gate?: Record<string, unknown>; hooks?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-gate-skips-'));
  sh(dir, 'git init -q -b main');
  sh(dir, 'git config user.email dev@test.local');
  sh(dir, 'git config user.name Dev');
  fs.mkdirSync(path.join(dir, '.har'));
  fs.writeFileSync(path.join(dir, '.har', '.gitignore'), 'runs/\nvalidations/\ngate-skips/\n');
  fs.writeFileSync(
    path.join(dir, '.har', 'stages.json'),
    JSON.stringify({ version: '1', stages: [], ...(options.gate ? { commitGate: options.gate } : {}) }),
  );
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  sh(dir, 'git add -A');
  sh(dir, 'git commit -q -m init');
  // `true` swallows `hooks check` / `hooks record-commit`: these tests drive the workers themselves.
  if (options.hooks !== false) installHooks({ repoPath: dir, harInvocation: 'true' });
  return dir;
}

function commit(dir: string, content: string, flags = '', env: NodeJS.ProcessEnv = {}): void {
  fs.writeFileSync(path.join(dir, 'a.txt'), content);
  sh(dir, `git add -A && git commit -q ${flags} -m change`, env);
}

/** A linked worktree on a `har-agent-<id>` branch: the gate blocks there. */
function addAgentWorktree(dir: string, id = 1): string {
  const worktree = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-gate-skips-wt-')), 'wt');
  sh(dir, `git worktree add -q "${worktree}" -b har-agent-${id}`);
  return worktree;
}

function markerExists(checkout: string): boolean {
  return fs.existsSync(path.resolve(checkout, sh(checkout, `git rev-parse --git-path ${GATE_RAN_MARKER}`)));
}

describe('pre-commit: a blocked commit leaves no mark; HAR_SKIP_GATE=1 needs a reason', () => {
  it('blocked, then retried with --no-verify: recorded as no-verify', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    markGateRan(worktree); // an earlier attempt the gate let through
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'unverified\n');
    sh(worktree, 'git add -A');
    expect(runPreCommitWorker(worktree, {}).exitCode).toBe(1);
    expect(markerExists(worktree)).toBe(false);
    sh(worktree, 'git commit -q --no-verify -m retry');
    expect(detectGateSkip(worktree, {})).toBe('no-verify');
  });

  it('HAR_SKIP_GATE=1 where the gate blocks: refused without a reason, let through and recorded with one', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'skipped\n');
    sh(worktree, 'git add -A');

    const refused = runPreCommitWorker(worktree, { HAR_SKIP_GATE: '1', HAR_SKIP_GATE_REASON: '   ' });
    expect(refused).toMatchObject({ exitCode: 1, messages: [SKIP_REASON_REQUIRED_MESSAGE] });
    expect(markerExists(worktree)).toBe(false);

    const allowed = runPreCommitWorker(worktree, { HAR_SKIP_GATE: '1', HAR_SKIP_GATE_REASON: 'hotfix' });
    expect(allowed).toMatchObject({ exitCode: 0, skipped: true });
    expect(allowed.messages[0]).toMatch(/recorded with reason: hotfix/);
    sh(worktree, 'git commit -q --no-verify -m skipped');
    expect(detectGateSkip(worktree, { HAR_SKIP_GATE: '1' })).toBe('skip-env');
  });

  it('HAR_SKIP_GATE=1 where the gate only warns: refused without a reason, and says the warning alone would do', () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'warned\n');
    sh(dir, 'git add -A');
    const refused = checkCommitGate(dir, { HAR_SKIP_GATE: '1' });
    expect(refused.exitCode).toBe(1);
    expect(refused.messages).toEqual([SKIP_REASON_REQUIRED_MESSAGE, expect.stringMatching(/without HAR_SKIP_GATE/)]);
    expect(checkCommitGate(dir, {}).exitCode).toBe(0);
  });

  it('HAR_SKIP_GATE=1 where the gate passes anyway: no reason needed, nothing recorded', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'verified\n');
    recordValidation({ checkoutDir: worktree, harnessRoot: dir, status: 'pass', full: true });
    sh(worktree, 'git add -A');
    const result = runPreCommitWorker(worktree, { HAR_SKIP_GATE: '1' });
    expect(result.exitCode).toBe(0);
    expect(result.skipped).toBeUndefined();
    sh(worktree, 'git commit -q --no-verify -m verified');
    expect(detectGateSkip(worktree, { HAR_SKIP_GATE: '1' })).toBeUndefined();
  });

  it('without a mark, a commit the gate would have let through is not recorded either way', () => {
    const dir = initRepo();
    const worktree = addAgentWorktree(dir);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'verified\n');
    recordValidation({ checkoutDir: worktree, harnessRoot: dir, status: 'pass', full: true });
    sh(worktree, 'git add -A && git commit -q --no-verify -m verified');
    expect(detectGateSkip(worktree, {})).toBeUndefined();
    sh(worktree, 'git commit -q --no-verify --allow-empty -m empty');
    expect(detectGateSkip(worktree, { HAR_SKIP_GATE: '1' })).toBeUndefined();
  });
});

describe('detectGateSkip', () => {
  it('a commit the pre-commit gate ran for is not a skip, and the mark is taken', () => {
    const dir = initRepo();
    commit(dir, 'gated\n');
    markGateRan(dir);
    expect(detectGateSkip(dir, {})).toBeUndefined();
    expect(fs.existsSync(path.join(dir, '.git', GATE_RAN_MARKER))).toBe(false);
    // Taken: the next commit without a mark is a --no-verify one.
    expect(detectGateSkip(dir, {})).toBe('no-verify');
  });

  it('HAR_SKIP_GATE=1 is a skip-env skip, even with the hooks not wired', () => {
    const dir = initRepo({ hooks: false });
    commit(dir, 'skipped\n');
    expect(detectGateSkip(dir, { HAR_SKIP_GATE: '1' })).toBe('skip-env');
  });

  it('no mark while the pre-commit hook is wired is --no-verify; without the hook it is nothing', () => {
    const wired = initRepo();
    commit(wired, 'no verify\n', '--no-verify');
    expect(detectGateSkip(wired, {})).toBe('no-verify');

    const unwired = initRepo({ hooks: false });
    commit(unwired, 'no hooks\n');
    expect(detectGateSkip(unwired, {})).toBeUndefined();
  });

  it('a mark from an earlier, unfinished attempt does not count', () => {
    const dir = initRepo();
    commit(dir, 'late\n', '--no-verify');
    markGateRan(dir, { now: new Date(Date.now() - 20 * 60_000) });
    expect(detectGateSkip(dir, {})).toBe('no-verify');
  });

  it('nothing while the gate is off, or with no harness', () => {
    const off = initRepo({ gate: { enabled: false } });
    commit(off, 'off\n', '--no-verify');
    expect(detectGateSkip(off, { HAR_SKIP_GATE: '1' })).toBeUndefined();

    const bare = initRepo();
    fs.rmSync(path.join(bare, '.har', 'stages.json'));
    commit(bare, 'no harness\n', '--no-verify');
    expect(detectGateSkip(bare, { HAR_SKIP_GATE: '1' })).toBeUndefined();
  });

  it('nothing for commits the gate never checks: cherry-picks and merges', () => {
    const dir = initRepo();
    sh(dir, 'git checkout -q -b side');
    commit(dir, 'side\n', '--no-verify');
    const side = sh(dir, 'git rev-parse HEAD');
    sh(dir, 'git checkout -q main');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'main\n');
    sh(dir, 'git add -A && git commit -q --no-verify -m main');

    sh(dir, `git cherry-pick ${side}`);
    expect(detectGateSkip(dir, {})).toBeUndefined();

    sh(dir, 'git reset -q --hard HEAD~1');
    sh(dir, 'git merge -q --no-ff --no-edit side');
    expect(detectGateSkip(dir, { HAR_SKIP_GATE: '1' })).toBeUndefined();
  });
});

describe('post-commit records commits made past the gate', () => {
  it('HAR_SKIP_GATE=1 with a reason: the commit, tree, branch, author, time and reason', async () => {
    const dir = initRepo();
    commit(dir, 'skipped\n');
    const saved = { skip: process.env.HAR_SKIP_GATE, reason: process.env.HAR_SKIP_GATE_REASON };
    process.env.HAR_SKIP_GATE = '1';
    process.env.HAR_SKIP_GATE_REASON = '  hotfix for prod outage  ';
    try {
      const result = await recordCommitAssociation(dir);
      expect(result.skip).toMatchObject({
        commitSha: sh(dir, 'git rev-parse HEAD'),
        tree: sh(dir, 'git rev-parse HEAD^{tree}'),
        via: 'skip-env',
        reason: 'hotfix for prod outage',
        branch: 'main',
        authorName: 'Dev',
        authorEmail: 'dev@test.local',
        repoPath: dir,
        harnessRoot: dir,
      });
      expect(Date.parse(result.skip!.committedAt)).not.toBeNaN();
      expect(formatGateSkipMessage(result.skip!)).toMatch(/recorded with reason: hotfix for prod outage/);
    } finally {
      for (const [key, value] of [['HAR_SKIP_GATE', saved.skip], ['HAR_SKIP_GATE_REASON', saved.reason]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const [stored] = listGateSkips(dir);
    expect(stored?.commitSha).toBe(sh(dir, 'git rev-parse HEAD'));
    expect(stored?.relativePath).toMatch(/^\d{4}-\d{2}-\d{2}\/[0-9a-f]{40}\.json$/);
  });

  it('a HAR_SKIP_GATE=1 commit through a hook block from before BE-3893 (worker never ran) is recorded without a reason', async () => {
    const dir = initRepo();
    commit(dir, 'skipped\n');
    const saved = process.env.HAR_SKIP_GATE;
    process.env.HAR_SKIP_GATE = '1';
    delete process.env.HAR_SKIP_GATE_REASON;
    try {
      const { skip } = await recordCommitAssociation(dir);
      expect(skip?.reason).toBeUndefined();
      expect(formatGateSkipMessage(skip!)).toMatch(/without a reason: .*run har hooks install/);
    } finally {
      if (saved === undefined) delete process.env.HAR_SKIP_GATE;
      else process.env.HAR_SKIP_GATE = saved;
    }
  });

  it('the author is the identity in the commit itself, not the .mailmap one (it must match what GitHub reports)', async () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, '.mailmap'), 'Real Name <real@test.local> Dev <dev@test.local>\n');
    commit(dir, 'mapped\n');
    const saved = process.env.HAR_SKIP_GATE;
    process.env.HAR_SKIP_GATE = '1';
    try {
      const { skip } = await recordCommitAssociation(dir);
      expect(skip).toMatchObject({ authorName: 'Dev', authorEmail: 'dev@test.local' });
    } finally {
      if (saved === undefined) delete process.env.HAR_SKIP_GATE;
      else process.env.HAR_SKIP_GATE = saved;
    }
  });

  it('a commit the gate checked leaves no record', async () => {
    const dir = initRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'checked\n');
    sh(dir, 'git add -A');
    runPreCommitWorker(dir, {});
    sh(dir, 'git commit -q --no-verify -m checked');
    const result = await recordCommitAssociation(dir);
    expect(result.skip).toBeUndefined();
    expect(listGateSkips(dir)).toEqual([]);
  });

  it('the bypass hint names the reason variable and says both ways are recorded', () => {
    expect(BYPASS_HINT).toContain('HAR_SKIP_GATE_REASON');
    expect(BYPASS_HINT).toContain('--no-verify');
    expect(BYPASS_HINT).toContain('recorded');
  });
});

function skipFixture(overrides: Partial<CommitGateSkip> = {}): CommitGateSkip {
  return {
    commitSha: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    via: 'skip-env',
    reason: 'hotfix',
    branch: 'main',
    authorName: 'Dev',
    authorEmail: 'dev@test.local',
    committedAt: '2026-12-18T10:00:00+01:00',
    recordedAt: '2026-12-18T09:00:01.000Z',
    repoPath: '/home/dev/app',
    harnessRoot: '/home/dev/app',
    agentId: 1,
    workUnitId: 'BE-3893',
    attemptId: '0b2016f1-5a40-4215-a40c-d2894125f826',
    ...overrides,
  };
}

describe('CommitGateSkip record', () => {
  it('is an extension record keyed by repository and commit, with no local path', () => {
    expect(INGEST_V2_EXTENSION_RECORD_TYPES).toContain('CommitGateSkip');
    const record = buildCommitGateSkipRecord(skipFixture(), REPO_URL);
    const parsed = IngestV2ExtensionRecordSchema.parse(record);
    expect(IngestV2RecordSchema.safeParse(record).success).toBe(false);
    expect(parsed).toEqual({
      type: 'CommitGateSkip',
      repositoryUrl: REPO_URL,
      commitSha: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      branch: 'main',
      authorName: 'Dev',
      authorEmail: 'dev@test.local',
      committedAt: '2026-12-18T09:00:00.000Z',
      via: 'skip-env',
      reason: 'hotfix',
      agentId: 1,
      workUnitId: 'BE-3893',
      attemptId: '0b2016f1-5a40-4215-a40c-d2894125f826',
    });
    expect(ingestV2ExtensionRecordKey(parsed)).toBe(JSON.stringify([REPO_URL, 'a'.repeat(40)]));
    expect(JSON.stringify(record)).not.toContain('/home/dev');
  });

  it('no reason is null; a --no-verify record never carries one; no remote stays local', () => {
    expect(buildCommitGateSkipRecord(skipFixture({ reason: undefined }), REPO_URL)).toMatchObject({ reason: null });
    expect(buildCommitGateSkipRecord(skipFixture({ via: 'no-verify' }), REPO_URL)).toMatchObject({
      via: 'no-verify',
      reason: null,
    });
    expect(buildCommitGateSkipRecord(skipFixture(), undefined)).toBeUndefined();
    expect(buildCommitGateSkipRecord(skipFixture({ commitSha: 'not-a-sha' }), REPO_URL)).toBeUndefined();
  });
});

describe('backfill queues commits made past the gate for Kerno', () => {
  const ENV_KEYS = [
    'HAR_TELEMETRY',
    'HAR_TELEMETRY_CONFIG_PATH',
    'HAR_DESTINATIONS_DIR',
    'HAR_INGEST_QUEUE_DIR',
    'HAR_PORTAL_URL',
    'HAR_PORTAL_TOKEN',
    'HAR_SESSIONS_DIR',
    'HAR_CONTROL_DISABLED',
  ] as const;
  const saved: Record<string, string | undefined> = {};
  let tmp: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-gate-skips-queue-')));
    delete process.env.HAR_TELEMETRY;
    process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmp, 'telemetry.json');
    process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
    process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
    process.env.HAR_SESSIONS_DIR = path.join(tmp, 'sessions');
    process.env.HAR_PORTAL_URL = 'http://hq.test';
    process.env.HAR_PORTAL_TOKEN = 'hq-ingest-key';
    process.env.HAR_CONTROL_DISABLED = 'true';
    writeTelemetryLevel('full');
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('recent skips are queued as CommitGateSkip records; old ones are not', () => {
    const dir = initRepo();
    sh(dir, `git remote add origin ${REPO_URL}`);
    const destinations = [
      { ...buildHqDestination({ baseUrl: 'http://hq.test/ingest' }), repositories: [{ path: dir, url: REPO_URL, scope: 'outline' as const }] },
    ];
    writeDestinations({ version: 2, destinations });
    const now = Date.now();
    recordGateSkip({ ...skipFixture(), repoPath: dir, harnessRoot: dir, committedAt: new Date(now - 60_000).toISOString() });
    recordGateSkip({
      ...skipFixture({ commitSha: 'c'.repeat(40) }),
      repoPath: dir,
      harnessRoot: dir,
      committedAt: new Date(now - 30 * 24 * 60 * 60_000).toISOString(),
    });

    const result = queueHqBackfill(dir, [dir], { destinations, now });

    expect(result.gateSkips).toBe(1);
    const queueDir = path.join(tmp, 'queue', 'hq');
    const records = fs
      .readdirSync(queueDir)
      .filter((name) => name.endsWith('.json') && name !== 'state.json')
      .flatMap((name) => JSON.parse(fs.readFileSync(path.join(queueDir, name), 'utf8')).body.records as Array<{ type: string; commitSha?: string }>)
      .filter((record) => record.type === 'CommitGateSkip');
    expect(records.map((record) => record.commitSha)).toEqual(['a'.repeat(40)]);
    expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')?.depth).toBeGreaterThan(0);
  });
});

describe('refreshGateHooks: outdated HAR blocks are brought up to date', () => {
  const OLD_PRE_COMMIT_CONDITION = 'if [ "$HAR_SKIP_GATE" != "1" ] && [ -x ';

  function makeOutdated(file: string): void {
    const content = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, content.replace('if [ -x ', OLD_PRE_COMMIT_CONDITION));
  }

  it("rewrites an outdated block in the clone's own hooks directory, and leaves a current one alone", () => {
    const dir = initRepo();
    expect(refreshGateHooks(dir)).toEqual({ refreshed: [], outdatedTracked: [] });
    const preCommit = path.join(dir, '.git', 'hooks', 'pre-commit');
    makeOutdated(preCommit);
    expect(fs.readFileSync(preCommit, 'utf8')).toContain(OLD_PRE_COMMIT_CONDITION);

    const result = refreshGateHooks(dir);

    expect(result).toEqual({ refreshed: ['pre-commit'], outdatedTracked: [] });
    expect(fs.readFileSync(preCommit, 'utf8')).not.toContain('HAR_SKIP_GATE');
    expect(describeGateHooksRefresh(result)).toMatch(/updated HAR's pre-commit hook/);
    expect(refreshGateHooks(dir).refreshed).toEqual([]);
  });

  it("reports an outdated block in husky's tracked hooks instead of changing it", () => {
    const dir = initRepo({ hooks: false });
    sh(dir, 'git config core.hooksPath .husky/_');
    fs.mkdirSync(path.join(dir, '.husky'));
    installHooks({ repoPath: dir, managed: true, harInvocation: 'true' });
    const tracked = path.join(dir, '.husky', 'pre-commit');
    makeOutdated(tracked);
    const before = fs.readFileSync(tracked, 'utf8');

    const result = refreshGateHooks(dir);

    expect(result.refreshed).toEqual([]);
    expect(result.outdatedTracked).toEqual([tracked]);
    expect(fs.readFileSync(tracked, 'utf8')).toBe(before);
    expect(describeGateHooksRefresh(result)).toMatch(/har hooks install --managed/);
  });
});
