import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installHooks, getHooksStatus, uninstallHooks } from '../../src/core/hooks';
import {
  parsePrePushUpdates,
  publishProofs,
  publishProofsIfPushed,
  publishProofsOnPush,
  queuedEntryConcerns,
  sendVerifiedProof,
  resolveProofPublishTimeoutMs,
} from '../../src/core/proof-publish';
import { publishIngest } from '../../src/core/ingest-publish';
import { summarizeIngestQueues } from '../../src/core/ingest-queue';
import { buildHqDestination, writeDestinations } from '../../src/core/telemetry-destinations';
import type { HarDestination } from '../../src/harness/schema';

/**
 * #720: proofs are published when the branch is pushed. The end-to-end tests
 * push to a bare remote through the real pre-push hook, which runs this
 * checkout's CLI from source (tsx), with the fake git-factory.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const FAKE = path.join(__dirname, '..', 'fixtures', 'factory-commits', 'fake-git-factory');
const HAR_FROM_SOURCE = `"${process.execPath}" "${path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')}" "${path.join(ROOT, 'src', 'index.ts')}"`;
const NOTES = 'refs/notes/factory';

const ENV_KEYS = [
  'HAR_FACTORY_PROOF_BIN',
  'FAKE_GIT_FACTORY_LOG',
  'HAR_INGEST_QUEUE_DIR',
  'HAR_PORTAL_URL',
  'HAR_PORTAL_TOKEN',
  'HAR_PROOF_PUBLISH_TIMEOUT',
  'GIT_SSH_COMMAND',
] as const;

let tmp: string;
let log: string;
/** The fake, reporting 0.4.0 (`git factory sync`): HAR reads the version without the test's process.env. */
let FAKE_BIN: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-proof-publish-')));
  log = path.join(tmp, 'git-factory.jsonl');
  FAKE_BIN = path.join(tmp, 'git-factory');
  fs.writeFileSync(FAKE_BIN, `#!/bin/sh\nFAKE_GIT_FACTORY_VERSION=0.4.0 FAKE_GIT_FACTORY_LOG="${log}" exec "${FAKE}" "$@"\n`, { mode: 0o755 });
  process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
  process.env.FAKE_GIT_FACTORY_LOG = log;
  delete process.env.HAR_INGEST_QUEUE_DIR;
  delete process.env.HAR_PROOF_PUBLISH_TIMEOUT;
  delete process.env.GIT_SSH_COMMAND;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim();
}

function factoryCalls(): string[][] {
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
}

/** A bare remote whose pre-receive appends every pushed ref, in order, to `<remote>.refs`. */
function bareRemote(name = 'remote.git', extraPreReceive = ''): { dir: string; refsLog: string } {
  const dir = path.join(tmp, name);
  const refsLog = `${dir}.refs`;
  git(tmp, ['init', '-q', '--bare', '-b', 'main', dir]);
  fs.writeFileSync(
    path.join(dir, 'hooks', 'pre-receive'),
    `#!/bin/sh\nwhile read old new ref; do\n  echo "$ref" >> "${refsLog}"\n  case "$ref" in refs/notes/*) ${extraPreReceive || ':'} ;; esac\ndone\nexit 0\n`,
    { mode: 0o755 },
  );
  return { dir, refsLog };
}

interface RepoOptions {
  proofs?: string;
  push?: 'on' | 'off';
  remoteUrl?: string;
  name?: string;
}

/** A checkout with `.har/harness.env`, one commit on main pushed to origin when it is a bare remote. */
function checkout(options: RepoOptions = {}): string {
  const dir = path.join(tmp, options.name ?? 'work');
  fs.mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'har@test.local']);
  git(dir, ['config', 'user.name', 'har']);
  fs.mkdirSync(path.join(dir, '.har'));
  fs.writeFileSync(path.join(dir, '.har', 'stages.json'), JSON.stringify({ version: '1', verificationStages: [], stages: [] }));
  const env = [
    'HARNESS_PROJECT_NAME=x',
    ...(options.proofs ? [`HAR_FACTORY_PROOF=${options.proofs}`] : []),
    ...(options.push ? [`HAR_FACTORY_PROOF_PUSH=${options.push}`] : []),
  ];
  fs.writeFileSync(path.join(dir, '.har', 'harness.env'), `${env.join('\n')}\n`);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  if (options.remoteUrl) {
    git(dir, ['remote', 'add', 'origin', options.remoteUrl]);
  }
  return dir;
}

