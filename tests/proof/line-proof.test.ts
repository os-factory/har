import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';

// Which stages pass is under test, not how they run: stub the stage runner.
jest.mock('../../src/core/stage-run', () => ({ runStage: jest.fn() }));

import { scaffoldHarnessBoilerplate } from '../../src/harness/generator';
import { applyLine } from '../../src/harness/lines';
import { createLine } from '../../src/harness/line-create';
import { runLineGate, runLineGates } from '../../src/core/lines';
import { findLineTreeResults } from '../../src/core/line-results';
import { recordCommitAssociation } from '../../src/core/hooks';
import {
  lineAttestationFilePath,
  linePolicyId,
  parseLinePolicyId,
  readAttestationEntry,
  produceValidationProof,
  runFactoryProofQuery,
} from '../../src/core/proof';
import { recordValidation } from '../../src/core/validations';
import { getVerifyStageIds } from '../../src/harness/verify-line';
import { runStage } from '../../src/core/stage-run';

// Reuse of an earlier pass is under test, which happens outside CI only
// (ci.lines: rerun makes CI run every line): run as on a developer's machine.
const savedCi = process.env.CI;
beforeAll(() => {
  delete process.env.CI;
});
afterAll(() => {
  if (savedCi === undefined) delete process.env.CI;
  else process.env.CI = savedCi;
});

const FAKE_BIN = path.join(__dirname, '..', 'fixtures', 'factory-commits', 'fake-git-factory');
const runStageMock = runStage as jest.Mock;

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

/** A committed repo with team lines alpha-line (S1, S2) and beta-line (S1), proofs in `mode`. */
function makeRepo(mode?: string): string {
  const repoPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'line-proof-')));
  sh(repoPath, 'git init -q -b main');
  sh(repoPath, 'git config user.email har@test.local');
  sh(repoPath, 'git config user.name har');
  fs.writeFileSync(path.join(repoPath, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
  createLine(repoPath, { id: 'alpha-line', title: 'Alpha', stations: ['S1', 'S2'] });
  applyLine(repoPath, 'alpha-line');
  createLine(repoPath, { id: 'beta-line', title: 'Beta', stations: ['S1'] });
  applyLine(repoPath, 'beta-line');
  const registryPath = path.join(repoPath, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  for (const stage of registry.stages) {
    if (['alpha-line-gate', 'beta-line-gate'].includes(stage.id)) stage.requiresAgentId = false;
  }
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
  if (mode) fs.appendFileSync(path.join(repoPath, '.har', 'harness.env'), `\nHAR_FACTORY_PROOF=${mode}\n`);
  sh(repoPath, 'git add -A');
  sh(repoPath, 'git commit -q -m init');
  return repoPath;
}

const passed = () => ({ status: 'pass', durationMs: 3, data: { runId: crypto.randomUUID() } });
const failed = () => ({ status: 'fail', durationMs: 3, logs: [], data: { runId: crypto.randomUUID() } });

/** Commit a change, then run the post-commit hook's work. */
async function commitChange(repoPath: string) {
  sh(repoPath, 'git add -A');
  sh(repoPath, 'git commit -q -m change');
  return recordCommitAssociation(repoPath);
}

/** Policy id and verdict of every statement in HEAD's factory note. */
function noteStatements(repoPath: string): Array<{ policy: string; verdict: string; required: string[] }> {
  let raw: string;
  try {
    raw = sh(repoPath, 'git notes --ref refs/notes/factory show HEAD');
  } catch {
    return [];
  }
  return JSON.parse(raw).attestations.map((entry: { envelope: { payload: string } }) => {
    const { predicate } = JSON.parse(Buffer.from(entry.envelope.payload, 'base64').toString('utf8'));
    return { policy: predicate.policy.id, verdict: predicate.verdict, required: predicate.policy.required };
  });
}

/** A passing full verify of the working tree, with its proof (`har-verify-full`). */
function verifyFull(repoPath: string) {
  const validation = recordValidation({ checkoutDir: repoPath, harnessRoot: repoPath, status: 'pass', full: true });
  return produceValidationProof({
    harnessRoot: repoPath,
    checkoutDir: repoPath,
    validation,
    verification: {
      status: 'pass',
      agent_id: 1,
      stages: getVerifyStageIds(repoPath).map((name) => ({ name, pass: true, ms: 1 })),
    },
  });
}

function fakeCalls(log: string): string[][] {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).argv);
}

