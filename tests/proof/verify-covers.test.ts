import { execFileSync, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FACTORY_RUN_PREDICATE_TYPE } from '../../src/core/proof';
import {
  evaluateCovers,
  parseCoversSpec,
  parseWaitDuration,
  readNoteAttestations,
  runProofVerify,
  type SourcedAttestation,
} from '../../src/core/proof-verify';
import { handleMcpToolCall } from '../../src/mcp/server';

/**
 * #721: `har proof verify --covers <policy>[:<stage>] --wait <duration>`.
 * The fake git-factory verifies a commit from its note (FAKE_GIT_FACTORY_VERIFY_NOTES)
 * and syncs notes like factory-proof 0.4.0.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const FAKE = path.join(__dirname, '..', 'fixtures', 'factory-commits', 'fake-git-factory');
const HAR_FROM_SOURCE = [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'src', 'index.ts')];
const NOTES = 'refs/notes/factory';
const POLICY = 'har-verify-full';

let tmp: string;
let log: string;
let BIN: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-proof-covers-')));
  log = path.join(tmp, 'git-factory.jsonl');
  BIN = path.join(tmp, 'git-factory');
  fs.writeFileSync(
    BIN,
    `#!/bin/sh\nFAKE_GIT_FACTORY_VERSION=0.4.0 FAKE_GIT_FACTORY_VERIFY_NOTES=1 FAKE_GIT_FACTORY_LOG="${log}" exec "${FAKE}" "$@"\n`,
    { mode: 0o755 },
  );
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, HAR_SKIP_GATE: '1' } }).trim();
}

function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'har@test.local']);
  git(dir, ['config', 'user.name', 'har']);
  return dir;
}

function commitFile(dir: string, file: string): { commit: string; tree: string } {
  fs.writeFileSync(path.join(dir, file), `${file}\n`);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--no-verify', '-m', `add ${file}`]);
  return { commit: git(dir, ['rev-parse', 'HEAD']), tree: git(dir, ['rev-parse', 'HEAD^{tree}']) };
}

interface StatementOptions {
  tree: string;
  commit?: string;
  policy?: string;
  verdict?: 'pass' | 'fail';
  stages?: Array<{ id: string; status: string }>;
  predicateType?: string;
}

function attestation(options: StatementOptions): { predicateType: string; digest: string; envelope: { payloadType: string; payload: string; signatures: [] } } {
  const predicateType = options.predicateType ?? FACTORY_RUN_PREDICATE_TYPE;
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: 'git+local', digest: { gitTree: options.tree, ...(options.commit ? { gitCommit: options.commit } : {}) } }],
    predicateType,
    predicate: {
      run: { id: 'run-1' },
      policy: { id: options.policy ?? POLICY, required: ['unit-tests'] },
      stages: options.stages ?? [{ id: 'unit-tests', status: 'passed' }],
      verdict: options.verdict ?? 'pass',
      producer: { name: 'har', version: '0.0.0' },
      environment: { trust: 'self-reported' },
    },
  };
  const bytes = Buffer.from(JSON.stringify(statement), 'utf8');
  return {
    predicateType,
    digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`,
    envelope: { payloadType: 'application/vnd.in-toto+json', payload: bytes.toString('base64'), signatures: [] },
  };
}

function addNote(dir: string, commit: string, entries: ReturnType<typeof attestation>[]): void {
  const note = { type: 'https://os-factory.dev/factory-commits/note/v0.1', attestations: entries };
  git(dir, ['notes', '--ref', NOTES, 'add', '-f', '-m', JSON.stringify(note), commit]);
}

function sourced(entries: ReturnType<typeof attestation>[]): SourcedAttestation[] {
  return entries.map((entry) => ({ source: 'notes', digest: entry.digest, payload: entry.envelope.payload }));
}

function calls(): string[][] {
  return fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).argv)
    : [];
}

describe('parsing', () => {
  it('reads <policy>[:<stage>], the stage after the last colon unless it is a URL path', () => {
    expect(parseCoversSpec('har-verify-full')).toEqual({ policy: 'har-verify-full' });
    expect(parseCoversSpec('har-verify-full:unit-tests')).toEqual({ policy: 'har-verify-full', stage: 'unit-tests' });
    expect(parseCoversSpec('urn:policy:full:lint')).toEqual({ policy: 'urn:policy:full', stage: 'lint' });
    expect(parseCoversSpec('https://example.test/policy')).toEqual({ policy: 'https://example.test/policy' });
    for (const bad of ['', ':unit-tests', 'full:', 'har verify', '-x']) {
      expect(parseCoversSpec(bad)).toHaveProperty('error');
    }
  });

  it('reads durations in seconds by default, with ms, s or m, up to 10 minutes', () => {
    expect(parseWaitDuration('60')).toBe(60_000);
    expect(parseWaitDuration(45)).toBe(45_000);
    expect(parseWaitDuration('60s')).toBe(60_000);
    expect(parseWaitDuration('1.5m')).toBe(90_000);
    expect(parseWaitDuration('500ms')).toBe(500);
    expect(parseWaitDuration('0')).toBe(0);
    expect(parseWaitDuration('11m')).toHaveProperty('error');
    expect(parseWaitDuration('soon')).toHaveProperty('error');
    expect(parseWaitDuration('-5s')).toHaveProperty('error');
  });
});

describe('evaluateCovers', () => {
  const tree = 'a'.repeat(40);
  const commit = 'c'.repeat(40);
  const target = { commit, tree };

  it("holds for the commit's own passing attestation of its tree, policy and passed stage", () => {
    const result = evaluateCovers(sourced([attestation({ tree })]), target, { policy: POLICY, stage: 'unit-tests' });
    expect(result.covers).toBe(true);
    expect(result.attestation).toMatchObject({ source: 'notes' });
    expect(evaluateCovers(sourced([attestation({ tree, commit })]), target, { policy: POLICY }).covers).toBe(true);
  });

  it('does not hold under another policy', () => {
    const result = evaluateCovers(sourced([attestation({ tree, policy: 'har-verify-quick' })]), target, { policy: POLICY });
    expect(result).toMatchObject({ covers: false, attestation: null });
    expect(result.reason).toContain('found: har-verify-quick');
  });

  it('does not hold when the stage failed, was skipped or is missing', () => {
    for (const stages of [[{ id: 'unit-tests', status: 'failed' }], [{ id: 'unit-tests', status: 'skipped' }], [{ id: 'lint', status: 'passed' }]]) {
      const result = evaluateCovers(sourced([attestation({ tree, stages })]), target, { policy: POLICY, stage: 'unit-tests' });
      expect(result.covers).toBe(false);
      expect(result.reason).toContain('stage unit-tests did not pass');
    }
  });

  it('does not hold for a failing verdict, no proof, or a statement that is not factory-run', () => {
    expect(evaluateCovers(sourced([attestation({ tree, verdict: 'fail' })]), target, { policy: POLICY }).reason).toContain('no passing attestation');
    expect(evaluateCovers([], target, { policy: POLICY }).reason).toBe('no proof on this commit');
    const garbage: SourcedAttestation = { source: 'notes', payload: 'not base64 json' };
    expect(evaluateCovers([garbage], target, { policy: POLICY }).covers).toBe(false);
  });

  it('never holds for a carried proof, an earlier head copied by a rebase, or a statement naming another commit', () => {
    const carried = attestation({ tree, predicateType: 'https://os-factory.dev/factory-commits/carried-run/v0.1' });
    expect(evaluateCovers(sourced([carried]), target, { policy: POLICY }).covers).toBe(false);
    const copied = evaluateCovers(sourced([attestation({ tree: 'b'.repeat(40) })]), target, { policy: POLICY });
    expect(copied.covers).toBe(false);
    expect(copied.reason).toContain("own tree");
    const otherCommit = attestation({ tree, commit: 'd'.repeat(40) });
    expect(evaluateCovers(sourced([otherCommit]), target, { policy: POLICY }).covers).toBe(false);
  });
});

describe('runProofVerify --covers', () => {
  it('exits 0 with covers: true when the verified proof covers, and 1 with covers: false when it does not', async () => {
    const dir = initRepo(path.join(tmp, 'repo'));
    const { commit, tree } = commitFile(dir, 'a.txt');
    addNote(dir, commit, [attestation({ tree, stages: [{ id: 'unit-tests', status: 'passed' }, { id: 'lint', status: 'failed' }] })]);

    const yes = await runProofVerify({ repoPath: dir, bin: BIN, covers: { policy: POLICY, stage: 'unit-tests' } });
    expect(yes.code).toBe(0);
    expect(yes.covers).toBe(true);
    expect(yes.result).toMatchObject({
      commits: [{ commit, level: 'L1' }],
      covers: true,
      coverage: { policy: POLICY, stage: 'unit-tests', commit, tree, attestation: { source: 'notes' } },
    });

    const no = await runProofVerify({ repoPath: dir, bin: BIN, covers: { policy: POLICY, stage: 'lint' } });
    expect(no.code).toBe(1);
    expect(no.result).toMatchObject({ commits: [{ level: 'L1' }], covers: false, coverage: { attestation: null } });
  });

  it('is false when the proof does not verify, even with a matching attestation', async () => {
    const dir = initRepo(path.join(tmp, 'repo'));
    const { commit, tree } = commitFile(dir, 'a.txt');
    addNote(dir, commit, [attestation({ tree })]);
    const result = await runProofVerify({
      repoPath: dir,
      bin: BIN,
      env: { FAKE_GIT_FACTORY_VERIFY_EXIT: '1' },
      covers: { policy: POLICY },
    });
    expect(result.code).toBe(1);
    expect(result.covers).toBe(false);
    expect(result.coverage?.reason).toContain('did not verify');
  });

  it("is false for a rebased commit whose note was copied from the earlier head", async () => {
    const dir = initRepo(path.join(tmp, 'repo'));
    const first = commitFile(dir, 'a.txt');
    const second = commitFile(dir, 'b.txt');
    // The copy names the earlier head's tree: never this commit's proof.
    addNote(dir, second.commit, [attestation({ tree: first.tree })]);
    const result = await runProofVerify({ repoPath: dir, bin: BIN, covers: { policy: POLICY } });
    expect(result.code).toBe(1);
    expect(result.covers).toBe(false);
  });

  it('refuses a range and an unknown revision with exit 2', async () => {
    const dir = initRepo(path.join(tmp, 'repo'));
    commitFile(dir, 'a.txt');
    expect((await runProofVerify({ repoPath: dir, bin: BIN, rev: 'main~1..main', covers: { policy: POLICY } })).code).toBe(2);
    const unknown = await runProofVerify({ repoPath: dir, bin: BIN, rev: 'nope', covers: { policy: POLICY } });
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('unknown revision');
  });

  it('without --covers or --wait, is the plain pass-through', async () => {
    const dir = initRepo(path.join(tmp, 'repo'));
    commitFile(dir, 'a.txt');
    const result = await runProofVerify({ repoPath: dir, bin: BIN });
    expect(result.code).toBe(1);
    expect(result.result).toEqual({ commits: [{ commit: git(dir, ['rev-parse', 'HEAD']), level: 'none', problems: [] }] });
    expect(result).not.toHaveProperty('wait');
  });
});

/** A bare remote, a clone CI checks out (no notes), and the developer's clone that publishes them. */
function setupRemote(): { remote: string; ci: string; dev: string; commit: string; tree: string } {
  const remote = path.join(tmp, 'remote.git');
  git(tmp, ['init', '-q', '--bare', '-b', 'main', remote]);
  const dev = initRepo(path.join(tmp, 'dev'));
  git(dev, ['remote', 'add', 'origin', remote]);
  const { commit, tree } = commitFile(dev, 'a.txt');
  git(dev, ['push', '-q', 'origin', 'main']);
  const ci = path.join(tmp, 'ci');
  git(tmp, ['clone', '-q', remote, ci]);
  // A CI runner has no global git identity: set the clone's own (notes add commits to the notes ref).
  git(ci, ['config', 'user.email', 'har@test.local']);
  git(ci, ['config', 'user.name', 'har']);
  return { remote, ci, dev, commit, tree };
}

