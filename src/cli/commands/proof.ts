import * as path from 'path';
import type { Argv } from 'yargs';
import { z } from 'zod';
import {
  FACTORY_PROOF_LEVELS,
  FactoryProofQueryResult,
  runFactoryProofCarry,
  runFactoryProofQuery,
} from '../../core/proof';
import { error, info, warn } from '../../utils/logging';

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

function summarizeVerify(result: unknown): void {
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
}

function summarizeShow(result: unknown): void {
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
    if (command === 'verify') summarizeVerify(result.result);
    else if (command === 'carry') summarizeCarry(result.result);
    else summarizeShow(result.result);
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

function common(y: Argv) {
  return y
    .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
    .option('json', { type: 'boolean', default: false, describe: 'Pass git factory --json output through' });
}

export const proofCommand = {
  command: 'proof <subcommand>',
  describe: 'Factory Commits proofs: show, verify or carry them (wraps the git-factory executable)',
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
      .demandCommand(1, 'Specify a subcommand. Try: har proof verify'),
  handler: () => {},
};
