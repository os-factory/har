import * as fs from 'fs';
import * as path from 'path';
import type { Argv } from 'yargs';
import { z } from 'zod';
import {
  describeEnsureFactoryProof,
  FACTORY_PROOF_ENV_KEY,
  FACTORY_PROOF_LEVELS,
  FactoryProofQueryResult,
  resolveFactoryProofModeRoot,
  runFactoryProofCarry,
  runFactoryProofQuery,
  runFactoryProofSync,
  type NoteProof,
} from '../../core/proof';
import { removeUnusedProofPieces, resolveCheckoutRoot } from '../../core/hooks';
import { getHarnessDir } from '../../harness/manifest';
import { setHarnessEnvValue } from '../../harness/env';
import { error, info, success, warn } from '../../utils/logging';
import { reportProofCleanup } from './hooks';

const ProofArgsSchema = z.object({
  repo: z.string().default('.'),
  rev: z.string().optional(),
  json: z.boolean().default(false),
  minLevel: z.enum(FACTORY_PROOF_LEVELS).optional(),
  allowedSigners: z.string().optional(),
  acceptCarried: z.boolean().default(false),
});

const ProofCarryArgsSchema = z.object({
  repo: z.string().default('.'),
  original: z.string().min(1),
  rebased: z.string().optional(),
  base: z.string().min(1),
  oldBase: z.string().optional(),
  json: z.boolean().default(false),
});