describe('runProofVerify --wait', () => {
  it('returns as soon as the note arrives on the remote mid-wait, and keeps local notes', async () => {
    const { ci, dev, commit, tree } = setupRemote();
    // A local note on another commit must survive the merge.
    git(ci, ['commit', '-q', '--allow-empty', '--no-verify', '-m', 'local only']);
    const local = git(ci, ['rev-parse', 'HEAD']);
    addNote(ci, local, [attestation({ tree: git(ci, ['rev-parse', 'HEAD^{tree}']) })]);

    const waits: string[] = [];
    const pending = runProofVerify({
      repoPath: ci,
      rev: commit,
      bin: BIN,
      covers: { policy: POLICY, stage: 'unit-tests' },
      waitMs: 30_000,
      pollIntervalMs: 150,
      onWait: (message) => waits.push(message),
    });
    await new Promise((resolve) => setTimeout(resolve, 800));
    addNote(dev, commit, [attestation({ tree })]);
    git(dev, ['push', '-q', 'origin', NOTES]);

    const result = await pending;
    expect(result.code).toBe(0);
    expect(result.covers).toBe(true);
    expect(result.wait).toMatchObject({ outcome: 'arrived', timeoutMs: 30_000 });
    expect(result.wait!.for).toContain(`covering ${POLICY}:unit-tests`);
    expect(result.wait!.fetches).toBeGreaterThanOrEqual(1);
    expect(result.wait!.elapsedMs).toBeLessThan(20_000);
    expect(result.wait!.sources).toEqual([{ source: 'notes', from: 'origin', status: 'fetched' }]);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toContain('Waiting up to 30s');
    // Fetched without a push, merged into refs/notes/factory, local note kept.
    expect(calls().filter((argv) => argv[0] === 'sync').every((argv) => argv.join(' ') === 'sync origin --no-push --json')).toBe(true);
    expect(readNoteAttestations(ci, commit)).toHaveLength(1);
    expect(readNoteAttestations(ci, local)).toHaveLength(1);
  }, 40_000);

  it('fetches nothing when the proof is already there', async () => {
    const { ci, commit, tree } = setupRemote();
    addNote(ci, commit, [attestation({ tree })]);
    const result = await runProofVerify({ repoPath: ci, rev: commit, bin: BIN, waitMs: 5_000 });
    expect(result.code).toBe(0);
    expect(result.wait).toMatchObject({ outcome: 'present', fetches: 0, sources: [] });
    expect(result.wait!.for).toBe(`a proof of ${commit} at L1 or above`);
    expect(calls().some((argv) => argv[0] === 'sync')).toBe(false);
  });

  it('exits as without --wait once the time runs out', async () => {
    const { ci, commit } = setupRemote();
    const started = Date.now();
    const result = await runProofVerify({ repoPath: ci, rev: commit, bin: BIN, waitMs: 1_200, pollIntervalMs: 200 });
    expect(result.code).toBe(1);
    expect(result.wait).toMatchObject({ outcome: 'timed-out' });
    expect(result.wait!.fetches).toBeGreaterThanOrEqual(1);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(result.result).toMatchObject({ commits: [{ level: 'none' }], wait: { outcome: 'timed-out' } });
  });

  it('stops early when no remote can be asked', async () => {
    const dir = initRepo(path.join(tmp, 'repo'));
    commitFile(dir, 'a.txt');
    const result = await runProofVerify({ repoPath: dir, bin: BIN, waitMs: 30_000, pollIntervalMs: 100 });
    expect(result.code).toBe(1);
    expect(result.wait).toMatchObject({ outcome: 'stopped', fetches: 1 });
    expect(result.wait!.sources[0]).toMatchObject({ source: 'notes', status: 'unavailable' });
    expect(result.wait!.sources[0].detail).toContain('no remote named origin');
    expect(result.wait!.elapsedMs).toBeLessThan(10_000);
  });
});

