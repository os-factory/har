import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import {
  getHooksStatus,
  installHooks,
  recordCommitAssociation,
  recordCommitTrailers,
  refreshGateHooks,
  resolveHooksDir,
  uninstallHooks,
} from '../../src/core/hooks';
import {
  addFactoryNoteToVerifiedHead,
  produceValidationProof,
  resolveFactoryProofMode,
  verificationTraceId,
} from '../../src/core/proof';
import { listCommitBindings } from '../../src/core/commit-bindings';
import { findPassingAttestation, readAttestationEntry } from '../../src/core/proof';
import { findValidation, recordValidation } from '../../src/core/validations';
import { addDestination, buildGitNotesDestination, removeDestination } from '../../src/core/telemetry-destinations';
import { bindValidationToAttempt, upsertWorkUnit } from '../../src/core/work-units';
import { VerificationResult } from '../../src/harness/schema';

const FAKE_BIN = path.join(__dirname, '..', 'fixtures', 'factory-commits', 'fake-git-factory');

const STAGES = {
  version: '1',
  verificationStages: ['unit-tests'],
  stages: [{ id: 'unit-tests', kind: 'test', command: 'true' }],
};
const PASSING: VerificationResult = {
  status: 'pass',
  agent_id: 1,
  stages: [{ name: 'unit-tests', pass: true, ms: 5 }],
};

function sh(cwd: string, command: string, env: NodeJS.ProcessEnv = {}): string {
  return execSync(command, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  }).trim();
}

function initRepo(harnessEnv?: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-proof-hooks-'));
  sh(dir, 'git init -q -b main');
  sh(dir, 'git config user.email har@test.local');
  sh(dir, 'git config user.name har');
  sh(dir, 'git remote add origin https://example.invalid/acme/app.git');
  fs.mkdirSync(path.join(dir, '.har'));
  fs.writeFileSync(path.join(dir, '.har', '.gitignore'), 'runs/\nvalidations/\nwork-units/\nwork-attempts/\nvalidation-bindings/\n');
  fs.writeFileSync(path.join(dir, '.har', 'stages.json'), JSON.stringify(STAGES));
  if (harnessEnv !== undefined) fs.writeFileSync(path.join(dir, '.har', 'harness.env'), harnessEnv);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  sh(dir, 'git add -A');
  sh(dir, 'git commit -q -m init');
  return dir;
}

function snapshotHooks(dir: string): Record<string, string> {
  const hooksDir = resolveHooksDir(dir);
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(hooksDir).sort()) {
    if (name.endsWith('.sample')) continue;
    out[name] = fs.readFileSync(path.join(hooksDir, name), 'utf8');
  }
  return out;
}

function localConfig(dir: string): string {
  return sh(dir, 'git config --local --list');
}

function logLines(log: string): Array<{ argv: string[] }> {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

let savedBin: string | undefined;
let savedLog: string | undefined;
let log: string;

beforeEach(() => {
  savedBin = process.env.HAR_FACTORY_PROOF_BIN;
  savedLog = process.env.FAKE_GIT_FACTORY_LOG;
  log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'har-proof-log-')), 'calls.jsonl');
  process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
  process.env.FAKE_GIT_FACTORY_LOG = log;
});

afterEach(() => {
  if (savedBin === undefined) delete process.env.HAR_FACTORY_PROOF_BIN;
  else process.env.HAR_FACTORY_PROOF_BIN = savedBin;
  if (savedLog === undefined) delete process.env.FAKE_GIT_FACTORY_LOG;
  else process.env.FAKE_GIT_FACTORY_LOG = savedLog;
  delete process.env.FAKE_GIT_FACTORY_EXIT;
});

