import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync, spawnSync } from 'child_process';
import { installHooks, uninstallHooks } from '../../src/core/hooks';
import { produceValidationProof, runFactoryProofCarry, runFactoryProofQuery, verificationTraceId } from '../../src/core/proof';
import { recordValidation } from '../../src/core/validations';
import { handleMcpToolCall } from '../../src/mcp/server';

const FAKE_BIN = path.join(__dirname, '..', 'fixtures', 'factory-commits', 'fake-git-factory');

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-proof-cli-'));
  execSync('git init -q -b main', { cwd: dir });
  return dir;
}

function callArgv(log: string): string[][] {
  return fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line).argv);
}

describe('runFactoryProofQuery', () => {
  it('passes show/verify through with --json and returns the exit code', () => {
    const dir = initRepo();
    const log = path.join(dir, 'calls.jsonl');
    const env = { FAKE_GIT_FACTORY_LOG: log, FAKE_GIT_FACTORY_VERIFY_EXIT: '1', FAKE_GIT_FACTORY_LEVEL: 'L0' };

    const verify = runFactoryProofQuery({
      repoPath: dir,
      command: 'verify',
      rev: 'main~3..main',
      minLevel: 'L1',
      allowedSigners: 'signers',
      bin: FAKE_BIN,
      env,
    });
    expect(verify.code).toBe(1);
    expect(verify.result).toEqual({ commits: [{ commit: 'c'.repeat(40), level: 'L0', problems: [] }] });

    const show = runFactoryProofQuery({ repoPath: dir, command: 'show', bin: FAKE_BIN, env: { FAKE_GIT_FACTORY_LOG: log } });
    expect(show.code).toBe(0);
    expect(callArgv(log)).toEqual([
      ['verify', 'main~3..main', '--min-level', 'L1', '--allowed-signers', path.join(dir, 'signers'), '--json'],
      ['show', '--json'],
    ]);
  });

  it('always passes --min-level, L1 by default, for one commit and for a range', () => {
    const dir = initRepo();
    const log = path.join(dir, 'calls.jsonl');
    const env = { FAKE_GIT_FACTORY_LOG: log };
    runFactoryProofQuery({ repoPath: dir, command: 'verify', bin: FAKE_BIN, env });
    runFactoryProofQuery({ repoPath: dir, command: 'verify', rev: 'main~2..main', bin: FAKE_BIN, env });
    runFactoryProofQuery({ repoPath: dir, command: 'verify', rev: 'main~2..main', minLevel: 'L0', bin: FAKE_BIN, env });
    expect(callArgv(log)).toEqual([
      ['verify', '--min-level', 'L1', '--json'],
      ['verify', 'main~2..main', '--min-level', 'L1', '--json'],
      ['verify', 'main~2..main', '--min-level', 'L0', '--json'],
    ]);
  });

  it('reports unavailable (exit 2) when git-factory is missing, and rejects option-like revs', () => {
    const dir = initRepo();
    const missing = runFactoryProofQuery({ repoPath: dir, command: 'verify', env: { PATH: '/nonexistent' } });
    expect(missing).toMatchObject({ available: false, code: 2 });
    expect(missing.stderr).toContain('or newer not found');

    const injected = runFactoryProofQuery({ repoPath: dir, command: 'show', rev: '--output=x', bin: FAKE_BIN });
    expect(injected.code).toBe(2);
  });
});

/** A git-factory wrapper reporting factory-proof 0.3.0 (carried proofs). Its own path, so the version cache can't mix it up with FAKE_BIN. */
function carryBin(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-proof-carry-bin-'));
  const bin = path.join(dir, 'git-factory');
  fs.writeFileSync(bin, `#!/bin/sh\nFAKE_GIT_FACTORY_VERSION=0.3.0 exec "${process.execPath}" "${FAKE_BIN}" "$@"\n`, { mode: 0o755 });
  return bin;
}

