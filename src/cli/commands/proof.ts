import * as fs from 'fs';
import * as path from 'path';
import type { Argv } from 'yargs';
import { z } from 'zod';
import {
  describeEnsureFactoryProof,
  FACTORY_PROOF_ENV_KEY,
  FACTORY_PROOF_LEVELS,
  FactoryProofQueryResult,
  runFactoryProofCarry,
  runFactoryProofQuery,
  runFactoryProofSync,
  type NoteProof,
} from '../../core/proof';
import { tildePath } from '../../core/agent-settings';
import { proofSettingReadTarget } from '../../core/feature-choices';
import { removeUnusedProofPieces, resolveCheckoutRoot } from '../../core/hooks';
import { PROOF_PUBLISH_TIMEOUT_ENV, publishProofs } from '../../core/proof-publish';
import {
  formatCoversSpec,
  MAX_PROOF_WAIT_MS,
  parseCoversSpec,
  parseWaitDuration,
  PROOF_STORES,
  type ProofVerifyResult,
  runProofVerify,
} from '../../core/proof-verify';
import { getHarnessDir, resolveCheckoutHarnessRoot } from '../../harness/manifest';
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
  covers: z.string().optional(),
  wait: z.union([z.string(), z.number()]).optional(),
  remote: z.string().optional(),
  store: z.enum(PROOF_STORES).optional(),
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
  if (proof.lineId && proof.stationId) return `pipeline ${proof.lineId}/${proof.stationId}`;
  return proof.policyId ?? 'unknown policy';
}