/** Commit a change and give it a local proof (a factory note), as the post-commit hook does after a verify. */
function verifiedCommit(dir: string, file = 'b.txt'): { commit: string; tree: string } {
  fs.writeFileSync(path.join(dir, file), `${file}\n`);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--no-verify', '-m', `add ${file}`], { HAR_SKIP_GATE: '1' });
  const commit = git(dir, ['rev-parse', 'HEAD']);
  const tree = git(dir, ['rev-parse', 'HEAD^{tree}']);
  git(dir, ['notes', '--ref', NOTES, 'add', '-m', JSON.stringify({ attestations: [{ tree }] }), commit]);
  return { commit, tree };
}

function push(dir: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const started = Date.now();
  const child = spawnSync('git', ['push', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, HAR_FACTORY_PROOF_BIN: FAKE_BIN, FAKE_GIT_FACTORY_LOG: log, ...env },
    timeout: 90_000,
  });
  return { code: child.status, stderr: child.stderr ?? '', ms: Date.now() - started };
}

function refsPushed(refsLog: string): string[] {
  return fs.existsSync(refsLog) ? fs.readFileSync(refsLog, 'utf8').split('\n').filter(Boolean) : [];
}

describe('helpers', () => {
  it('parses the lines git gives pre-push', () => {
    expect(
      parsePrePushUpdates(`refs/heads/main ${'a'.repeat(40)} refs/heads/main ${'0'.repeat(40)}\n\nbad line\n`),
    ).toEqual([{ localRef: 'refs/heads/main', localSha: 'a'.repeat(40), remoteRef: 'refs/heads/main', remoteSha: '0'.repeat(40) }]);
  });

  it('takes the time limit from the argument, then HAR_PROOF_PUBLISH_TIMEOUT (seconds), else 8 s', () => {
    expect(resolveProofPublishTimeoutMs({})).toBe(8_000);
    expect(resolveProofPublishTimeoutMs({ HAR_PROOF_PUBLISH_TIMEOUT: '2.5' })).toBe(2_500);
    expect(resolveProofPublishTimeoutMs({ HAR_PROOF_PUBLISH_TIMEOUT: 'soon' })).toBe(8_000);
    expect(resolveProofPublishTimeoutMs({ HAR_PROOF_PUBLISH_TIMEOUT: '2' }, 3_000)).toBe(3_000);
    expect(resolveProofPublishTimeoutMs({}, 1)).toBe(500);
  });

  it("selects queued proofs by their statement's tree and commit bindings by sha", () => {
    const envelope = (tree: string) => ({
      payloadType: 'application/vnd.in-toto+json',
      payload: Buffer.from(JSON.stringify({ subject: [{ digest: { gitTree: tree } }] })).toString('base64'),
      signatures: [],
    });
    const commits = [{ commit: 'c1', tree: 't1' }];
    expect(queuedEntryConcerns({ kind: 'proofs', body: { envelopes: [envelope('t1')] } }, commits)).toBe(true);
    expect(queuedEntryConcerns({ kind: 'proofs', body: { envelopes: [envelope('t2')] } }, commits)).toBe(false);
    const binding = (commitSha: string) => ({ records: [{ type: 'CommitBinding', commitSha }] }) as never;
    expect(queuedEntryConcerns({ kind: 'records', body: binding('c1') }, commits)).toBe(true);
    expect(queuedEntryConcerns({ kind: 'records', body: binding('c2') }, commits)).toBe(false);
    expect(queuedEntryConcerns({ kind: 'evidence', body: { files: [] } }, commits)).toBe(false);
  });
});