describe('surfaces', () => {
  it('har_proof_verify takes covers and waitSeconds', async () => {
    const { ci, commit, tree } = setupRemote();
    addNote(ci, commit, [attestation({ tree })]);
    const previous = process.env.HAR_FACTORY_PROOF_BIN;
    process.env.HAR_FACTORY_PROOF_BIN = BIN;
    try {
      const response = await handleMcpToolCall('har_proof_verify', { repo: ci, covers: `${POLICY}:unit-tests`, waitSeconds: 2 });
      const body = JSON.parse(response.content[0].text);
      expect(body).toMatchObject({ code: 0, result: { covers: true, wait: { outcome: 'present' } } });
      const bad = await handleMcpToolCall('har_proof_verify', { repo: ci, covers: 'full:' });
      expect(JSON.parse(bad.content[0].text).code).toBe(2);
    } finally {
      if (previous === undefined) delete process.env.HAR_FACTORY_PROOF_BIN;
      else process.env.HAR_FACTORY_PROOF_BIN = previous;
    }
  });

  it('har proof verify --covers --wait --json prints the verifier JSON with covers and wait', async () => {
    const { ci, commit, tree } = setupRemote();
    addNote(ci, commit, [attestation({ tree, stages: [{ id: 'unit-tests', status: 'failed' }] })]);
    const run = (args: string[]) =>
      new Promise<{ code: number | null; stdout: string }>((resolve) => {
        const child = spawn(process.execPath, [...HAR_FROM_SOURCE, 'proof', 'verify', ...args], {
          cwd: ci,
          env: { ...process.env, HAR_FACTORY_PROOF_BIN: BIN, HAR_NO_UPDATE_CHECK: '1' },
        });
        let stdout = '';
        child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
        child.on('close', (code) => resolve({ code, stdout }));
      });
    const covered = await run(['--covers', `${POLICY}`, '--wait', '1s', '--json']);
    expect(covered.code).toBe(0);
    expect(JSON.parse(covered.stdout)).toMatchObject({ commits: [{ commit, level: 'L1' }], covers: true, wait: { outcome: 'present' } });
    const stage = await run(['--covers', `${POLICY}:unit-tests`, '--json']);
    expect(stage.code).toBe(1);
    expect(JSON.parse(stage.stdout)).toMatchObject({ covers: false, coverage: { stage: 'unit-tests' } });
    const bad = await run(['--wait', 'soon']);
    expect(bad.code).toBe(2);
  }, 60_000);
});
