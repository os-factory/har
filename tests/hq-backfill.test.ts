import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { HQ_BACKFILL_MAX_AGE_MS } from '../src/core/hq-backfill';
import { backfillHqRepositories, chooseHqRepositories } from '../src/core/hq-repositories';
import { sessionContextFile, writeSessionContextFile } from '../src/core/session-context';
import { buildHqDestination, writeDestinations } from '../src/core/telemetry-destinations';
import { writeTelemetryLevel } from '../src/core/telemetry-config';
import { createWorkAttempt, upsertWorkUnit, bindValidationToAttempt } from '../src/core/work-units';
import type { DestinationRepositoryScope, ValidationRecord } from '../src/harness/schema';

const REPO_URL = 'https://github.com/acme/app.git';
const ENV_KEYS = [
  'HAR_TELEMETRY',
  'HAR_TELEMETRY_CONFIG_PATH',
  'HAR_CONTROL_DISABLED',
  'HAR_CONTROL_API_URL',
  'HAR_CONTROL_REGISTRY_PATH',
  'HAR_OTEL_HOOKS_HOME',
  'HAR_DESTINATIONS_DIR',
  'HAR_INGEST_QUEUE_DIR',
  'HAR_PORTAL_URL',
  'HAR_PORTAL_TOKEN',
  'HAR_PORTAL_TARGETS_PATH',
  'HAR_CREDENTIALS_PATH',
  'HAR_SESSIONS_DIR',
] as const;