describe('carried proofs (factory-proof >= 0.3.0)', () => {
  it('passes --accept-carried to verify and returns carriedFrom', () => {
    const dir = initRepo();
    const log = path.join(dir, 'calls.jsonl');
    const verify = runFactoryProofQuery({
      repoPath: dir,
      command: 'verify',
      acceptCarried: true,
      bin: carryBin(),
      env: { FAKE_GIT_FACTORY_LOG: log },
    });
    expect(verify.code).toBe(0);
    expect(verify.result).toMatchObject({ commits: [{ level: 'L1', carriedFrom: 'o'.repeat(40) }] });
    expect(callArgv(log)).toEqual([['verify', '--min-level', 'L1', '--accept-carried', '--json']]);
  });

  it('passes carry through with HEAD by default and --old-base when given', () => {
    const dir = initRepo();
    const log = path.join(dir, 'calls.jsonl');
    const env = { FAKE_GIT_FACTORY_LOG: log };
    const bin = carryBin();
    const carried = runFactoryProofCarry({ repoPath: dir, original: 'old-head', base: 'origin/main', bin, env });
    expect(carried.code).toBe(0);
    expect(carried.result).toMatchObject({ original: 'o'.repeat(40), noteWritten: 'r'.repeat(40) });
    runFactoryProofCarry({ repoPath: dir, original: 'old', rebased: 'new', base: 'lower', oldBase: 'lower-old', bin, env });
    expect(callArgv(log)).toEqual([
      ['carry', 'old-head', 'HEAD', '--base', 'origin/main', '--json'],
      ['carry', 'old', 'new', '--base', 'lower', '--old-base', 'lower-old', '--json'],
    ]);
  });

  it('passes a refusal through as exit 2 with git-factory stderr', () => {
    const dir = initRepo();
    const refused = runFactoryProofCarry({
      repoPath: dir,
      original: 'old',
      base: 'main',
      bin: carryBin(),
      env: { FAKE_GIT_FACTORY_CARRY_REFUSE: '1' },
    });
    expect(refused).toMatchObject({ available: true, code: 2, result: null });
    expect(refused.stderr).toContain('refusing to carry');
  });

  it('refuses with one line when git-factory is older than 0.3.0, without calling it', () => {
    const dir = initRepo();
    const log = path.join(dir, 'calls.jsonl');
    const env = { FAKE_GIT_FACTORY_LOG: log };
    const carry = runFactoryProofCarry({ repoPath: dir, original: 'old', base: 'main', bin: FAKE_BIN, env });
    const verify = runFactoryProofQuery({ repoPath: dir, command: 'verify', acceptCarried: true, bin: FAKE_BIN, env });
    for (const result of [carry, verify]) {
      expect(result.code).toBe(2);
      // Proofs are off in this repository, so `har hooks install` would install nothing (#643).
      expect(result.stderr).toBe(
        'carried proofs need git-factory 0.3.0 or newer (found 0.2.0) — proofs are not enabled in this repository: ' +
          'set HAR_FACTORY_PROOF=notes in .har/harness.env and run `har hooks install`, or set HAR_FACTORY_PROOF_BIN',
      );
    }
    // Under an opt-in it would.
    fs.mkdirSync(path.join(dir, '.har'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HAR_FACTORY_PROOF=notes\n');
    expect(runFactoryProofCarry({ repoPath: dir, original: 'old', base: 'main', bin: FAKE_BIN, env }).stderr).toBe(
      'carried proofs need git-factory 0.3.0 or newer (found 0.2.0) — run `har hooks install` to install @osfactory/factory-proof@0.4.0, or set HAR_FACTORY_PROOF_BIN',
    );
    expect(fs.existsSync(log)).toBe(false);
    // Plain verify keeps working with 0.2.0.
    expect(runFactoryProofQuery({ repoPath: dir, command: 'verify', bin: FAKE_BIN }).code).toBe(0);
  });

  it('rejects option-like revisions', () => {
    const dir = initRepo();
    const bin = carryBin();
    expect(runFactoryProofCarry({ repoPath: dir, original: '--exec=x', base: 'main', bin }).code).toBe(2);
    expect(runFactoryProofCarry({ repoPath: dir, original: 'old', base: '-x', bin }).code).toBe(2);
  });
});

describe('MCP har_proof_show / har_proof_verify', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.HAR_FACTORY_PROOF_BIN;
    process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.HAR_FACTORY_PROOF_BIN;
    else process.env.HAR_FACTORY_PROOF_BIN = saved;
  });

  it('returns the parsed git factory output and exit code', async () => {
    const dir = initRepo();
    const verify = await handleMcpToolCall('har_proof_verify', { repo: dir, minLevel: 'L1' });
    expect(verify.isError).toBeUndefined();
    expect(JSON.parse(verify.content[0].text)).toMatchObject({
      code: 0,
      available: true,
      result: { commits: [{ level: 'L1', problems: [] }] },
    });

    const show = await handleMcpToolCall('har_proof_show', { repo: dir, rev: 'HEAD' });
    expect(JSON.parse(show.content[0].text).result).toMatchObject({ note: null });
  });

  it('har_proof_verify passes acceptCarried; har_proof_carry writes through git factory carry', async () => {
    process.env.HAR_FACTORY_PROOF_BIN = carryBin();
    const dir = initRepo();
    const verify = await handleMcpToolCall('har_proof_verify', { repo: dir, acceptCarried: true });
    expect(JSON.parse(verify.content[0].text).result).toMatchObject({ commits: [{ carriedFrom: 'o'.repeat(40) }] });

    const carried = await handleMcpToolCall('har_proof_carry', { repo: dir, original: 'old', base: 'origin/main' });
    expect(carried.isError).toBeUndefined();
    expect(JSON.parse(carried.content[0].text)).toMatchObject({ code: 0, result: { patchId: 'p'.repeat(40) } });

    await expect(handleMcpToolCall('har_proof_carry', { repo: dir, original: '-x', base: 'main' })).rejects.toThrow();
  });

  it('flags a missing binary as a tool error', async () => {
    process.env.HAR_FACTORY_PROOF_BIN = '/nonexistent/git-factory';
    const result = await handleMcpToolCall('har_proof_verify', { repo: initRepo() });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: 2, available: false });
  });
});