interface ProblemShape {
  code?: string;
  message?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function short(sha: unknown): string {
  return typeof sha === 'string' ? sha.slice(0, 12) : '?';
}

/** What a proof is for: `line <line>/<station>`, else its policy id. */
function proofLabel(proof: NoteProof): string {
  if (proof.lineId && proof.stationId) return `line ${proof.lineId}/${proof.stationId}`;
  return proof.policyId ?? 'unknown policy';
}

function printProofs(proofs: NoteProof[] | undefined): void {
  if (!proofs?.length) return;
  const lines = proofs.filter((proof) => proof.lineId);
  info(`Proofs: ${proofs.length}${lines.length ? ` (lines: ${[...new Set(lines.map((p) => `${p.lineId}/${p.stationId}`))].join(', ')})` : ''}`);
  for (const proof of proofs) {
    info(`  ${proof.digest.slice(0, 19)}…  ${proofLabel(proof)}  ${proof.verdict ?? '?'}${proof.runId ? `  run ${proof.runId.slice(0, 8)}` : ''}`);
  }
}

function summarizeVerify(result: unknown, proofs?: NoteProof[]): void {
  const commits = asRecord(result)?.commits;
  if (!Array.isArray(commits) || commits.length === 0) {
    info('No commits verified.');
    return;
  }
  for (const entry of commits) {
    const commit = asRecord(entry) ?? {};
    const problems = Array.isArray(commit.problems) ? (commit.problems as ProblemShape[]) : [];
    const carried = typeof commit.carriedFrom === 'string' ? ` (carried from ${short(commit.carriedFrom)})` : '';
    info(`${short(commit.commit)}  level ${String(commit.level ?? 'none')}${carried}${problems.length ? `  (${problems.length} problem${problems.length === 1 ? '' : 's'})` : ''}`);
    for (const problem of problems) {
      warn(`  ${problem.code ?? 'PROBLEM'}: ${problem.message ?? ''}`);
    }
  }
  printProofs(proofs);
}

function summarizeShow(result: unknown, proofs?: NoteProof[]): void {
  const shown = asRecord(result) ?? {};
  info(`Commit: ${String(shown.commit ?? '?')}`);
  info(`Tree:   ${String(shown.tree ?? '?')}`);
  const trailers = asRecord(shown.trailers) ?? {};
  for (const [name, value] of Object.entries(trailers)) {
    info(`${name}: ${Array.isArray(value) ? value.join(', ') : String(value)}`);
  }
  const note = asRecord(shown.note);
  if (!note) {
    info('No factory note on this commit.');
    return;
  }
  const attestations = Array.isArray(note.attestations) ? note.attestations : [];
  info(`Factory note: ${attestations.length} attestation${attestations.length === 1 ? '' : 's'}`);
  if (proofs?.length) {
    printProofs(proofs);
    return;
  }
  for (const attestation of attestations) {
    const entry = asRecord(attestation) ?? {};
    info(`  ${String(entry.digest ?? '?')}  ${String(entry.predicateType ?? '')}`);
  }
}

function summarizeCarry(result: unknown): void {
  const carried = asRecord(result) ?? {};
  info(`Carried the proof of ${short(carried.original)} onto ${short(carried.commit)} (change ${short(carried.patchId)})`);
  if (typeof carried.noteWritten === 'string') info(`Note written on ${short(carried.noteWritten)} (local; carried proofs count only where verify accepts them)`);
}

type ProofCommand = 'show' | 'verify' | 'carry';

function report(command: ProofCommand, json: boolean, result: FactoryProofQueryResult): void {
  if (json && result.available && result.stdout) {
    process.stdout.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`);
  } else if (result.result !== null) {
    if (command === 'verify') summarizeVerify(result.result, result.proofs);
    else if (command === 'carry') summarizeCarry(result.result);
    else summarizeShow(result.result, result.proofs);
  }
  if (result.code !== 0 && result.stderr.trim()) {
    error(`git factory ${command}: ${result.stderr.trim().split('\n')[0]}`);
  }
}

function handle(command: 'show' | 'verify', raw: unknown): void {
  const argv = ProofArgsSchema.parse(raw);
  const result = runFactoryProofQuery({
    repoPath: path.resolve(argv.repo),
    command,
    rev: argv.rev,
    minLevel: argv.minLevel,
    allowedSigners: argv.allowedSigners,
    acceptCarried: argv.acceptCarried,
  });
  report(command, argv.json, result);
  process.exitCode = result.code;
}

function handleCarry(raw: unknown): void {
  const argv = ProofCarryArgsSchema.parse(raw);
  const result = runFactoryProofCarry({
    repoPath: path.resolve(argv.repo),
    original: argv.original,
    rebased: argv.rebased,
    base: argv.base,
    oldBase: argv.oldBase,
  });
  report('carry', argv.json, result);
  process.exitCode = result.code;
}

const ProofSyncArgsSchema = z.object({
  repo: z.string().default('.'),
  remote: z.string().optional(),
  push: z.boolean().default(true),
  json: z.boolean().default(false),
});

/** `har proof sync`: HAR's managed `git factory sync`, only when proofs are enabled. */
function handleSync(raw: unknown): void {
  const argv = ProofSyncArgsSchema.parse(raw);
  const result = runFactoryProofSync({
    repoPath: path.resolve(argv.repo),
    remote: argv.remote,
    push: argv.push,
    json: argv.json,
  });
  if (result.status !== 'ran') {
    error(`har proof sync: ${result.message}`);
    process.exitCode = result.status === 'disabled' ? 1 : 2;
    return;
  }
  // Say which git-factory runs when HAR just installed or upgraded it.
  if (result.install.status === 'installed' && !argv.json) info(describeEnsureFactoryProof(result.install));
  if (result.stdout) process.stdout.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`);
  if (result.stderr.trim()) process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
  process.exitCode = result.code;
}

/** `har proof disable`: HAR_FACTORY_PROOF=off, and what HAR added for proofs removed. */
function handleDisable(raw: unknown): void {
  const argv = z.object({ repo: z.string().default('.') }).parse(raw);
  try {
    const checkout = resolveCheckoutRoot(path.resolve(argv.repo));
    if (!checkout) throw new Error(`Not a git repository: ${argv.repo}`);
    const root = resolveFactoryProofModeRoot(checkout);
    if (!fs.existsSync(getHarnessDir(root))) throw new Error(`No .har/ in ${root}: nothing to disable`);
    const file = setHarnessEnvValue(root, FACTORY_PROOF_ENV_KEY, 'off');
    success(`Factory Commits proofs disabled: ${FACTORY_PROOF_ENV_KEY}=off in ${path.relative(root, file) || file} (commit it)`);
    const removed = removeUnusedProofPieces(checkout, 'off');
    if (removed.length > 0) reportProofCleanup(removed);
    else info('No proof git config or trailer hook to remove. Notes in refs/notes/factory are kept.');
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

function common(y: Argv) {
  return y
    .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
    .option('json', { type: 'boolean', default: false, describe: 'Pass git factory --json output through' });
}

export const proofCommand = {
  command: 'proof <subcommand>',
  describe: 'Factory Commits proofs: show, verify, carry or sync them, or turn them off (wraps the git-factory executable)',
  builder: (yargs: Argv) =>
    yargs
      .command(
        'show [rev]',
        'Show the factory note and trailers on a commit (default HEAD)',
        (y: Argv) => common(y).positional('rev', { type: 'string', describe: 'Commit (default HEAD)' }),
        (argv) => handle('show', argv),
      )
      .command(
        'verify [rev]',
        'Verify Factory Commits proofs on a commit or a range (A..B); exit 1 when below --min-level',
        (y: Argv) =>
          common(y)
            .positional('rev', { type: 'string', describe: 'Commit or range A..B (default HEAD)' })
            .option('min-level', { type: 'string', choices: [...FACTORY_PROOF_LEVELS], describe: 'Minimum level for every commit (default L1, ranges too)' })
            .option('allowed-signers', { type: 'string', describe: 'ssh allowed_signers file for L2' })
            .option('accept-carried', { type: 'boolean', default: false, describe: 'Accept proofs carried across a patch-identical rebase (reported as L1, carried from <commit>; needs git-factory 0.3.0+)' }),
        (argv) => handle('verify', argv),
      )
      .command(
        'carry <original> [rebased]',
        'Carry the proof of <original> onto its patch-identical rebase (default HEAD); writes a local note',
        (y: Argv) =>
          common(y)
            .positional('original', { type: 'string', describe: 'Commit that holds the passing proof' })
            .positional('rebased', { type: 'string', describe: 'Rebased commit (default HEAD)' })
            .option('base', { type: 'string', demandOption: true, describe: 'Branch or commit the rebased commit is based on (e.g. origin/main)' })
            .option('old-base', { type: 'string', describe: 'Branch or commit the original was based on (default: --base)' }),
        (argv) => handleCarry(argv),
      )
      .command(
        'sync [remote]',
        "Fetch the remote's factory notes, merge them into yours and push (HAR's managed git factory sync; needs HAR_FACTORY_PROOF=notes|notes+trailers)",
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .positional('remote', { type: 'string', describe: 'Remote (default origin)' })
            .option('push', { type: 'boolean', default: true, describe: 'Push the merged notes (--no-push: fetch and merge only)' })
            .option('json', { type: 'boolean', default: false, describe: 'Pass git factory sync --json output through' }),
        (argv) => handleSync(argv),
      )
      .command(
        'disable',
        'Turn proofs off: set HAR_FACTORY_PROOF=off and remove the git config and trailer hook HAR added (notes are kept)',
        (y: Argv) => y.option('repo', { type: 'string', default: '.', describe: 'Path to the repository' }),
        (argv) => handleDisable(argv),
      )
      .demandCommand(1, 'Specify a subcommand. Try: har proof verify'),
  handler: () => {},
};