describe('har hooks install: the pre-push hook', () => {
  it('is installed with proofs on, shown by status, and removed by uninstall', () => {
    const dir = checkout({ proofs: 'notes', push: 'on' });
    const result = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(result.prePush).toBe('created');
    const hook = fs.readFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), 'utf8');
    expect(hook).toContain('"$HAR_PROOF_PUBLISHING" != "1"');
    expect(hook).toContain('har-pre-push" "$1" "$2" || true');
    expect(fs.readFileSync(path.join(dir, '.git', 'hooks', 'har-pre-push'), 'utf8')).toContain('hooks pre-push "$1" "$2"');
    expect(getHooksStatus(dir)).toMatchObject({ prePushInstalled: true, factoryProofPush: true });
    uninstallHooks(dir);
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-push'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'har-pre-push'))).toBe(false);
  });

  it('is not installed with proofs off, and keeps an existing pre-push hook', () => {
    const dir = checkout();
    const own = '#!/bin/sh\necho mine\n';
    fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), own, { mode: 0o755 });
    expect(installHooks({ repoPath: dir, harInvocation: 'har' }).prePush).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), 'utf8')).toBe(own);
    expect(getHooksStatus(dir).prePushInstalled).toBe(false);
  });
});

describe('git push with the pre-push hook (end to end)', () => {
  it("pushes the verified commit's note before the branch reaches the remote", () => {
    const remote = bareRemote();
    const dir = checkout({ proofs: 'notes', push: 'on', remoteUrl: remote.dir });
    installHooks({ repoPath: dir, harInvocation: HAR_FROM_SOURCE });
    const { commit } = verifiedCommit(dir);

    const pushed = push(dir, ['-q', 'origin', 'main']);
    expect(pushed.code).toBe(0);
    expect(refsPushed(remote.refsLog)).toEqual([NOTES, 'refs/heads/main']);
    expect(git(remote.dir, ['notes', '--ref', NOTES, 'list', commit])).not.toBe('');
    expect(pushed.stderr).toContain('har: 1 proof: notes pushed to origin');

    // A second push changes nothing and reaches git-factory no more: the notes are already there.
    const calls = factoryCalls().length;
    git(dir, ['commit', '-q', '--allow-empty', '--no-verify', '-m', 'unproven'], { HAR_SKIP_GATE: '1' });
    expect(push(dir, ['-q', 'origin', 'main']).code).toBe(0);
    expect(factoryCalls()).toHaveLength(calls);
    expect(refsPushed(remote.refsLog)).toEqual([NOTES, 'refs/heads/main', 'refs/heads/main']);
  }, 90_000);

  it('merges and retries a notes push rejected because the remote moved; the branch still goes through', () => {
    const remote = bareRemote();
    // Another clone with its own proven commit, whose notes reach the remote while ours are on their way.
    const other = checkout({ name: 'other', remoteUrl: remote.dir });
    git(other, ['push', '-q', 'origin', 'main']);
    const theirs = verifiedCommit(other, 'theirs.txt');
    git(other, ['push', '-q', 'origin', 'main']);

    const dir = path.join(tmp, 'work');
    git(tmp, ['clone', '-q', remote.dir, dir]);
    git(dir, ['config', 'user.email', 'har@test.local']);
    git(dir, ['config', 'user.name', 'har']);
    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HARNESS_PROJECT_NAME=x\nHAR_FACTORY_PROOF=notes\nHAR_FACTORY_PROOF_PUSH=on\n');
    // The race: the first time HAR pushes the notes, the other clone pushes its notes first.
    const marker = path.join(tmp, 'raced');
    fs.writeFileSync(
      path.join(dir, '.git', 'hooks', 'pre-push'),
      `#!/bin/sh\nif [ "$HAR_PROOF_PUBLISHING" = "1" ] && [ ! -f "${marker}" ]; then\n  touch "${marker}"\n  git -C "${other}" push -q origin ${NOTES}:${NOTES}\nfi\n`,
      { mode: 0o755 },
    );
    installHooks({ repoPath: dir, harInvocation: HAR_FROM_SOURCE });
    const ours = verifiedCommit(dir, 'ours.txt');

    const pushed = push(dir, ['-q', 'origin', 'main']);
    expect(fs.existsSync(marker)).toBe(true);
    expect(pushed.code).toBe(0);
    expect(pushed.stderr).not.toContain('proofs not published');
    // Both notes on the remote, and ours before the branch.
    expect(git(remote.dir, ['notes', '--ref', NOTES, 'list', ours.commit])).not.toBe('');
    expect(git(remote.dir, ['notes', '--ref', NOTES, 'list', theirs.commit])).not.toBe('');
    expect(git(remote.dir, ['rev-parse', 'refs/heads/main'])).toBe(ours.commit);
    const refs = refsPushed(remote.refsLog);
    expect(refs.lastIndexOf(NOTES)).toBeLessThan(refs.lastIndexOf('refs/heads/main'));
    // The sync started over after the rejection.
    expect(factoryCalls().filter((argv) => argv[0] === 'sync')).toHaveLength(1);
  }, 90_000);

  it('lets the push through with one warning line when the notes cannot be pushed in time', () => {
    // The remote takes the branch but hangs on the notes.
    const remote = bareRemote('slow.git', 'sleep 30');
    const dir = checkout({ proofs: 'notes', push: 'on', remoteUrl: remote.dir });
    installHooks({ repoPath: dir, harInvocation: HAR_FROM_SOURCE });
    verifiedCommit(dir);

    const pushed = push(dir, ['-q', 'origin', 'main'], { HAR_PROOF_PUBLISH_TIMEOUT: '2' });
    expect(pushed.code).toBe(0);
    expect(git(remote.dir, ['rev-parse', 'refs/heads/main'])).toBe(git(dir, ['rev-parse', 'HEAD']));
    const warnings = pushed.stderr.split('\n').filter((line) => line.includes('proofs not published'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^har: proofs not published \(factory notes not pushed to origin: origin did not answer within 2s\); the push goes on/);
    // The limit (2 s), the kill grace (1 s) and two CLI startups, far below the 30 s the remote hangs.
    expect(pushed.ms).toBeLessThan(20_000);
  }, 90_000);

  it('does nothing with proofs off: no git-factory, no fetch', () => {
    const remote = bareRemote();
    const dir = checkout({ proofs: 'notes', push: 'on', remoteUrl: remote.dir });
    installHooks({ repoPath: dir, harInvocation: HAR_FROM_SOURCE });
    verifiedCommit(dir);
    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HARNESS_PROJECT_NAME=x\nHAR_FACTORY_PROOF=off\nHAR_FACTORY_PROOF_PUSH=on\n');
    fs.rmSync(log, { force: true }); // `git factory setup`, run by the install

    const pushed = push(dir, ['-q', 'origin', 'main']);
    expect(pushed.code).toBe(0);
    expect(refsPushed(remote.refsLog)).toEqual(['refs/heads/main']);
    expect(factoryCalls()).toEqual([]);
    expect(pushed.stderr).toBe('');
  }, 90_000);
});

describe('publishProofsOnPush', () => {
  const updatesFor = (dir: string) => `refs/heads/main ${git(dir, ['rev-parse', 'HEAD'])} refs/heads/main ${'0'.repeat(40)}\n`;

  it('does nothing and touches no network when proofs are off or the notes stay local', async () => {
    // A remote that would hang: any network attempt would show in the elapsed time and the log.
    process.env.GIT_SSH_COMMAND = 'sleep 30 #';
    for (const options of [{}, { proofs: 'off', push: 'on' as const }, { proofs: 'notes', push: 'off' as const }, { proofs: 'notes' }]) {
      fs.rmSync(path.join(tmp, 'work'), { recursive: true, force: true });
      const dir = checkout({ ...options, remoteUrl: 'ssh://example.invalid/acme/app.git' });
      verifiedCommit(dir);
      const fetchImpl = jest.fn();
      const started = Date.now();
      const outcome = await publishProofsOnPush({ cwd: dir, remote: 'origin', stdin: updatesFor(dir), fetchImpl: fetchImpl as never });
      expect(outcome).toMatchObject({ action: 'none' });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    expect(factoryCalls()).toEqual([]);
  });

  it('gives up on an unreachable remote within the time limit, with one warning line', async () => {
    process.env.GIT_SSH_COMMAND = 'sleep 30 #';
    const dir = checkout({ proofs: 'notes', push: 'on', remoteUrl: 'ssh://example.invalid/acme/app.git' });
    verifiedCommit(dir);
    const started = Date.now();
    const outcome = await publishProofsOnPush({ cwd: dir, remote: 'origin', stdin: updatesFor(dir), timeoutMs: 1_000 });
    const elapsed = Date.now() - started;
    expect(outcome.action).toBe('failed');
    expect(outcome.warning).toBe(
      'har: proofs not published (factory notes not pushed to origin: origin did not answer within 1s); the push goes on — retry: har proof publish',
    );
    expect(outcome.warning).not.toContain('\n');
    // The limit, then at most the kill grace.
    expect(elapsed).toBeLessThan(4_000);
  });

  it('only looks at pushed branch commits that the remote does not have and that carry a proof', async () => {
    const remote = bareRemote();
    const dir = checkout({ proofs: 'notes', push: 'on', remoteUrl: remote.dir });
    git(dir, ['push', '-q', 'origin', 'main']);
    git(dir, ['fetch', '-q', 'origin']);
    // A tag push and a branch deletion publish nothing.
    const tagOnly = await publishProofsOnPush({
      cwd: dir,
      remote: 'origin',
      stdin: `refs/tags/v1 ${git(dir, ['rev-parse', 'HEAD'])} refs/tags/v1 ${'0'.repeat(40)}\nrefs/heads/old ${'0'.repeat(40)} refs/heads/old ${'b'.repeat(40)}\n`,
    });
    expect(tagOnly).toMatchObject({ action: 'none', reason: 'no proof among the pushed commits' });
    // An unproven commit publishes nothing either.
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'unproven']);
    expect(await publishProofsOnPush({ cwd: dir, remote: 'origin', stdin: updatesFor(dir) })).toMatchObject({ action: 'none' });
    expect(factoryCalls()).toEqual([]);
    // A proven one does.
    const { commit } = verifiedCommit(dir);
    const outcome = await publishProofsOnPush({ cwd: dir, remote: 'origin', stdin: updatesFor(dir) });
    expect(outcome.warning).toBeUndefined();
    expect(outcome.action).toBe('published');
    expect(outcome.result?.commits.map((c) => c.commit)).toEqual([commit]);
    expect(outcome.result?.notes).toEqual({ status: 'pushed', remote: 'origin' });
  });
});