describe('har hooks with HAR_FACTORY_PROOF=off, and with it unset (off too)', () => {
  it('installs exactly the same hook files and never touches git config or git-factory', () => {
    const baseline = initRepo();
    const optedOut = initRepo('HARNESS_PROJECT_NAME=x\nHAR_FACTORY_PROOF=off\n');
    const configBefore = localConfig(optedOut);

    const baseResult = installHooks({ repoPath: baseline, harInvocation: 'har' });
    const result = installHooks({ repoPath: optedOut, harInvocation: 'har' });

    expect(result).toEqual({
      ...baseResult,
      checkout: optedOut,
      hooksDir: resolveHooksDir(optedOut),
      workerDir: resolveHooksDir(optedOut),
    });
    expect(result.commitMsg).toBeUndefined();
    expect(result.factoryProof).toBeUndefined();
    expect(snapshotHooks(optedOut)).toEqual(snapshotHooks(baseline));
    expect(Object.keys(snapshotHooks(optedOut))).toEqual([
      'har-post-commit',
      'har-pre-commit',
      'post-commit',
      'pre-commit',
    ]);
    expect(localConfig(optedOut)).toBe(configBefore);
    expect(getHooksStatus(optedOut)).toMatchObject({ commitMsgInstalled: false, factoryProofMode: 'off' });

    const removed = uninstallHooks(optedOut);
    expect(removed.proofConfigRemoved).toEqual([]);
    expect(snapshotHooks(optedOut)).toEqual({});
    expect(localConfig(optedOut)).toBe(configBefore);
    expect(logLines(log)).toEqual([]);
  });

  it('records commits without calling git-factory', async () => {
    const dir = initRepo();
    recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
    sh(dir, 'git commit -q --allow-empty -m next');
    const result = await recordCommitAssociation(dir);
    expect(result.proof).toBeUndefined();
    expect(logLines(log)).toEqual([]);
  });
});

describe('har hooks install / uninstall with proofs opted in', () => {
  it('notes: runs git factory setup and uninstall removes what it added, without git-factory', () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes\n');
    const configBefore = localConfig(dir);

    const result = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(result.factoryProof?.mode).toBe('notes');
    expect(result.factoryProof?.setup?.status).toBe('attested');
    expect(result.commitMsg).toBeUndefined();
    expect(sh(dir, 'git config notes.rewriteRef')).toBe('refs/notes/factory');
    installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(sh(dir, 'git config --get-all remote.origin.fetch').split('\n')).toEqual([
      '+refs/heads/*:refs/remotes/origin/*',
      '+refs/notes/factory:refs/notes/remotes/origin/factory',
    ]);
    expect(fs.existsSync(path.join(resolveHooksDir(dir), 'commit-msg'))).toBe(false);

    const removed = uninstallHooks(dir);
    expect(removed.proofConfigRemoved).toEqual([
      'remote.origin.fetch +refs/notes/factory:refs/notes/remotes/origin/factory',
      'notes.rewriteRef refs/notes/factory',
      'notes.rewrite.amend false',
    ]);
    expect(localConfig(dir)).toBe(configBefore);
    expect(logLines(log).map((l) => l.argv)).toEqual([['setup'], ['setup']]);
  });

  it('notes+trailers: installs a managed commit-msg block, reports it, and removes it', () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes+trailers\n');
    const hooksDir = resolveHooksDir(dir);
    fs.writeFileSync(path.join(hooksDir, 'commit-msg'), '#!/bin/sh\necho existing-hook\n', { mode: 0o755 });

    const result = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(result.commitMsg).toBe('appended');
    const commitMsg = fs.readFileSync(path.join(hooksDir, 'commit-msg'), 'utf8');
    expect(commitMsg).toContain('echo existing-hook');
    expect(commitMsg).toContain('har-commit-msg" "$1" || true');
    expect(fs.readFileSync(path.join(hooksDir, 'har-commit-msg'), 'utf8')).toContain('hooks commit-msg "$1"');
    expect(getHooksStatus(dir)).toMatchObject({ commitMsgInstalled: true, factoryProofMode: 'notes+trailers' });

    uninstallHooks(dir);
    expect(fs.readFileSync(path.join(hooksDir, 'commit-msg'), 'utf8')).not.toContain('har commit gate');
    expect(fs.existsSync(path.join(hooksDir, 'har-commit-msg'))).toBe(false);
    expect(getHooksStatus(dir).commitMsgInstalled).toBe(false);
  });

  it('under a husky core.hooksPath, still runs git factory setup and lists commit-msg among the hooks to wire', () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes+trailers\n');
    sh(dir, 'git config core.hooksPath .husky/_');
    fs.mkdirSync(path.join(dir, '.husky'));

    const result = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(result.wiring).toBe('manual');
    expect(result.factoryProof?.setup?.status).toBe('attested');
    expect(sh(dir, 'git config notes.rewriteRef')).toBe('refs/notes/factory');
    expect(sh(dir, 'git config --get-all remote.origin.fetch')).toContain('+refs/notes/factory:refs/notes/remotes/origin/factory');
    expect(result.manualHooks?.map((h) => h.hook)).toEqual(['pre-commit', 'post-commit', 'commit-msg', 'pre-push']);
    expect(result.manualHooks?.[2].block).toContain('hooks/har-commit-msg" "$1" || true');
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'har-commit-msg'))).toBe(true);
    expect(getHooksStatus(dir)).toMatchObject({ wiring: 'none', commitMsgInstalled: false });

    const managed = installHooks({ repoPath: dir, managed: true, harInvocation: 'har' });
    expect(managed).toMatchObject({
      wiring: 'managed',
      preCommit: 'created',
      postCommit: 'created',
      commitMsg: 'created',
    });
    expect(getHooksStatus(dir)).toMatchObject({ wiring: 'managed', commitMsgInstalled: true });
    expect(getHooksStatus(dir).hookFiles['commit-msg']).toBe(path.join(dir, '.husky', 'commit-msg'));

    // Back to notes: the commit-msg block and worker go, the other hooks stay.
    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HAR_FACTORY_PROOF=notes\n');
    installHooks({ repoPath: dir, managed: true, harInvocation: 'har' });
    expect(fs.existsSync(path.join(dir, '.husky', 'commit-msg'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'har-commit-msg'))).toBe(false);
    expect(getHooksStatus(dir)).toMatchObject({ preCommitInstalled: true, commitMsgInstalled: false });
  });

  it('fails open when git-factory is missing', () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes\n');
    process.env.HAR_FACTORY_PROOF_BIN = '/nonexistent/git-factory';
    const result = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(result.factoryProof?.setup?.status).toBe('skipped');
    expect(getHooksStatus(dir).preCommitInstalled).toBe(true);
  });
});