function printProofs(proofs: NoteProof[] | undefined): void {
  if (!proofs?.length) return;
  const lines = proofs.filter((proof) => proof.lineId);
  info(`Proofs: ${proofs.length}${lines.length ? ` (pipelines: ${[...new Set(lines.map((p) => `${p.lineId}/${p.stationId}`))].join(', ')})` : ''}`);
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

function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10}s`;
}

/** The covers and wait lines under the per-commit summary. */
function summarizeCoversAndWait(result: ProofVerifyResult): void {
  const wait = result.wait;
  if (wait) {
    const from = wait.sources.map((s) => (s.from ? `${s.source} from ${s.from}` : s.source)).join(', ');
    const asked = wait.fetches > 0 ? ` (${wait.fetches} fetch${wait.fetches === 1 ? '' : 'es'}${from ? `: ${from}` : ''})` : '';
    const line = `Waited ${seconds(wait.elapsedMs)} of ${seconds(wait.timeoutMs)} for ${wait.for}`;
    if (wait.outcome === 'present') info(`${line}: already there, nothing fetched`);
    else if (wait.outcome === 'arrived') success(`${line}: arrived${asked}`);
    else if (wait.outcome === 'timed-out') warn(`${line}: not there when the time ran out${asked}`);
    else warn(`${line}: stopped early${asked}`);
    for (const source of wait.sources) {
      if (source.status !== 'fetched' && source.detail) warn(`  ${source.source}: ${source.detail}`);
    }
  }
  const kerno = result.kerno;
  if (kerno && kerno.status !== 'fetched') {
    if (!wait) warn(`Kerno not read, notes only: ${kerno.detail ?? kerno.status}`);
  } else if (kerno) {
    info(`Kerno: ${kerno.proofs} proof${kerno.proofs === 1 ? '' : 's'} for this commit or its tree`);
    for (const reason of kerno.refused) warn(`  refused: ${reason}`);
  }
  const coverage = result.coverage;
  if (coverage) {
    const spec = formatCoversSpec({ policy: coverage.policy, ...(coverage.stage ? { stage: coverage.stage } : {}) });
    if (result.covers) success(`Covers ${spec}: ${coverage.reason}`);
    else warn(`Does not cover ${spec}: ${coverage.reason}`);
  }
}

function usageError(message: string): void {
  error(`har proof verify: ${message}`);
  process.exitCode = 2;
}

/** `har proof verify`: the pass-through, plus `--covers` and `--wait` (#721). */
async function handleVerify(raw: unknown): Promise<void> {
  const argv = ProofArgsSchema.parse(raw);
  const covers = argv.covers !== undefined ? parseCoversSpec(argv.covers) : undefined;
  const waitMs = argv.wait !== undefined ? parseWaitDuration(argv.wait) : undefined;
  if (covers && 'error' in covers) return usageError(covers.error);
  if (typeof waitMs === 'object') return usageError(waitMs.error);
  const result = await runProofVerify({
    repoPath: path.resolve(argv.repo),
    rev: argv.rev,
    minLevel: argv.minLevel,
    allowedSigners: argv.allowedSigners,
    acceptCarried: argv.acceptCarried,
    ...(covers ? { covers } : {}),
    ...(typeof waitMs === 'number' ? { waitMs } : {}),
    ...(argv.remote ? { remote: argv.remote } : {}),
    ...(argv.store ? { store: argv.store } : {}),
    onWait: (message) => info(message),
  });
  if (!result.coverage && !result.wait && !result.kerno) {
    report('verify', argv.json, result);
  } else {
    if (argv.json) process.stdout.write(`${JSON.stringify(result.result, null, 2)}\n`);
    else {
      summarizeVerify(result.result);
      summarizeCoversAndWait(result);
    }
    if (result.code !== 0 && result.stderr.trim()) {
      error(`git factory verify: ${result.stderr.trim().split('\n')[0]}`);
    }
  }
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

const ProofPublishArgsSchema = z.object({
  repo: z.string().default('.'),
  revs: z.array(z.string()).default([]),
  remote: z.string().optional(),
  timeout: z.number().positive().optional(),
  json: z.boolean().default(false),
});

/**
 * `har proof publish [rev…]`: publish the proofs of these commits now (notes
 * when HAR_FACTORY_PROOF_PUSH=on, queued proofs to Kerno). Exit 0 when
 * everything that applies went out, 1 otherwise. Never throws.
 */
async function handlePublish(raw: unknown): Promise<void> {
  const argv = ProofPublishArgsSchema.parse(raw);
  const result = await publishProofs({
    repoPath: path.resolve(argv.repo),
    revs: argv.revs.map(String),
    ...(argv.remote ? { remote: argv.remote } : {}),
    ...(argv.timeout !== undefined ? { timeoutMs: argv.timeout * 1000 } : {}),
  });
  if (argv.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    if (result.status === 'disabled' || result.status === 'nothing') info(`har proof publish: ${result.message}`);
    else if (result.ok) success(`Proofs published: ${result.message}`);
    for (const warning of result.warnings) warn(warning);
  }
  process.exitCode = result.ok ? 0 : 1;
}

/** `har proof disable`: HAR_FACTORY_PROOF=off, and what HAR added for proofs removed. */
function handleDisable(raw: unknown): void {
  const argv = z.object({ repo: z.string().default('.') }).parse(raw);
  try {
    const repoPath = path.resolve(argv.repo);
    const checkout = resolveCheckoutRoot(repoPath);
    if (!checkout) throw new Error(`Not a git repository: ${argv.repo}`);
    // The checkout's own .har/: in a linked or slot worktree this disables the
    // setting in the worktree, not in the main checkout HAR reads proofs from.
    const root = resolveCheckoutHarnessRoot(repoPath);
    if (!fs.existsSync(getHarnessDir(root))) throw new Error(`No .har/ in ${root}: nothing to disable`);
    const file = setHarnessEnvValue(root, FACTORY_PROOF_ENV_KEY, 'off');
    const { readFrom, takesEffect } = proofSettingReadTarget(root, file);
    const deferred = takesEffect ? '' : `; takes effect once it is in the main checkout (${tildePath(readFrom)})`;
    success(`Factory Commits proofs disabled: ${FACTORY_PROOF_ENV_KEY}=off in ${path.relative(root, file) || file} (commit it)${deferred}`);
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
  describe: 'Factory Commits proofs: show, verify, carry, publish or sync them, or turn them off (wraps the git-factory executable)',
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
            .option('accept-carried', { type: 'boolean', default: false, describe: 'Accept proofs carried across a patch-identical rebase (reported as L1, carried from <commit>; needs git-factory 0.3.0+)' })
            .option('store', { type: 'string', choices: [...PROOF_STORES], describe: 'Proof stores to read: the factory notes, Kerno, or all (default: the notes, then Kerno when this repository is connected or HAR_PORTAL_TOKEN is set)' })
            .option('covers', { type: 'string', describe: "Also require the commit's own proof to attest a passing run of its exact tree under <policy>, with <stage> passed (e.g. har-verify-full:unit-tests); exit 1 and covers: false otherwise" })
            .option('wait', { type: 'string', describe: `When the proof is not there yet, keep fetching the remote's notes and checking until it is, for up to this long (e.g. 60s, 2m; at most ${MAX_PROOF_WAIT_MS / 60_000}m)` })
            .option('remote', { type: 'string', describe: "Remote --wait fetches notes from (default: the branch's upstream remote, else origin)" }),
        (argv) => handleVerify(argv),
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
        'publish [revs..]',
        'Publish the proofs of these commits now (default HEAD): notes when HAR_FACTORY_PROOF_PUSH=on, queued proofs to Kerno. The pre-push hook runs it on git push',
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .positional('revs', { type: 'string', array: true, describe: 'Commits (default HEAD)' })
            .option('remote', { type: 'string', describe: "Remote for the notes (default: the current branch's push remote, else origin)" })
            .option('timeout', { type: 'number', describe: `Time limit in seconds (default 8, or ${PROOF_PUBLISH_TIMEOUT_ENV})` })
            .option('json', { type: 'boolean', default: false, describe: 'Print the result as JSON' }),
        (argv) => handlePublish(argv),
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