describe('publishProofsOnPush: pushed commits with no proof (BE-4052)', () => {
  const updatesFor = (dir: string) => `refs/heads/main ${git(dir, ['rev-parse', 'HEAD'])} refs/heads/main ${'0'.repeat(40)}\n`;

  it('names them, whether or not the proofs are pushed, and says nothing with proofs off', async () => {
    for (const options of [{ proofs: 'notes', push: 'on' as const }, { proofs: 'notes' }]) {
      fs.rmSync(path.join(tmp, 'work'), { recursive: true, force: true });
      const remote = bareRemote(`remote-${options.push ?? 'local'}.git`);
      const dir = checkout({ ...options, remoteUrl: remote.dir });
      git(dir, ['push', '-q', 'origin', 'main']);
      git(dir, ['fetch', '-q', 'origin']);
      git(dir, ['commit', '-q', '--allow-empty', '-m', 'add the parser']);
      const unprovenSha = git(dir, ['rev-parse', '--short', 'HEAD']);
      verifiedCommit(dir);

      const outcome = await publishProofsOnPush({ cwd: dir, remote: 'origin', stdin: updatesFor(dir) });

      expect(outcome.unproven).toBe(
        [
          'har: 1 pushed commit has no proof (no passing full verify of its tree):',
          `  ${unprovenSha} add the parser`,
          '  The push goes on. A full verify of the same tree adds the proof: har env verify <id> --full',
        ].join('\n'),
      );
    }

    fs.rmSync(path.join(tmp, 'work'), { recursive: true, force: true });
    const off = checkout({ proofs: 'off' });
    git(off, ['commit', '-q', '--allow-empty', '-m', 'unproven']);
    expect((await publishProofsOnPush({ cwd: off, remote: 'origin', stdin: updatesFor(off) })).unproven).toBeUndefined();
  });
});