type QueuedRecord = { type: string } & Record<string, unknown>;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function makeRepo(tmp: string): string {
  const repoPath = path.join(tmp, 'repo');
  fs.mkdirSync(repoPath);
  fs.writeFileSync(path.join(repoPath, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
  git(repoPath, 'init', '-q', '-b', 'main');
  git(repoPath, '-c', 'user.email=har@test.local', '-c', 'user.name=har', 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repoPath, 'remote', 'add', 'origin', REPO_URL);
  return repoPath;
}

describe('choosing a repository for Kerno sends what it ran before (#594)', () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let repoPath: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-hq-backfill-')));
    delete process.env.HAR_TELEMETRY;
    process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmp, 'telemetry.json');
    process.env.HAR_CONTROL_DISABLED = 'true';
    process.env.HAR_CONTROL_REGISTRY_PATH = path.join(tmp, 'repos.json');
    process.env.HAR_OTEL_HOOKS_HOME = path.join(tmp, 'otel-hooks');
    process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
    process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
    process.env.HAR_SESSIONS_DIR = path.join(tmp, 'sessions');
    process.env.HAR_PORTAL_URL = 'http://hq.test';
    process.env.HAR_PORTAL_TOKEN = 'hq-ingest-key';
    process.env.HAR_PORTAL_TARGETS_PATH = path.join(tmp, 'portal-targets.json');
    process.env.HAR_CREDENTIALS_PATH = path.join(tmp, 'credentials.json');
    writeTelemetryLevel('full');
    repoPath = makeRepo(tmp);
    writeDestinations({ version: 2, destinations: [{ ...buildHqDestination({ baseUrl: 'http://hq.test/ingest' }), repositories: [] }] });
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const queueDir = () => path.join(tmp, 'queue', 'hq');

  function queuedEntries(): Array<{ kind: string; body: { records?: QueuedRecord[]; envelopes?: unknown[]; files?: unknown[] } }> {
    if (!fs.existsSync(queueDir())) return [];
    return fs
      .readdirSync(queueDir())
      .filter((name) => name.endsWith('.json') && name !== 'state.json')
      .sort()
      .map((name) => JSON.parse(fs.readFileSync(path.join(queueDir(), name), 'utf8')));
  }

  // `FactoryLines` is queued on every choice, backfill or not.
  const queuedRecords = (): QueuedRecord[] =>
    queuedEntries()
      .flatMap((entry) => entry.body.records ?? [])
      .filter((record) => record.type !== 'FactoryLines');
  const queuedTypes = (): string[] => queuedRecords().map((record) => record.type);

  /** A full verify of the repository made `ageMs` ago, with one stage artifact written to the checkout. */
  function pastVerify(ageMs = 60_000, options: { commitSha?: string; attemptId?: string; status?: 'pass' | 'fail' } = {}): ValidationRecord {
    const at = new Date(Date.now() - ageMs).toISOString();
    const bytes = Buffer.from('stage log\n');
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const artifactsRoot = path.join(repoPath, '.har', 'artifacts');
    fs.mkdirSync(path.join(artifactsRoot, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(artifactsRoot, 'logs', 'unit.log'), bytes);
    const validation: ValidationRecord = {
      validationId: crypto.randomUUID(),
      treeHash: crypto.randomBytes(20).toString('hex'),
      branch: 'main',
      workDir: repoPath,
      harnessRoot: repoPath,
      status: options.status ?? 'pass',
      full: true,
      changedFiles: [],
      createdAt: at,
      updatedAt: at,
      startedAt: at,
      finishedAt: at,
      ...(options.commitSha ? { commitSha: options.commitSha } : {}),
      ...(options.attemptId ? { attemptId: options.attemptId } : {}),
      stageResults: [
        {
          stageId: 'unit',
          status: 'passed',
          addedBy: 'policy',
          durationMs: 10,
          logDigest: sha256,
          artifacts: [{ name: 'logs/unit.log', sha256, size: bytes.length, mediaType: 'text/plain' }],
        },
      ],
    };
    const dir = path.join(repoPath, '.har', 'validations');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${validation.treeHash}.json`), JSON.stringify(validation));
    return validation;
  }

  /** A slot occupancy with a work unit, and the agent session that ran in it. */
  function pastSession(ageMs = 60_000): { attemptId: string } {
    const at = new Date(Date.now() - ageMs).toISOString();
    upsertWorkUnit(repoPath, { workUnitId: 'GH-594', source: 'github' });
    const attempt = createWorkAttempt(repoPath, {
      attemptId: crypto.randomUUID(),
      workUnitId: 'GH-594',
      agentId: 1,
      branch: 'main',
      baseCommit: 'a'.repeat(40),
      createdAt: at,
      endedAt: at,
    });
    const agent = { agentTool: 'cursor', sessionId: `s-${attempt.attemptId.slice(0, 8)}` };
    writeSessionContextFile(sessionContextFile(agent)!, {
      version: 1,
      ...agent,
      segments: [
        {
          from: at,
          to: at,
          reason: 'launch',
          attributes: {
            'factory.attempt.id': attempt.attemptId,
            'factory.work_unit.id': 'GH-594',
            'factory.slot.id': '1',
            'vcs.repository.url.full': REPO_URL,
          },
        },
      ],
    });
    return { attemptId: attempt.attemptId };
  }

  const choose = (scope: DestinationRepositoryScope, options: { backfill?: boolean } = {}) =>
    chooseHqRepositories(
      [{ reference: { path: repoPath, url: REPO_URL }, scope, ...(scope === 'full' ? { content: 'none' as const } : {}) }],
      process.env,
      options,
    );

  it('repos add after a launch and a full verify queues the session and the factory run', () => {
    const { attemptId } = pastSession();
    const validation = pastVerify();
    bindValidationToAttempt(repoPath, { workUnitId: 'GH-594', attemptId, validation });

    const written = choose('usage');

    expect(written.backfill).toMatchObject({ factoryRuns: 1, sessions: 1, attempts: 1, queued: ['hq'] });
    const types = queuedTypes();
    expect(types).toEqual(expect.arrayContaining(['WorkUnit', 'Attempt', 'SessionSegment', 'FactoryRun', 'StageResult']));
    // Occupancy records go first, as they did live: the factory run names the attempt.
    expect(types.indexOf('Attempt')).toBeLessThan(types.indexOf('FactoryRun'));
    expect(queuedRecords().find((record) => record.type === 'FactoryRun')).toMatchObject({
      factoryRunId: validation.validationId,
      attemptId,
      repositoryUrl: REPO_URL,
      evidenceScope: 'usage',
    });
    // `usage` takes no stage logs or artifacts.
    expect(queuedEntries().some((entry) => entry.kind === 'evidence')).toBe(false);
  });

  it('a run from a slot launched without a work unit keeps the attempt its validation recorded', () => {
    // No work unit, so no validation binding: only the validation names the attempt.
    const attemptId = crypto.randomUUID();
    const validation = pastVerify(60_000, { attemptId });

    choose('usage');

    expect(queuedRecords().find((record) => record.type === 'FactoryRun')).toMatchObject({
      factoryRunId: validation.validationId,
      attemptId,
      repositoryUrl: REPO_URL,
    });
  });

  it('a run verified outside a slot carries its repository and no attempt', () => {
    const validation = pastVerify();
    choose('usage');
    expect(queuedRecords().find((record) => record.type === 'FactoryRun')).toMatchObject({
      factoryRunId: validation.validationId,
      attemptId: null,
      repositoryUrl: REPO_URL,
    });
  });

  it('at outline, the evidence still on disk is queued too', () => {
    pastVerify();
    choose('outline');
    const evidence = queuedEntries().filter((entry) => entry.kind === 'evidence');
    expect(evidence).toHaveLength(1);
    expect(evidence[0].body.files).toHaveLength(1);
  });

  it('a verified commit is sent with its binding', () => {
    pastVerify(60_000, { commitSha: 'c'.repeat(40) });
    choose('usage');
    expect(queuedRecords().find((record) => record.type === 'CommitBinding')).toMatchObject({ commitSha: 'c'.repeat(40) });
  });

  it('a commit whose tree was verified again and failed is not bound to the failed run (#605)', () => {
    pastVerify(60_000, { commitSha: 'c'.repeat(40), status: 'fail' });
    choose('usage');
    expect(queuedRecords().find((record) => record.type === 'CommitBinding')).toBeUndefined();
  });

  it('runs older than the backfill window are left out', () => {
    pastVerify(HQ_BACKFILL_MAX_AGE_MS + 60_000);
    pastSession(HQ_BACKFILL_MAX_AGE_MS + 60_000);
    const written = choose('full');
    expect(written.backfill).toMatchObject({ factoryRuns: 0, sessions: 0, attempts: 0 });
    expect(queuedTypes()).toEqual([]);
  });

  it('--no-backfill and the off scope queue nothing earlier', () => {
    pastVerify();
    pastSession();
    expect(choose('usage', { backfill: false }).backfill).toBeUndefined();
    expect(queuedTypes()).toEqual([]);
    expect(choose('off').backfill).toMatchObject({ factoryRuns: 0, queued: [] });
    expect(queuedTypes()).toEqual([]);
  });

  it('not logged in: nothing is queued (connect sends it later)', () => {
    pastVerify();
    delete process.env.HAR_PORTAL_TOKEN;
    expect(choose('usage').backfill).toMatchObject({ factoryRuns: 0, queued: [] });
    expect(queuedTypes()).toEqual([]);

    process.env.HAR_PORTAL_TOKEN = 'hq-ingest-key';
    expect(backfillHqRepositories()).toMatchObject({ factoryRuns: 1, queued: ['hq'] });
    expect(queuedTypes()).toContain('FactoryRun');
  });

  it('choosing it again queues no duplicate entries', () => {
    pastVerify();
    pastSession();
    choose('usage');
    const first = queuedEntries().length;
    choose('usage');
    expect(queuedEntries()).toHaveLength(first);
  });
});