describe('har proof (built CLI)', () => {
  const cli = path.resolve(__dirname, '..', '..', 'dist', 'index.js');
  const maybeIt = fs.existsSync(cli) ? it : it.skip;

  function har(dir: string, args: string[], env: NodeJS.ProcessEnv = {}) {
    return spawnSync(process.execPath, [cli, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, HAR_FACTORY_PROOF_BIN: FAKE_BIN, ...env },
    });
  }

  maybeIt('passes --json through verbatim and the exit code through', () => {
    const dir = initRepo();
    const ok = har(dir, ['proof', 'verify', '--json', '--repo', dir]);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).commits[0].level).toBe('L1');

    const failed = har(dir, ['proof', 'verify', 'HEAD', '--min-level', 'L2', '--repo', dir], {
      FAKE_GIT_FACTORY_VERIFY_EXIT: '1',
    });
    expect(failed.status).toBe(1);
    expect(failed.stdout + failed.stderr).toContain('level L1');
  });

  maybeIt('prints carriedFrom in the verify summary and summarizes carry', () => {
    const dir = initRepo();
    const bin = carryBin();
    const verify = har(dir, ['proof', 'verify', '--accept-carried', '--repo', dir], { HAR_FACTORY_PROOF_BIN: bin });
    expect(verify.status).toBe(0);
    expect(verify.stdout + verify.stderr).toContain(`level L1 (carried from ${'o'.repeat(12)})`);

    const carry = har(dir, ['proof', 'carry', 'old', '--base', 'origin/main', '--repo', dir], { HAR_FACTORY_PROOF_BIN: bin });
    expect(carry.status).toBe(0);
    expect(carry.stdout + carry.stderr).toContain(`Carried the proof of ${'o'.repeat(12)} onto ${'r'.repeat(12)}`);

    const missingBase = har(dir, ['proof', 'carry', 'old', '--repo', dir], { HAR_FACTORY_PROOF_BIN: bin });
    expect(missingBase.status).not.toBe(0);
  });

  maybeIt('exits 2 with a hint when git-factory is unavailable', () => {
    const dir = initRepo();
    const result = har(dir, ['proof', 'show', '--repo', dir], { HAR_FACTORY_PROOF_BIN: '/nonexistent/git-factory' });
    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).toContain('or newer not found');
  });
});

