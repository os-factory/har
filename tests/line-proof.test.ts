import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';

// Which stages pass is under test, not how they run: stub the stage runner.
jest.mock('../src/core/stage-run', () => ({ runStage: jest.fn() }));

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyLine } from '../src/harness/lines';
import { createLine } from '../src/harness/line-create';
import { runLineGate, runLineGates } from '../src/core/lines';
import { findLineTreeResults } from '../src/core/line-results';
import { recordCommitAssociation } from '../src/core/hooks';
import {
  lineAttestationFilePath,
  linePolicyId,
  parseLinePolicyId,
  readAttestationEntry,
  produceValidationProof,
  runFactoryProofQuery,
} from '../src/core/proof';
import { recordValidation } from '../src/core/validations';
import { getVerifyStageIds } from '../src/harness/verify-line';
import { runStage } from '../src/core/stage-run';

const FAKE_BIN = path.join(__dirname, 'fixtures', 'factory-commits', 'fake-git-factory');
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

describe('line policy ids', () => {
  it('round-trip, and anything else is no line', () => {
    expect(linePolicyId('verify', 'full')).toBe('line:verify/full');
    expect(parseLinePolicyId('line:security.scan/pre:merge')).toEqual({ lineId: 'security.scan', stationId: 'pre:merge' });
    expect(parseLinePolicyId('har-verify-full')).toBeUndefined();
    expect(parseLinePolicyId('line:a/b/c')).toBeUndefined();
  });
});

describe('a line run produces a proof (HAR_FACTORY_PROOF=notes)', () => {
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

    const commit = await commitChange(repoPath);
    expect(commit.proof?.status).toBe('attested');
    expect(noteStatements(repoPath)).toEqual([
      { policy: 'line:alpha-line/S2', verdict: 'pass', required: ['alpha-line-gate'] },
    ]);
  });

  it('two lines: one statement each, and har proof show names both lines', async () => {
    repoPath = makeRepo('notes');
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');

    const result = await runLineGates({ repoPath, lineIds: ['alpha-line', 'beta-line'] });
    expect(result.lines.map((line) => line.proof?.status)).toEqual(['attested', 'attested']);

    const commit = await commitChange(repoPath);
    expect(commit.proof?.message).toContain('2 proofs added to HEAD (line:alpha-line/S2, line:beta-line/S1)');
    expect(noteStatements(repoPath).map((s) => s.policy)).toEqual(['line:alpha-line/S2', 'line:beta-line/S1']);

    const shown = runFactoryProofQuery({ repoPath, command: 'show' });
    expect(shown.proofs?.map((p) => [p.lineId, p.stationId, p.verdict])).toEqual([
      ['alpha-line', 'S2', 'pass'],
      ['beta-line', 'S1', 'pass'],
    ]);
  });

  it('a failed line is attested, but not noted', async () => {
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
    await commitChange(repoPath);
    expect(noteStatements(repoPath).map((s) => s.policy)).toEqual(['line:beta-line/S1']);
    const attests = fakeCalls(log).filter((argv) => argv[0] === 'attest');
    expect(attests).toHaveLength(1);
  });

  it('a line run on a tree HEAD already has adds its proof to HEAD right away', async () => {
    repoPath = makeRepo('notes');

    const result = await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });

    expect(result.proofNote?.status).toBe('attested');
    expect(noteStatements(repoPath).map((s) => s.policy)).toEqual(['line:beta-line/S1']);
    // Another line's proof for the same tree is added too: each line has its own statement.
    await runLineGate({ repoPath, lineId: 'alpha-line', station: 'S1' });
    expect(noteStatements(repoPath).map((s) => s.policy)).toEqual(['line:beta-line/S1', 'line:alpha-line/S1']);
  });
});

describe('a full verify and a line on the same tree', () => {
  it('the commit note holds the verify proof (har-verify-full) and the line proof', async () => {
    repoPath = makeRepo('notes');
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'change\n');
    const validation = recordValidation({ checkoutDir: repoPath, harnessRoot: repoPath, status: 'pass', full: true });
    const verified = produceValidationProof({
      harnessRoot: repoPath,
      checkoutDir: repoPath,
      validation,
      verification: {
        status: 'pass',
        agent_id: 1,
        stages: getVerifyStageIds(repoPath).map((name) => ({ name, pass: true, ms: 1 })),
      },
    });
    expect(verified.outcome?.status).toBe('attested');
    await runLineGate({ repoPath, lineId: 'beta-line', station: 'S1' });

    await commitChange(repoPath);

    expect(noteStatements(repoPath).map((s) => [s.policy, s.verdict])).toEqual([
      ['har-verify-full', 'pass'],
      ['line:beta-line/S1', 'pass'],
    ]);
  });
});

describe('with proofs off', () => {
  it('a line run attests nothing and calls no git-factory', async () => {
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