describe('Kerno: queued proofs of the pushed commits are sent before the push goes on', () => {
  const HQ = 'http://hq.test/ingest';
  let dir: string;
  let tree: string;
  let commit: string;

  const hqFor = (repoPath: string): HarDestination => ({
    ...buildHqDestination({ baseUrl: HQ }),
    signals: ['traces'],
    repositories: [{ path: repoPath, url: 'https://example.test/acme/app.git', scope: 'usage', content: 'raw' }],
  });

  beforeEach(async () => {
    process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
    process.env.HAR_PORTAL_URL = 'http://hq.test';
    process.env.HAR_PORTAL_TOKEN = 'org-key';
    dir = checkout({ proofs: 'notes', push: 'off', remoteUrl: 'ssh://example.invalid/acme/app.git' });
    ({ commit, tree } = verifiedCommit(dir));
    const destinations = [hqFor(dir)];
    writeDestinations({ version: 2, destinations });
    const envelope = {
      payloadType: 'application/vnd.in-toto+json',
      payload: Buffer.from(JSON.stringify({ subject: [{ name: 'git+local', digest: { gitTree: tree } }] })).toString('base64'),
      signatures: [],
    };
    const queued = await publishIngest({ proofs: [envelope] }, { destinations, repoPath: dir, drain: false });
    expect(queued.queued).toEqual(['hq']);
    // Waiting for its backoff: the background drain would not send it now.
    const queueDir = path.join(tmp, 'queue', 'hq');
    for (const name of fs.readdirSync(queueDir).filter((file) => file.endsWith('.json') && file !== 'state.json')) {
      const entry = JSON.parse(fs.readFileSync(path.join(queueDir, name), 'utf8'));
      fs.writeFileSync(path.join(queueDir, name), JSON.stringify({ ...entry, attempts: 1, nextAttemptAt: Date.now() + 3_600_000 }));
    }
  });

  const receiver = (status: number) => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v2/capabilities')) {
        return new Response(JSON.stringify({ contractVersion: '2', signals: [], recordTypes: ['WorkUnit'], proofs: true, evidence: true }), { status });
      }
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return new Response('{}', { status });
    }) as typeof fetch;
    return { calls, fetchImpl };
  };

  it('sends them now, backoff or not, even with the notes kept local', async () => {
    const hq = receiver(200);
    const updates = `refs/heads/main ${commit} refs/heads/main ${'0'.repeat(40)}\n`;
    const outcome = await publishProofsOnPush({ cwd: dir, remote: 'origin', stdin: updates, fetchImpl: hq.fetchImpl });
    expect(outcome.action).toBe('published');
    expect(outcome.result?.notes.status).toBe('off');
    expect(outcome.result?.kerno).toMatchObject({ status: 'sent', destinations: ['hq'], pending: 0 });
    expect(hq.calls).toEqual(['POST http://hq.test/ingest/v2/proofs']);
    expect(summarizeIngestQueues().find((q) => q.destination === 'hq')?.depth).toBe(0);
    expect(factoryCalls()).toEqual([]);

    // Twice: nothing left to send.
    const again = await publishProofs({ repoPath: dir, revs: [commit], fetchImpl: hq.fetchImpl });
    expect(again).toMatchObject({ ok: true, status: 'published', kerno: { status: 'none' } });
    expect(hq.calls).toHaveLength(1);
  });

  it('warns when Kerno does not take them, and leaves them queued', async () => {
    const hq = receiver(503);
    const result = await publishProofs({ repoPath: dir, fetchImpl: hq.fetchImpl });
    expect(result).toMatchObject({ ok: false, status: 'failed', kerno: { status: 'pending', pending: 1 } });
    expect(result.warnings).toEqual(['proofs not all sent: 1 still queued for hq (HTTP 503)']);
    expect(summarizeIngestQueues().find((q) => q.destination === 'hq')?.depth).toBe(1);
  });

  it('after a passing verify, sends the proof of the verified tree whether or not it is pushed, and never the notes', async () => {
    const hq = receiver(200);
    // Not pushed: the remote is unreachable and no upstream is set.
    expect(await sendVerifiedProof({ repoPath: dir, treeHash: 'f'.repeat(40), fetchImpl: hq.fetchImpl })).toBeUndefined();
    expect(hq.calls).toEqual([]);
    const sent = await sendVerifiedProof({ repoPath: dir, treeHash: tree, fetchImpl: hq.fetchImpl });
    expect(sent).toMatchObject({ status: 'sent', destinations: ['hq'], pending: 0 });
    expect(hq.calls).toEqual(['POST http://hq.test/ingest/v2/proofs']);
    expect(factoryCalls()).toEqual([]);
    // Already sent: nothing to do, no network.
    expect(await sendVerifiedProof({ repoPath: dir, treeHash: tree, fetchImpl: hq.fetchImpl })).toBeUndefined();
    expect(hq.calls).toHaveLength(1);
  });

  it('after a passing verify, leaves the proof queued and says so when Kerno does not take it', async () => {
    const hq = receiver(503);
    const sent = await sendVerifiedProof({ repoPath: dir, treeHash: tree, fetchImpl: hq.fetchImpl });
    expect(sent).toMatchObject({ status: 'pending', pending: 1 });
    expect(summarizeIngestQueues().find((q) => q.destination === 'hq')?.depth).toBe(1);
  });

  it('after a verify with proofs off, sends nothing', async () => {
    const hq = receiver(200);
    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HAR_FACTORY_PROOF=off\n');
    expect(await sendVerifiedProof({ repoPath: dir, treeHash: tree, fetchImpl: hq.fetchImpl })).toBeUndefined();
    expect(hq.calls).toEqual([]);
  });

  it('sends nothing for commits whose proofs are not queued', async () => {
    const hq = receiver(200);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'other']);
    const other = verifiedCommit(dir, 'c.txt');
    const result = await publishProofs({ repoPath: dir, revs: [other.commit], fetchImpl: hq.fetchImpl });
    expect(result).toMatchObject({ ok: true, kerno: { status: 'none' } });
    // The hook stays silent: nothing was sent.
    const onPush = await publishProofsOnPush({
      cwd: dir,
      remote: 'origin',
      stdin: `refs/heads/main ${other.commit} refs/heads/main ${commit}\n`,
      fetchImpl: hq.fetchImpl,
    });
    expect(onPush).toMatchObject({ action: 'none', reason: 'already published' });
    expect(onPush.warning).toBeUndefined();
    expect(hq.calls).toEqual([]);
  });
});