let repoPath: string;
let log: string;
const saved = { bin: process.env.HAR_FACTORY_PROOF_BIN, log: process.env.FAKE_GIT_FACTORY_LOG };

beforeEach(() => {
  runStageMock.mockReset();
  runStageMock.mockImplementation(async () => passed());
  log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'line-proof-log-')), 'calls.jsonl');
  process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
  process.env.FAKE_GIT_FACTORY_LOG = log;
});

afterEach(() => {
  if (repoPath) fs.rmSync(repoPath, { recursive: true, force: true });
  for (const [key, value] of [
    ['HAR_FACTORY_PROOF_BIN', saved.bin],
    ['FAKE_GIT_FACTORY_LOG', saved.log],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('pipeline policy ids', () => {
  it('round-trip, and anything else is no pipeline', () => {
    expect(linePolicyId('verify', 'full')).toBe('line:verify/full');
    expect(parseLinePolicyId('line:security.scan/pre:merge')).toEqual({ lineId: 'security.scan', stationId: 'pre:merge' });
    expect(parseLinePolicyId('har-verify-full')).toBeUndefined();
    expect(parseLinePolicyId('line:a/b/c')).toBeUndefined();
  });
});

describe('a pipeline run produces a proof (HAR_FACTORY_PROOF=notes)', () => {
  it('one line: attests the station, stores the digest, and the next commit notes it', async () => {
    repoPath = makeRepo('notes');
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');

    const result = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S2' });

    expect(result.pass).toBe(true);
    expect(result.proof?.status).toBe('attested');
    const file = lineAttestationFilePath(repoPath, result.treeHash!, 'alpha-line', 'S2');
    expect(readAttestationEntry(file)?.digest).toBe(result.proof?.digest);
    const stationResult = findLineTreeResults(repoPath, result.treeHash!)?.lines['alpha-line'].stations.S2;
    expect(stationResult?.attestationDigest).toBe(result.proof?.digest);

    verifyFull(repoPath);
    const commit = await commitChange(repoPath);
    expect(commit.proof?.status).toBe('attested');
    expect(noteStatements(repoPath).filter((s) => s.policy !== 'har-verify-full')).toEqual([
      { policy: 'line:alpha-line/S2', verdict: 'pass', required: ['alpha-line-gate'] },
    ]);
  });

  it('a pipeline proof is never noted alone: without a full verify the commit gets no note', async () => {
    repoPath = makeRepo('notes');
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');
    const result = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S2' });
    expect(result.proof?.status).toBe('attested');

    const commit = await commitChange(repoPath);

    // Every statement in a note counts toward its level: a line proof alone would read as L1.
    expect(commit.proof).toBeUndefined();
    expect(noteStatements(repoPath)).toEqual([]);
  });

  it('two lines: one statement each, and har proof show names both pipelines', async () => {
    repoPath = makeRepo('notes');
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');

    const result = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });
    expect(result.lines.map((line) => line.proof?.status)).toEqual(['attested', 'attested']);

    verifyFull(repoPath);
    const commit = await commitChange(repoPath);
    expect(commit.proof?.message).toContain(
      '3 proofs added to HEAD (har-verify-full, line:alpha-line/S2, line:beta-line/S1)',
    );
    expect(noteStatements(repoPath).map((s) => s.policy)).toEqual([
      'har-verify-full',
      'line:alpha-line/S2',
      'line:beta-line/S1',
    ]);

    const shown = runFactoryProofQuery({ repoPath, command: 'show' });
    expect(shown.proofs?.filter((p) => p.lineId).map((p) => [p.lineId, p.stationId, p.verdict])).toEqual([
      ['alpha-line', 'S2', 'pass'],
      ['beta-line', 'S1', 'pass'],
    ]);
  });

  it('a failed pipeline is attested, but not noted', async () => {
    repoPath = makeRepo('notes');
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');
    runStageMock.mockImplementation(async () => failed());

    const result = await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });

    expect(result.pass).toBe(false);
    expect(result.proof?.status).toBe('attested');
    expect(result.proof?.message).toContain('verdict fail');
    expect(fs.existsSync(lineAttestationFilePath(repoPath, result.treeHash!, 'beta-line', 'S1'))).toBe(true);

    const commit = await commitChange(repoPath);
    expect(commit.proof).toBeUndefined();
    expect(noteStatements(repoPath)).toEqual([]);
  });

  it('a reused pass makes no new proof, and the commit still carries the first one', async () => {
    repoPath = makeRepo('notes');
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');
    const first = await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });

    const second = await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });

    expect(second.reusedFrom).toBe(first.gateRunId);
    expect(second.proof).toBeUndefined();
    const lineAttests = fakeCalls(log).filter((argv) => argv[0] === 'attest');
    expect(lineAttests).toHaveLength(1);
    verifyFull(repoPath);
    await commitChange(repoPath);
    expect(noteStatements(repoPath).map((s) => s.policy)).toEqual(['har-verify-full', 'line:beta-line/S1']);
  });

  it('on a tree HEAD already has, a pipeline proof joins the note of the full verify', async () => {
    repoPath = makeRepo('notes');

    // HEAD's note has no full verify proof yet: the line proof waits.
    const before = await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });
    expect(before.proofNote).toBeUndefined();
    expect(noteStatements(repoPath)).toEqual([]);

    // The full verify's proof goes to HEAD, and takes the waiting line proof with it.
    expect(verifyFull(repoPath).note?.status).toBe('attested');
    expect(noteStatements(repoPath).map((s) => s.policy)).toEqual(['har-verify-full', 'line:beta-line/S1']);

    // Now another line's proof for the same tree is added right away.
    const after = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S1' });
    expect(after.proofNote?.status).toBe('attested');
    expect(noteStatements(repoPath).map((s) => s.policy)).toEqual([
      'har-verify-full',
      'line:beta-line/S1',
      'line:alpha-line/S1',
    ]);
  });
});