function attestedValidation(dir: string) {
  const record = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
  const produced = produceValidationProof({ harnessRoot: dir, checkoutDir: dir, validation: record, verification: PASSING });
  expect(produced.outcome?.status).toBe('attested');
  return produced.validation;
}

describe('post-commit factory note', () => {
  it('adds the attestation to the note on HEAD when the tree was verified', async () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    const validation = attestedValidation(dir);
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m change');

    const result = await recordCommitAssociation(dir);
    expect(result.attached).toBe(true);
    expect(result.proof?.status).toBe('attested');
    const note = JSON.parse(sh(dir, 'git notes --ref refs/notes/factory show HEAD'));
    expect(note.attestations.map((a: { digest: string }) => a.digest)).toEqual([validation.attestationDigest]);
  });

  it('does nothing for a tree without an attested passing validation', async () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m change');
    const result = await recordCommitAssociation(dir);
    expect(result.proof).toBeUndefined();
    expect(logLines(log)).toEqual([]);
  });

  it('fails open when git factory note add exits 2', async () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    attestedValidation(dir);
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m change');
    process.env.FAKE_GIT_FACTORY_EXIT = '2';

    const result = await recordCommitAssociation(dir);
    expect(result.attached).toBe(true);
    expect(result.proof?.status).toBe('failed');
    expect(result.proof?.message).toContain('exited 2');
  });
});

describe('commit-msg factory trailers', () => {
  function messageFile(): string {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'har-msg-')), 'COMMIT_EDITMSG');
    fs.writeFileSync(file, 'feat: change\n');
    return file;
  }

  it('adds Work-Unit, Factory-Run and Factory-Attestation for the staged tree', () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes+trailers\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    const validation = attestedValidation(dir);
    upsertWorkUnit(dir, { workUnitId: 'FE-1', source: 'linear', title: 'Secret title' });
    bindValidationToAttempt(dir, {
      workUnitId: 'FE-1',
      attemptId: '00000000-0000-4000-8000-000000000001',
      validation,
    });
    sh(dir, 'git add -A');
    const file = messageFile();

    const outcome = recordCommitTrailers(dir, file);
    expect(outcome?.status).toBe('attested');
    const call = logLines(log).find((l) => l.argv[0] === 'trailers');
    expect(call?.argv).toEqual([
      'trailers',
      file,
      '--work-unit',
      'linear:FE-1',
      '--run',
      `${validation.validationId};trace=${verificationTraceId(validation.validationId)}`,
      '--attestation',
      validation.attestationDigest,
    ]);
    const message = fs.readFileSync(file, 'utf8');
    expect(message).toContain(
      `Factory-Run: ${validation.validationId}; trace=${verificationTraceId(validation.validationId)}`,
    );
    expect(message).not.toContain('Secret title');
  });

  it('is a no-op in notes mode and for unverified trees', () => {
    const notesOnly = initRepo('HAR_FACTORY_PROOF=notes\n');
    fs.writeFileSync(path.join(notesOnly, 'a.txt'), 'changed\n');
    attestedValidation(notesOnly);
    sh(notesOnly, 'git add -A');
    expect(recordCommitTrailers(notesOnly, messageFile())).toBeUndefined();

    const unverified = initRepo('HAR_FACTORY_PROOF=notes+trailers\n');
    fs.writeFileSync(path.join(unverified, 'a.txt'), 'changed\n');
    sh(unverified, 'git add -A');
    expect(recordCommitTrailers(unverified, messageFile())).toBeUndefined();
    expect(logLines(log).filter((l) => l.argv[0] === 'trailers')).toEqual([]);
  });

  it('never throws when git factory trailers fails', () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes+trailers\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    attestedValidation(dir);
    sh(dir, 'git add -A');
    process.env.FAKE_GIT_FACTORY_EXIT = '2';
    const file = messageFile();
    expect(recordCommitTrailers(dir, file)?.status).toBe('failed');
    expect(fs.readFileSync(file, 'utf8')).toBe('feat: change\n');
  });
});