describe('har proof publish', () => {
  it('is a no-op with proofs off, and says when the commit has no proof', async () => {
    const off = checkout({ name: 'off', remoteUrl: 'ssh://example.invalid/x.git' });
    verifiedCommit(off);
    expect(await publishProofs({ repoPath: off })).toMatchObject({ ok: true, status: 'disabled' });

    const dir = checkout({ proofs: 'notes', push: 'on' });
    expect(await publishProofs({ repoPath: dir })).toMatchObject({ ok: true, status: 'nothing' });
    expect(await publishProofs({ repoPath: dir, revs: ['no-such-rev'] })).toMatchObject({
      ok: false,
      warnings: ['unknown revision: no-such-rev'],
    });
    expect(factoryCalls()).toEqual([]);
  });

  it('is idempotent: the second run finds the notes on the remote and sends nothing', async () => {
    const remote = bareRemote();
    const dir = checkout({ proofs: 'notes', push: 'on', remoteUrl: remote.dir });
    const { commit } = verifiedCommit(dir);
    const first = await publishProofs({ repoPath: dir });
    expect(first).toMatchObject({ ok: true, status: 'published', notes: { status: 'pushed', remote: 'origin' } });
    expect(git(remote.dir, ['notes', '--ref', NOTES, 'list', commit])).not.toBe('');
    const second = await publishProofs({ repoPath: dir });
    expect(second).toMatchObject({ ok: true, notes: { status: 'up-to-date' } });
    expect(factoryCalls().filter((argv) => argv[0] === 'sync')).toHaveLength(1);
  });
});

describe('a verify of an already-pushed HEAD publishes right away', () => {
  it('publishes when HEAD (with the verified tree) is on its upstream, and not otherwise', async () => {
    const remote = bareRemote();
    const dir = checkout({ proofs: 'notes', push: 'on', remoteUrl: remote.dir });
    git(dir, ['push', '-q', '-u', 'origin', 'main'], { HAR_PROOF_PUBLISHING: '1' });
    const { commit, tree } = verifiedCommit(dir);

    // Not pushed yet: the pre-push hook will do it.
    expect(await publishProofsIfPushed({ repoPath: dir, treeHash: tree })).toBeUndefined();

    git(dir, ['push', '-q', 'origin', 'main'], { HAR_PROOF_PUBLISHING: '1' });
    // Another tree than HEAD's: nothing.
    expect(await publishProofsIfPushed({ repoPath: dir, treeHash: 'f'.repeat(40) })).toBeUndefined();
    const published = await publishProofsIfPushed({ repoPath: dir, treeHash: tree });
    expect(published).toMatchObject({ ok: true, notes: { status: 'pushed', remote: 'origin' } });
    expect(git(remote.dir, ['notes', '--ref', NOTES, 'list', commit])).not.toBe('');
  });
});