describe('a full verify and a line on the same tree', () => {
  it('the commit note holds the verify proof (har-verify-full) and the pipeline proof', async () => {
    repoPath = makeRepo('notes');
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');
    expect(verifyFull(repoPath).outcome?.status).toBe('attested');
    await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });

    await commitChange(repoPath);

    expect(noteStatements(repoPath).map((s) => [s.policy, s.verdict])).toEqual([
      ['har-verify-full', 'pass'],
      ['line:beta-line/S1', 'pass'],
    ]);
  });
});

describe('when the verify proof cannot be noted', () => {
  it('adds no pipeline proof: the note never holds pipeline proofs alone', async () => {
    repoPath = makeRepo('notes');
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');
    expect(verifyFull(repoPath).outcome?.status).toBe('attested');
    await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });
    // A git-factory whose `note add` fails for the verify's proof (the one file without `@`).
    const bin = path.join(path.dirname(log), 'fail-verify-note');
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
const argv = process.argv.slice(2);
const file = argv[argv.indexOf('--attestation') + 1] || '';
if (argv[0] === 'note' && !require('path').basename(file).includes('@')) { process.stderr.write('refused\\n'); process.exit(1); }
const r = require('child_process').spawnSync(${JSON.stringify(FAKE_BIN)}, argv, { stdio: 'inherit' });
process.exit(r.status ?? 1);
`,
      { mode: 0o755 },
    );
    process.env.HAR_FACTORY_PROOF_BIN = bin;

    const outcome = await commitChange(repoPath);

    expect(noteStatements(repoPath)).toEqual([]);
    expect(fakeCalls(log).filter((argv) => argv[0] === 'note')).toEqual([]);
    expect(JSON.stringify(outcome)).toContain('har-verify-full: git factory note add exited 1');
  });
});

describe('with proofs off', () => {
  it('a pipeline run attests nothing and calls no git-factory', async () => {
    repoPath = makeRepo();
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');

    const result = await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S2' });

    expect(result.pass).toBe(true);
    expect(result.proof).toBeUndefined();
    expect(fs.existsSync(lineAttestationFilePath(repoPath, result.treeHash!, 'alpha-line', 'S2'))).toBe(false);
    await commitChange(repoPath);
    expect(fakeCalls(log)).toEqual([]);
  });
});