describe('one factory run per verify', () => {
  const FAILING: VerificationResult = {
    status: 'fail',
    agent_id: 1,
    stages: [{ name: 'unit-tests', pass: false, ms: 1 }],
  };
  function verify(dir: string, verification: VerificationResult) {
    const record = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: verification.status, full: true });
    return produceValidationProof({ harnessRoot: dir, checkoutDir: dir, validation: record, verification }).validation;
  }
  function messageFile(): string {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'har-msg-')), 'COMMIT_EDITMSG');
    fs.writeFileSync(file, 'feat: change\n');
    return file;
  }
  function predicateRunId(dir: string, tree: string): string {
    const entry = readAttestationEntry(path.join(dir, '.har', 'validations', `${tree}.attestation.json`))!;
    const payload = (entry.envelope as { payload: string }).payload;
    return JSON.parse(Buffer.from(payload, 'base64').toString('utf8')).predicate.run.id;
  }

  it('fail then pass of one tree: two runs, and the commit binds the passing one', async () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes+trailers\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    const failed = verify(dir, FAILING);
    const passed = verify(dir, PASSING);

    expect(passed.treeHash).toBe(failed.treeHash);
    expect(passed.validationId).not.toBe(failed.validationId);
    expect(findValidation(dir, passed.treeHash)).toMatchObject({ validationId: passed.validationId, status: 'pass' });
    expect(predicateRunId(dir, passed.treeHash)).toBe(passed.validationId);

    sh(dir, 'git add -A');
    const file = messageFile();
    expect(recordCommitTrailers(dir, file)?.status).toBe('attested');
    const message = fs.readFileSync(file, 'utf8');
    expect(message).toContain(`Factory-Run: ${passed.validationId}; trace=${verificationTraceId(passed.validationId)}`);
    expect(message).toContain(`Factory-Attestation: ${passed.attestationDigest}`);
    expect(message).not.toContain(failed.validationId);

    sh(dir, 'git commit -q -m change');
    const result = await recordCommitAssociation(dir);
    expect(result.attached).toBe(true);
    const head = sh(dir, 'git rev-parse HEAD');
    expect(listCommitBindings(dir)).toEqual([
      expect.objectContaining({ commitSha: head, validationId: passed.validationId }),
    ]);
    const note = JSON.parse(sh(dir, 'git notes --ref refs/notes/factory show HEAD'));
    expect(note.attestations.map((a: { digest: string }) => a.digest)).toEqual([passed.attestationDigest]);
  });

  it('a tree re-verified after its commit still resolves its proof and work unit', async () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes+trailers\n');
    // Ignore the commit bindings up front, so recording one does not change the tree.
    fs.appendFileSync(path.join(dir, '.har', '.gitignore'), 'commit-bindings/\n');
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m ignore-bindings');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    const first = verify(dir, PASSING);
    upsertWorkUnit(dir, { workUnitId: 'FE-1', source: 'linear', title: 'Secret title' });
    bindValidationToAttempt(dir, {
      workUnitId: 'FE-1',
      attemptId: '00000000-0000-4000-8000-000000000001',
      validation: first,
    });
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m change');
    await recordCommitAssociation(dir);
    const head = sh(dir, 'git rev-parse HEAD');

    // Verified again with no work unit bound (e.g. from another checkout): a new run.
    const second = verify(dir, PASSING);
    expect(second.validationId).not.toBe(first.validationId);
    expect(second.commitSha).toBe(head);
    expect(findPassingAttestation(dir, second.treeHash)?.validation.validationId).toBe(second.validationId);
    // HEAD's note already holds a passing proof of this tree: it is left alone.
    const note = JSON.parse(sh(dir, 'git notes --ref refs/notes/factory show HEAD'));
    expect(note.attestations.map((a: { digest: string }) => a.digest)).toEqual([first.attestationDigest]);

    // An amend of the same tree names the latest run and still finds the work unit by tree.
    const file = messageFile();
    expect(recordCommitTrailers(dir, file)?.status).toBe('attested');
    const message = fs.readFileSync(file, 'utf8');
    expect(message).toContain('Work-Unit: linear:FE-1');
    expect(message).toContain(`Factory-Run: ${second.validationId}; trace=${verificationTraceId(second.validationId)}`);
  });
});

