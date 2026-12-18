import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { FACTORY_RUN_PREDICATE_TYPE } from '../../src/core/proof';
import { resolveKernoProofReceiver } from '../../src/core/proof-store-kerno';
import { readNoteAttestations, runProofVerify } from '../../src/core/proof-verify';
import { buildHqDestination, writeDestinations } from '../../src/core/telemetry-destinations';

/** #721: `har proof verify` reads Kerno as a second proof store, through a real HTTP server. */

const FAKE = path.join(__dirname, '..', 'fixtures', 'factory-commits', 'fake-git-factory');
const POLICY = 'har-verify-full';
const COVERS = { policy: POLICY, stage: 'unit-tests' };
const KEY = 'sk-bf-test';

type Entry = { statementDigest: string; predicateType: string; tree: string; envelope: { payloadType: string; payload: string; signatures: [] } };

let tmp: string;
let repo: string;
let BIN: string;
let commit: string;
let tree: string;
let server: http.Server;
let baseUrl: string;
let requests: Array<{ url?: string; auth?: string; body: unknown }>;
let reply: () => { status: number; body: unknown };

function git(args: string[], cwd = repo): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, HAR_SKIP_GATE: '1' } }).trim();
}

function proof(of: string, stage = 'passed'): Entry {
  const bytes = Buffer.from(
    JSON.stringify({
      _type: 'https://in-toto.io/Statement/v1',
      subject: [{ name: 'git+local', digest: { gitTree: of } }],
      predicateType: FACTORY_RUN_PREDICATE_TYPE,
      predicate: { run: { id: 'run-1' }, policy: { id: POLICY }, stages: [{ id: 'unit-tests', status: stage }], verdict: 'pass' },
    }),
  );
  return {
    statementDigest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`,
    predicateType: FACTORY_RUN_PREDICATE_TYPE,
    tree: of,
    envelope: { payloadType: 'application/vnd.in-toto+json', payload: bytes.toString('base64'), signatures: [] },
  };
}

beforeEach(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-proof-kerno-')));
  repo = path.join(tmp, 'repo');
  BIN = path.join(tmp, 'git-factory');
  fs.writeFileSync(BIN, `#!/bin/sh\nFAKE_GIT_FACTORY_VERSION=0.4.1 FAKE_GIT_FACTORY_VERIFY_NOTES=1 exec "${FAKE}" "$@"\n`, { mode: 0o755 });
  fs.mkdirSync(repo);
  // No identity in the repository's config: what the scratch notes need must come from HAR.
  git(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(['add', '-A']);
  git(['-c', 'user.name=har', '-c', 'user.email=har@test.local', 'commit', '-q', '-m', 'a']);
  commit = git(['rev-parse', 'HEAD']);
  tree = git(['rev-parse', 'HEAD^{tree}']);
  requests = [];
  reply = () => ({ status: 200, body: { proofs: [] } });
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      const { status, body } = reply();
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/har/ingest`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

function verify(options: Partial<Parameters<typeof runProofVerify>[0]> = {}) {
  return runProofVerify({
    repoPath: repo,
    bin: BIN,
    env: { HAR_PORTAL_TOKEN: KEY, HAR_KERNO_INGEST_URL: baseUrl },
    covers: COVERS,
    ...options,
  });
}

describe('har proof verify with Kerno', () => {
  it('covers with a proof only Kerno holds, and writes nothing to the notes', async () => {
    reply = () => ({ status: 200, body: { proofs: [proof(tree)] } });
    const result = await verify();
    expect(result).toMatchObject({ code: 0, covers: true, coverage: { attestation: { source: 'kerno' } } });
    expect(result.kerno).toEqual({ source: 'kerno', status: 'fetched', proofs: 1, refused: [] });
    expect(requests).toEqual([
      { url: '/api/har/ingest/v2/proofs/lookup', auth: `Bearer ${KEY}`, body: { shas: [commit], trees: [tree] } },
    ]);
    expect(readNoteAttestations(repo, commit)).toEqual([]);
    expect(git(['for-each-ref', 'refs/notes'])).toBe('');
  });

  it('finds git-factory and the key in the environment, as in CI', async () => {
    reply = () => ({ status: 200, body: { proofs: [proof(tree)] } });
    const vars: Record<string, string> = { HAR_FACTORY_PROOF_BIN: BIN, HAR_PORTAL_TOKEN: KEY, HAR_KERNO_INGEST_URL: baseUrl };
    const before = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
    Object.assign(process.env, vars);
    try {
      expect(await runProofVerify({ repoPath: repo, covers: COVERS })).toMatchObject({ code: 0, covers: true });
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('verifies without --covers too', async () => {
    reply = () => ({ status: 200, body: { proofs: [proof(tree)] } });
    expect(await verify({ covers: undefined })).toMatchObject({ code: 0, result: { commits: [{ commit, level: 'L1' }] } });
  });

  it('asks Kerno nothing when the notes already cover, or with store notes', async () => {
    const entry = proof(tree);
    const note = { type: 'n', attestations: [{ predicateType: entry.predicateType, digest: entry.statementDigest, envelope: entry.envelope }] };
    expect(await verify({ store: 'notes' })).toMatchObject({ code: 1, covers: false });
    git(['-c', 'user.name=h', '-c', 'user.email=h@t', 'notes', '--ref', 'refs/notes/factory', 'add', '-m', JSON.stringify(note), commit]);
    expect(await verify()).toMatchObject({ code: 0, covers: true, coverage: { attestation: { source: 'notes' } } });
    expect(requests).toEqual([]);
    // store kerno leaves the note out.
    expect(await verify({ store: 'kerno' })).toMatchObject({ code: 1, covers: false });
  });

  it("never covers with another tree's proof or a stage that failed", async () => {
    reply = () => ({ status: 200, body: { proofs: [proof('b'.repeat(40)), proof(tree, 'failed')] } });
    expect(await verify()).toMatchObject({ code: 1, covers: false });
  });

  it('finds a proof that reaches Kerno during --wait, with no git remote', async () => {
    reply = () => ({ status: 200, body: { proofs: requests.length < 3 ? [] : [proof(tree)] } });
    const result = await verify({ waitMs: 20_000, pollIntervalMs: 50 });
    expect(result).toMatchObject({ code: 0, covers: true, wait: { outcome: 'arrived', fetches: 3 } });
  });

  it.each([
    [401, 'unavailable', 'rejected the key'],
    [404, 'unavailable', 'does not serve proofs'],
    [503, 'failed', 'HTTP 503'],
  ])('answers from the notes alone on HTTP %i', async (status, expected, detail) => {
    reply = () => ({ status, body: {} });
    const result = await verify();
    expect(result).toMatchObject({ code: 1, covers: false, kerno: { status: expected, proofs: 0 } });
    expect(result.kerno!.detail).toContain(detail);
  });

  it('answers from the notes alone when Kerno is unreachable or answers garbage', async () => {
    reply = () => ({ status: 200, body: { hello: 1 } });
    expect((await verify()).kerno).toMatchObject({ status: 'failed' });
    expect((await verify({ env: { HAR_PORTAL_TOKEN: KEY, HAR_KERNO_INGEST_URL: 'http://127.0.0.1:1' } })).kerno).toMatchObject({
      status: 'failed',
      detail: 'Kerno could not be reached',
    });
  });

  it('is not fooled by the GIT_DIR a hook sets', async () => {
    reply = () => ({ status: 200, body: { proofs: [proof(tree)] } });
    const before = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(repo, '.git');
    try {
      expect(await verify()).toMatchObject({ code: 0, covers: true });
    } finally {
      if (before === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = before;
    }
    expect(git(['for-each-ref', 'refs/notes'])).toBe('');
  });

  it('refuses store kerno with no connection, and for a range', async () => {
    const env = { HAR_PORTAL_TOKEN: '', HAR_DESTINATIONS_DIR: path.join(tmp, 'none') };
    expect((await verify({ store: 'kerno', env })).code).toBe(2);
    expect((await verify({ store: 'kerno', rev: 'a..b', covers: undefined })).code).toBe(2);
  });
});

describe('resolveKernoProofReceiver', () => {
  it('uses the hosted Kerno for a key alone, HAR_PORTAL_URL otherwise', () => {
    expect(resolveKernoProofReceiver(repo, { HAR_PORTAL_TOKEN: KEY })?.baseUrl).toBe('https://api.kerno.io/api/har/ingest');
    expect(resolveKernoProofReceiver(repo, { HAR_PORTAL_TOKEN: KEY, HAR_PORTAL_URL: 'https://portal.dev.kerno.io' })?.baseUrl).toBe(
      'https://api.dev.kerno.io/api/har/ingest',
    );
  });

  it('never asks about a repository the login does not list', () => {
    const env = { HAR_DESTINATIONS_DIR: path.join(tmp, 'destinations') };
    writeDestinations({ version: 2, destinations: [buildHqDestination({ baseUrl })] } as never, env);
    expect(resolveKernoProofReceiver(repo, env)).toBeUndefined();
  });
});