// End-to-end against a real `git-factory` (factory-proof). Skipped unless
// HAR_FACTORY_PROOF_BIN points at one and the CLI is built.
const realBin = process.env.HAR_FACTORY_PROOF_BIN;
const builtCli = path.resolve(__dirname, '..', '..', 'dist', 'index.js');
(realBin && fs.existsSync(builtCli) ? describe : describe.skip)('real git-factory end to end', () => {
  it('attests, writes trailers and the note on commit, and verifies at L1', () => {
    const dir = initRepo();
    const sh = (cmd: string) => execSync(cmd, { cwd: dir, encoding: 'utf8' }).trim();
    sh('git config user.email har@test.local');
    sh('git config user.name har');
    fs.mkdirSync(path.join(dir, '.har'));
    fs.writeFileSync(path.join(dir, '.har', '.gitignore'), 'runs/\nvalidations/\n');
    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HAR_FACTORY_PROOF=notes+trailers\n');
    fs.writeFileSync(
      path.join(dir, '.har', 'stages.json'),
      JSON.stringify({ version: '1', verificationStages: ['unit-tests'], stages: [{ id: 'unit-tests', kind: 'test', command: 'true' }] }),
    );
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    sh('git add -A');
    sh('git commit -q -m init');
    const configBefore = sh('git config --local --list');

    installHooks({ repoPath: dir, harInvocation: `"${process.execPath}" "${builtCli}"` });
    expect(sh('git config notes.rewriteRef')).toBe('refs/notes/factory');

    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    const record = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
    const produced = produceValidationProof({
      harnessRoot: dir,
      checkoutDir: dir,
      validation: record,
      verification: { status: 'pass', agent_id: 1, stages: [{ name: 'unit-tests', pass: true, ms: 3 }] },
    });
    expect(produced.outcome?.status).toBe('attested');
    sh('git add -A');
    sh('git commit -q -m "feat: two"');

    const body = sh('git log -1 --format=%B');
    expect(body).toContain(`Factory-Run: ${record.validationId}; trace=${verificationTraceId(record.validationId)}`);
    expect(body).toContain(`Factory-Attestation: ${produced.validation.attestationDigest}`);

    const verify = runFactoryProofQuery({ repoPath: dir, command: 'verify', minLevel: 'L1' });
    expect(verify.code).toBe(0);
    expect(verify.result).toMatchObject({ commits: [{ level: 'L1', problems: [] }] });

    const show = runFactoryProofQuery({ repoPath: dir, command: 'show' });
    expect(show.code).toBe(0);

    uninstallHooks(dir);
    expect(sh('git config --local --list')).toBe(configBefore);
  });

  it('fails a range with an unproven commit by default, and notes HEAD on re-verify after an amend', () => {
    const dir = initRepo();
    const sh = (cmd: string) => execSync(cmd, { cwd: dir, encoding: 'utf8' }).trim();
    sh('git config user.email har@test.local');
    sh('git config user.name har');
    fs.mkdirSync(path.join(dir, '.har'));
    fs.writeFileSync(path.join(dir, '.har', '.gitignore'), 'runs/\nvalidations/\n');
    fs.writeFileSync(path.join(dir, '.har', 'harness.env'), 'HAR_FACTORY_PROOF=notes\n');
    fs.writeFileSync(
      path.join(dir, '.har', 'stages.json'),
      JSON.stringify({ version: '1', verificationStages: ['unit-tests'], stages: [{ id: 'unit-tests', kind: 'test', command: 'true' }] }),
    );
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    sh('git add -A');
    sh('git commit -q -m init');
    const base = sh('git rev-parse HEAD');
    const verifyTree = () => {
      const record = recordValidation({ checkoutDir: dir, harnessRoot: dir, status: 'pass', full: true });
      return produceValidationProof({
        harnessRoot: dir,
        checkoutDir: dir,
        validation: record,
        verification: { status: 'pass', agent_id: 1, stages: [{ name: 'unit-tests', pass: true, ms: 3 }] },
      });
    };

    // A commit without any note (gate bypassed, or rewritten by a rebase).
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    sh('git add -A');
    sh('git commit -q -m "feat: two"');
    const range = `${base}..HEAD`;
    const unproven = runFactoryProofQuery({ repoPath: dir, command: 'verify', rev: range });
    expect(unproven.code).toBe(1);
    expect(unproven.result).toMatchObject({ commits: [{ level: 'none' }] });

    // Re-verify the committed tree: HEAD gets the note without a new commit.
    const produced = verifyTree();
    expect(produced.outcome?.status).toBe('attested');
    expect(produced.note?.status).toBe('attested');
    const proven = runFactoryProofQuery({ repoPath: dir, command: 'verify', rev: range });
    expect(proven.code).toBe(0);
    expect(proven.result).toMatchObject({ commits: [{ level: 'L1', problems: [] }] });

    // Verifying the same, already proven HEAD again does not grow its note.
    const noteSize = () => JSON.parse(sh('git notes --ref refs/notes/factory show HEAD')).attestations.length;
    expect(noteSize()).toBe(1);
    const repeat = verifyTree();
    expect(repeat.outcome?.status).toBe('attested');
    expect(repeat.note).toBeUndefined();
    expect(noteSize()).toBe(1);

    // Amend (new commit, same tree): the note stays on the old commit; re-verify fixes HEAD.
    sh('git commit -q --amend -m "feat: two (amended)"');
    expect(runFactoryProofQuery({ repoPath: dir, command: 'verify', rev: range }).code).toBe(1);
    expect(verifyTree().note?.status).toBe('attested');
    expect(runFactoryProofQuery({ repoPath: dir, command: 'verify', rev: range }).code).toBe(0);
  });
});