describe('end-to-end git commit with factory proofs (built CLI)', () => {
  const cli = path.resolve(__dirname, '..', '..', 'dist', 'index.js');
  const maybeIt = fs.existsSync(cli) ? it : it.skip;

  maybeIt('writes trailers in commit-msg and the note in post-commit; a failing git-factory never blocks', () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes+trailers\n');
    installHooks({ repoPath: dir, harInvocation: `"${process.execPath}" "${cli}"` });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    const validation = attestedValidation(dir);
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m "feat: change"');

    expect(sh(dir, 'git log -1 --format=%B')).toContain(`Factory-Run: ${validation.validationId}`);
    expect(sh(dir, 'git log -1 --format=%B')).toContain(`Factory-Attestation: ${validation.attestationDigest}`);
    const note = JSON.parse(sh(dir, 'git notes --ref refs/notes/factory show HEAD'));
    expect(note.attestations[0].digest).toBe(validation.attestationDigest);

    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed again\n');
    attestedValidation(dir);
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m "fix: again"', { FAKE_GIT_FACTORY_EXIT: '2' });
    expect(sh(dir, 'git log -1 --format=%s')).toBe('fix: again');
  });
});

describe('proofs unset (off): nothing written, whatever git-factory or destinations exist (#643)', () => {
  it('hooks install and uninstall never change git config or call git-factory', () => {
    const dir = initRepo('HARNESS_PROJECT_NAME=x\n');
    const configBefore = localConfig(dir);

    const result = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(result.factoryProof).toBeUndefined();
    expect(result.commitMsg).toBeUndefined();
    expect(result.proofCleanup).toEqual([]);
    expect(localConfig(dir)).toBe(configBefore);
    expect(getHooksStatus(dir)).toMatchObject({
      commitMsgInstalled: false,
      factoryProofMode: 'off',
      factoryProofModeSource: 'default',
      unusedProofPieces: [],
    });

    expect(uninstallHooks(dir).proofConfigRemoved).toEqual([]);
    expect(localConfig(dir)).toBe(configBefore);
    expect(logLines(log)).toEqual([]);
  });

  it('writes no attestation and no note on commit, even with a git-notes destination', async () => {
    addDestination(buildGitNotesDestination());
    try {
      const dir = initRepo();
      fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
      const record = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
      const produced = produceValidationProof({ harnessRoot: dir, checkoutDir: dir, validation: record, verification: PASSING });
      expect(produced.outcome).toBeUndefined();
      sh(dir, 'git add -A');
      sh(dir, 'git commit -q -m change');
      const result = await recordCommitAssociation(dir);
      expect(result.attached).toBe(true);
      expect(result.proof).toBeUndefined();
      expect(() => sh(dir, 'git notes --ref refs/notes/factory show HEAD')).toThrow();
      expect(logLines(log)).toEqual([]);
    } finally {
      removeDestination('git-notes');
    }
  });

  it('hints on commit when git-factory disappears under an opt-in', async () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    attestedValidation(dir);
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m change');
    process.env.HAR_FACTORY_PROOF_BIN = '/nonexistent/git-factory';

    const result = await recordCommitAssociation(dir);
    expect(result.attached).toBe(true);
    expect(result.proof?.status).toBe('skipped');
    expect(result.proof?.message).toContain('or newer not found');
  });
});

describe('turning proofs off removes what HAR added for them, and keeps the notes (#643)', () => {
  it('enable, then disable: git config and hooks return to how they were; notes stay', async () => {
    const dir = initRepo('HARNESS_PROJECT_NAME=x\n');
    installHooks({ repoPath: dir, harInvocation: 'har' });
    const configBefore = localConfig(dir);
    const hooksBefore = snapshotHooks(dir);

    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HARNESS_PROJECT_NAME=x\nHAR_FACTORY_PROOF=notes+trailers\n');
    const enabled = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(enabled.commitMsg).toBe('created');
    expect(localConfig(dir)).not.toBe(configBefore);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'proven\n');
    attestedValidation(dir);
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m proven');
    expect((await recordCommitAssociation(dir)).proof?.status).toBe('attested');
    const notesRef = sh(dir, 'git rev-parse refs/notes/factory');

    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HARNESS_PROJECT_NAME=x\n');
    expect(getHooksStatus(dir).unusedProofPieces).toEqual([
      'commit-msg worker .git/hooks/har-commit-msg',
      'HAR block in .git/hooks/commit-msg',
      'pre-push worker .git/hooks/har-pre-push',
      'HAR block in .git/hooks/pre-push',
      'git config remote.origin.fetch +refs/notes/factory:refs/notes/remotes/origin/factory',
      'git config notes.rewriteRef refs/notes/factory',
      'git config notes.rewrite.amend false',
    ]);
    const disabled = installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(disabled.proofCleanup).toEqual([
      'commit-msg worker .git/hooks/har-commit-msg',
      'HAR block in .git/hooks/commit-msg',
      'pre-push worker .git/hooks/har-pre-push',
      'HAR block in .git/hooks/pre-push',
      'git config remote.origin.fetch +refs/notes/factory:refs/notes/remotes/origin/factory',
      'git config notes.rewriteRef refs/notes/factory',
      'git config notes.rewrite.amend false',
    ]);
    expect(localConfig(dir)).toBe(configBefore);
    expect(snapshotHooks(dir)).toEqual(hooksBefore);
    expect(sh(dir, 'git rev-parse refs/notes/factory')).toBe(notesRef);
    expect(getHooksStatus(dir).unusedProofPieces).toEqual([]);
    // Idempotent: a second install has nothing left to remove.
    expect(installHooks({ repoPath: dir, harInvocation: 'har' }).proofCleanup).toEqual([]);
  });

  it("takes HAR's block out of husky's commit-msg and leaves the rest of the file", () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes+trailers\n');
    fs.mkdirSync(path.join(dir, '.husky', '_'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.husky', 'commit-msg'), 'npx commitlint --edit "$1"\n');
    sh(dir, 'git config core.hooksPath .husky/_');
    installHooks({ repoPath: dir, harInvocation: 'har', managed: true });
    expect(fs.readFileSync(path.join(dir, '.husky', 'commit-msg'), 'utf8')).toContain('har commit gate');

    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HAR_FACTORY_PROOF=off\n');
    const result = installHooks({ repoPath: dir, harInvocation: 'har', managed: true });
    expect(result.proofCleanup).toEqual(
      expect.arrayContaining(['commit-msg worker .git/hooks/har-commit-msg', 'HAR block in .husky/commit-msg']),
    );
    expect(fs.readFileSync(path.join(dir, '.husky', 'commit-msg'), 'utf8')).toBe('npx commitlint --edit "$1"\n');
  });
});

describe('re-verify after a rebase or amend: note on HEAD right away', () => {
  function noteDigests(dir: string, rev = 'HEAD'): string[] {
    const raw = execSync(`git notes --ref refs/notes/factory show ${rev}`, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    return JSON.parse(raw).attestations.map((a: { digest: string }) => a.digest);
  }
  function verify(dir: string, verification: VerificationResult = PASSING) {
    const record = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: verification.status, full: true });
    return produceValidationProof({ harnessRoot: dir, checkoutDir: dir, validation: record, verification });
  }
  /** A committed change with no note, as after a rebase rewrote it (no hooks ran). */
  function unprovenHead(harnessEnv?: string): string {
    const dir = initRepo(harnessEnv);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'rebased\n');
    sh(dir, 'git add -A');
    sh(dir, 'git commit -q -m rebased');
    return dir;
  }

  it('adds the attestation to HEAD when HEAD has the verified tree, and says so in one line', () => {
    const dir = unprovenHead('HAR_FACTORY_PROOF=notes\n');
    const head = sh(dir, 'git rev-parse HEAD');
    const produced = verify(dir);

    expect(produced.outcome?.status).toBe('attested');
    expect(produced.note?.status).toBe('attested');
    expect(produced.note?.message).toBe(
      `har: factory note ${produced.validation.attestationDigest!.slice(0, 19)}… added to HEAD ${head.slice(0, 12)}`,
    );
    expect(noteDigests(dir)).toEqual([produced.validation.attestationDigest]);
    const noteCall = logLines(log).find((l) => l.argv[0] === 'note');
    expect(noteCall?.argv.slice(0, 3)).toEqual(['note', 'add', head]);
  });

  it('adds nothing with proofs unset, with or without a git-notes destination', () => {
    expect(verify(unprovenHead()).note).toBeUndefined();
    addDestination(buildGitNotesDestination());
    try {
      expect(verify(unprovenHead()).note).toBeUndefined();
    } finally {
      removeDestination('git-notes');
    }
  });

  it('leaves the note alone when it already holds a passing attestation for the tree, whatever its digest', () => {
    const dir = unprovenHead('HAR_FACTORY_PROOF=notes\n');
    const first = verify(dir);
    expect(first.note?.status).toBe('attested');

    // A later verify of the same tree (e.g. complete --verify) has another run time, so another digest.
    const record = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
    const second = produceValidationProof({
      harnessRoot: dir,
      checkoutDir: dir,
      validation: record,
      verification: PASSING,
      run: { startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:01:00Z' },
    });
    expect(second.outcome?.status).toBe('attested');
    expect(second.outcome?.digest).not.toBe(first.outcome?.digest);
    expect(second.note).toBeUndefined();
    expect(noteDigests(dir)).toEqual([first.outcome?.digest]);
    expect(logLines(log).filter((l) => l.argv[0] === 'note')).toHaveLength(1);
  });

  it('still adds a passing attestation when the note only holds a failing one for the tree', () => {
    const dir = unprovenHead('HAR_FACTORY_PROOF=notes\n');
    const failed = verify(dir, { status: 'fail', agent_id: 1, stages: [{ name: 'unit-tests', pass: false, ms: 1 }] });
    sh(dir, `"${FAKE_BIN}" note add HEAD --attestation "${failed.outcome!.attestationFile!}" --json`);
    expect(noteDigests(dir)).toEqual([failed.outcome?.digest]);

    const passed = verify(dir);
    expect(passed.note?.status).toBe('attested');
    expect(noteDigests(dir)).toEqual([failed.outcome?.digest, passed.outcome?.digest]);
  });

  it('leaves HEAD alone when the working tree differs from HEAD', () => {
    const dir = unprovenHead('HAR_FACTORY_PROOF=notes\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'uncommitted\n');
    const produced = verify(dir);
    expect(produced.outcome?.status).toBe('attested');
    expect(produced.note).toBeUndefined();
    expect(logLines(log).map((l) => l.argv[0])).toEqual(['attest']);
  });

  it('never notes a failing verify, and does nothing at all when the mode is off', () => {
    const failing = unprovenHead('HAR_FACTORY_PROOF=notes\n');
    const failed = verify(failing, { status: 'fail', agent_id: 1, stages: [{ name: 'unit-tests', pass: false, ms: 1 }] });
    expect(failed.outcome?.status).toBe('attested');
    expect(failed.note).toBeUndefined();

    const off = unprovenHead('HAR_FACTORY_PROOF=off\n');
    const result = verify(off);
    expect(result.outcome).toBeUndefined();
    expect(result.note).toBeUndefined();
    expect(logLines(log).map((l) => l.argv[0])).toEqual(['attest']);
  });

  it('fails open when git factory note add fails: the attestation is still recorded', () => {
    const dir = unprovenHead('HAR_FACTORY_PROOF=notes\n');
    const record = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
    const produced = produceValidationProof({ harnessRoot: dir, checkoutDir: dir, validation: record, verification: PASSING });
    sh(dir, 'git notes --ref refs/notes/factory remove HEAD');
    process.env.FAKE_GIT_FACTORY_EXIT = '2';
    const note = addFactoryNoteToVerifiedHead({
      checkoutDir: dir,
      treeHash: record.treeHash,
      attestationFile: produced.outcome!.attestationFile!,
      digest: produced.outcome!.digest!,
    });
    expect(note?.status).toBe('failed');
    expect(note?.message).toContain('exited 2');
  });
});

describe('proof mode comes from the main checkout, also inside a slot worktree', () => {
  /** Main checkout + linked worktree whose committed harness.env lacks the mode. */
  function mainAndWorktree(mainEnv: string, worktreeEnv?: string): { main: string; wt: string } {
    const main = initRepo('HARNESS_PROJECT_NAME=x\n');
    const wt = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-proof-wt-')), 'slot');
    sh(main, `git worktree add -q -b slot "${wt}"`);
    // Set in the main checkout only (uncommitted), as the guide says.
    fs.writeFileSync(path.join(main, '.har', 'harness.env'), mainEnv);
    if (worktreeEnv !== undefined) fs.writeFileSync(path.join(wt, '.har', 'harness.env'), worktreeEnv);
    return { main, wt };
  }

  it('resolves the same mode from the worktree as from the main checkout', () => {
    const { main, wt } = mainAndWorktree('HAR_FACTORY_PROOF=notes+trailers\n', 'HAR_FACTORY_PROOF=off\n');
    expect(resolveFactoryProofMode(main)).toEqual({ mode: 'notes+trailers', explicit: true });
    expect(resolveFactoryProofMode(wt)).toEqual({ mode: 'notes+trailers', explicit: true });
    expect(getHooksStatus(wt)).toMatchObject({ factoryProofMode: 'notes+trailers', factoryProofModeSource: 'harness.env' });
  });

  it('adds trailers to a worktree commit when only the main checkout sets notes+trailers', () => {
    const { wt } = mainAndWorktree('HAR_FACTORY_PROOF=notes+trailers\n');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'changed in slot\n');
    const validation = attestedValidation(wt);
    sh(wt, 'git add -A');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'har-msg-')), 'COMMIT_EDITMSG');
    fs.writeFileSync(file, 'feat: change\n');

    expect(recordCommitTrailers(wt, file)?.status).toBe('attested');
    expect(fs.readFileSync(file, 'utf8')).toContain(`Factory-Run: ${validation.validationId}`);
  });

  it('writes no proof from a worktree when the main checkout turned proofs off', () => {
    const { wt } = mainAndWorktree('HAR_FACTORY_PROOF=off\n', 'HAR_FACTORY_PROOF=notes\n');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'changed in slot\n');
    const record = recordValidation({ checkoutDir: wt, harnessRoot: wt, status: 'pass', full: true });
    expect(produceValidationProof({ harnessRoot: wt, checkoutDir: wt, validation: record, verification: PASSING }).outcome).toBeUndefined();
    expect(logLines(log)).toEqual([]);
  });
});

describe('an amend does not copy the old proof note (BE-4050)', () => {
  // Commits here skip hooks: only git's own note copying is under test.
  const commit = (dir: string, args: string) => sh(dir, `git -c core.hooksPath=/dev/null commit -q ${args}`);
  const note = (dir: string) => {
    try {
      return sh(dir, 'git notes --ref=refs/notes/factory show HEAD');
    } catch {
      return undefined;
    }
  };

  it('install sets notes.rewrite.amend false: an amend starts without a note, a rebase still carries it', () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes\n');
    installHooks({ repoPath: dir, harInvocation: 'har' });
    expect(sh(dir, 'git config notes.rewrite.amend')).toBe('false');

    fs.writeFileSync(path.join(dir, 'a.txt'), 'proven\n');
    commit(dir, '-am proven');
    sh(dir, `git notes --ref=refs/notes/factory add -m '{"attestations":[]}' HEAD`);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    commit(dir, '-a --amend --no-edit');
    // The post-commit hook writes the amended commit's own proof; nothing is copied on top of it.
    expect(note(dir)).toBeUndefined();

    sh(dir, `git notes --ref=refs/notes/factory add -m '{"attestations":[]}' HEAD`);
    sh(dir, 'git branch base HEAD~1 && git checkout -q base');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    sh(dir, 'git add b.txt');
    commit(dir, '-m base');
    sh(dir, 'git checkout -q main && git -c core.hooksPath=/dev/null rebase -q base');
    expect(note(dir)).toBe('{"attestations":[]}');
  });

  it('refresh adds it to a clone set up before, and leaves a repo with its own notes setup alone', () => {
    const dir = initRepo('HAR_FACTORY_PROOF=notes\n');
    installHooks({ repoPath: dir, harInvocation: 'har' });
    sh(dir, 'git config --unset notes.rewrite.amend');
    refreshGateHooks(dir);
    expect(sh(dir, 'git config notes.rewrite.amend')).toBe('false');

    sh(dir, 'git config notes.rewrite.amend true');
    refreshGateHooks(dir);
    expect(sh(dir, 'git config notes.rewrite.amend')).toBe('true');

    const other = initRepo('HAR_FACTORY_PROOF=notes\n');
    installHooks({ repoPath: other, harInvocation: 'har' });
    sh(other, 'git config --unset notes.rewrite.amend');
    sh(other, 'git config --add notes.rewriteRef refs/notes/commits');
    refreshGateHooks(other);
    expect(() => sh(other, 'git config notes.rewrite.amend')).toThrow();
  });
});
