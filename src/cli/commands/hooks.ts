import * as fs from 'fs';
import * as path from 'path';
import type { Argv } from 'yargs';
import { publishProofsOnPush } from '../../core/proof-publish';
import {
  formatGateSkipMessage,
  GateHook,
  getHooksStatus,
  installHooks,
  InstallHooksResult,
  missingHooksDirWarning,
  recordCommitAssociation,
  runPreCommitWorker,
  recordCommitTrailers,
  uninstallHooks,
} from '../../core/hooks';
import {
  CLAUDE_GUARD_RELATIVE_PATH,
  claudeGuardInstalled,
  installClaudeGuard,
  uninstallClaudeGuard,
} from '../../core/claude-hooks';
import { error, info, success, warn } from '../../utils/logging';
import {
  describeEnsureFactoryProof,
  describeFactoryProofBin,
  ensureFactoryProof,
  FACTORY_PROOF_BIN_ENV,
  FACTORY_PROOF_ENABLE_HINT,
  FACTORY_PROOF_MIN_VERSION,
  FACTORY_PROOF_UNAVAILABLE_HINT,
} from '../../core/proof';

/** What `har hooks install` (or `har proof disable`) took out because the proof mode no longer uses it. */
export function reportProofCleanup(removed: readonly string[]): void {
  if (removed.length === 0) return;
  info(`Removed proof setup the current mode does not use (notes in refs/notes/factory kept): ${removed.join('; ')}`);
}

interface RepoArgs {
  repo: string;
}

function repoOption(y: Argv) {
  return y.option('repo', { type: 'string', default: '.', describe: 'Path to the repository' });
}

/** Checkout-relative path for output; absolute when it lies outside the checkout. */
function shortPath(checkout: string, file: string): string {
  const rel = path.relative(checkout, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
}

const HOOK_ROLES: Record<GateHook, string> = {
  'pre-commit': 'commit gate',
  'post-commit': 'commit association and proof notes',
  'commit-msg': 'factory trailers',
  'pre-push': 'proof publishing',
};

function reportManualWiring(result: InstallHooksResult): void {
  const hooks = result.manualHooks ?? [];
  const inactive = hooks.map((h) => `${h.hook} (${HOOK_ROLES[h.hook]})`).join(', ');
  warn(
    `core.hooksPath is set to "${result.configuredHooksPath}" (managed hooks): HAR did not write into it. ` +
      `NOT active until your managed hooks call the workers: ${inactive}.`,
  );
  if (result.huskyDir) {
    info(
      `husky detected: \`har hooks install --managed\` adds the HAR block to ${hooks
        .map((h) => shortPath(result.checkout, path.join(result.huskyDir as string, h.hook)))
        .join(', ')} (commit them; every worktree and clone shares them).`,
    );
  }
  info(`The workers are installed in ${result.workerDir}. Otherwise add to your managed hooks:`);
  const indent = (block: string) => `  ${block.split('\n').join('\n  ')}`;
  for (const { hook, block } of hooks) {
    process.stderr.write(`\n${hook}:\n\n${indent(block)}\n`);
  }
  process.stderr.write('\n');
  info('Or re-run with --force to write into that directory anyway.');
}

function handleInstall(argv: RepoArgs & { force: boolean; claude: boolean; managed: boolean }): void {
  try {
    if (argv.claude) {
      const result = installClaudeGuard(path.resolve(argv.repo));
      success('Claude Code worktree guard installed.');
      info(`Guard script:  ${result.guardScript}`);
      info(`Settings:      ${result.settingsPath} (PreToolUse: Edit|Write|MultiEdit|NotebookEdit)`);
      info('File edits in the MAIN checkout are now blocked with a pointer to /har-wt.');
      info('Commit both files so the guard travels with the repo.');
      return;
    }
    if (process.env.NODE_ENV !== 'test') {
      // Before the hooks: the proof setup below runs the git-factory HAR installs
      // (only under HAR_FACTORY_PROOF=notes|notes+trailers; otherwise a one-line skip).
      const factoryProof = ensureFactoryProof(path.resolve(argv.repo));
      (factoryProof.status === 'failed' ? warn : info)(describeEnsureFactoryProof(factoryProof));
    }
    const result = installHooks({ repoPath: path.resolve(argv.repo), force: argv.force, managed: argv.managed });
    const wired = [
      `pre-commit: ${result.preCommit}`,
      `post-commit: ${result.postCommit}`,
      ...(result.commitMsg ? [`commit-msg: ${result.commitMsg}`] : []),
      ...(result.prePush ? [`pre-push: ${result.prePush}`] : []),
    ].join(', ');
    if (result.wiring === 'hooks-dir') {
      success(`Commit gate installed in ${result.hooksDir}`);
      info(wired);
    } else if (result.wiring === 'managed') {
      success(`Commit gate added to husky's hooks in ${result.hooksDir}`);
      info(wired);
      info(
        'Commit these files: every worktree and clone runs them, and they do nothing where HAR is not installed.',
      );
      if (!result.configuredHooksPath) {
        warn('core.hooksPath is not set: husky is not installed in this checkout yet, so git does not run them.');
      }
    } else {
      reportManualWiring(result);
    }
    if (result.hooksDirMissing && result.configuredHooksPath) {
      warn(
        missingHooksDirWarning({
          checkout: result.checkout,
          configuredHooksPath: result.configuredHooksPath,
          huskyDir: result.huskyDir,
        }),
      );
    }
    reportProofCleanup(result.proofCleanup);
    if (result.factoryProof) {
      info(`Factory Commits proofs: ${result.factoryProof.mode}`);
      if (result.factoryProof.setup) {
        (result.factoryProof.setup.status === 'attested' ? info : warn)(result.factoryProof.setup.message);
      }
    }
    if (result.wiring !== 'manual' && result.hooksDirMissing) {
      // The warning above says why and how to fix it; only say what it means here.
      warn(`The commit gate stays inactive in this checkout until ${result.configuredHooksPath} exists.`);
    } else if (result.wiring !== 'manual') {
      info('Commits of unverified change batches will be blocked in agent worktrees.');
      info('Run `har env verify <agentId> --full` to validate a batch before committing.');
    }
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

function handleUninstall(argv: RepoArgs & { claude: boolean }): void {
  try {
    if (argv.claude) {
      const result = uninstallClaudeGuard(path.resolve(argv.repo));
      if (result.removed) {
        success('Claude Code worktree guard removed.');
      } else {
        info('No Claude Code worktree guard was installed.');
      }
      return;
    }
    const result = uninstallHooks(path.resolve(argv.repo));
    if (result.removed) {
      if (result.managedFiles) {
        const files = result.managedFiles.map((file) => shortPath(result.checkout, file));
        success(`Commit gate removed: HAR block taken out of ${files.join(', ')} — commit that change.`);
      } else {
        success(`Commit gate removed from ${result.hooksDir}`);
      }
    } else {
      info('No har hooks were installed.');
    }
    if (result.proofConfigRemoved.length > 0) {
      info(`Removed proof git config (notes in refs/notes/factory kept): ${result.proofConfigRemoved.join('; ')}`);
    }
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

function handleStatus(argv: RepoArgs & { json: boolean }): void {
  try {
    const status = getHooksStatus(path.resolve(argv.repo));
    if (argv.json) {
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return;
    }
    info(`Checkout:      ${status.checkout}`);
    info(`Hooks dir:     ${status.hooksDir}`);
    const where = (hook: GateHook) => {
      const file = status.hookFiles[hook];
      if (!file) return 'not installed';
      // git runs nothing from a core.hooksPath that does not exist.
      return status.hooksDirMissing
        ? `INACTIVE (${shortPath(status.checkout, file)}; ${status.configuredHooksPath} does not exist)`
        : `installed (${shortPath(status.checkout, file)})`;
    };
    const hookLine = (hook: GateHook, text: string) =>
      (status.hooksDirMissing && status.hookFiles[hook] ? warn : info)(text);
    if (status.configuredHooksPath) {
      if (status.hooksDirMissing) {
        warn(
          missingHooksDirWarning({
            checkout: status.checkout,
            configuredHooksPath: status.configuredHooksPath,
            huskyDir: status.huskyDir,
          }),
        );
      }
      if (status.wiring === 'managed') {
        const runs = status.hooksDirMissing ? 'would run' : 'runs';
        info(`core.hooksPath: ${status.configuredHooksPath} — the gate ${runs} from husky's hooks (${status.huskyDir})`);
      } else if (status.wiring === 'none') {
        const next = status.huskyDir
          ? 'run `har hooks install --managed`'
          : 'run `har hooks install` for the blocks to add';
        warn(
          `core.hooksPath is set (${status.configuredHooksPath}) — hooks are managed externally ` +
            `and none calls the HAR workers; ${next}`,
        );
      } else {
        info(`core.hooksPath: ${status.configuredHooksPath}`);
      }
    }
    hookLine('pre-commit', `pre-commit:    ${where('pre-commit')}`);
    hookLine('post-commit', `post-commit:   ${where('post-commit')}`);
    if (status.factoryProofMode === 'notes+trailers' || status.commitMsgInstalled) {
      hookLine('commit-msg', `commit-msg:    ${where('commit-msg')} (factory trailers)`);
    }
    if (status.factoryProofMode !== 'off' || status.prePushInstalled) {
      if (status.factoryProofMode !== 'off' && !status.prePushInstalled) {
        // Hooks installed by an older HAR have no pre-push: proofs then reach the remote only by hand.
        warn('pre-push:      not installed — proofs are not published when a branch is pushed; run `har hooks install`');
      } else {
        const publishes =
          status.factoryProofMode === 'off'
            ? 'proofs are off: it does nothing'
            : status.factoryProofPush === true
              ? 'publishes proofs (notes and Kerno) on git push'
              : 'sends queued proofs to Kerno on git push; notes stay local (HAR_FACTORY_PROOF_PUSH is not on)';
        hookLine('pre-push', `pre-push:      ${where('pre-push')} (${publishes})`);
      }
    }
    if (status.factoryProofMode !== 'off') {
      info(`Factory proof: ${status.factoryProofMode} (HAR_FACTORY_PROOF in .har/harness.env)`);
    } else {
      const why = status.factoryProofModeSource === 'default' ? 'not enabled' : 'HAR_FACTORY_PROOF=off';
      info(`Factory proof: off (${why}; ${FACTORY_PROOF_ENABLE_HINT})`);
    }
    if (status.unusedProofPieces.length > 0) {
      // `har hooks install` removes exactly these: the one command that does something here.
      warn(
        `Proof setup left from an earlier mode: ${status.unusedProofPieces.join('; ')} — ` +
          '`har hooks install` removes it (notes are kept)',
      );
    }
    if (status.factoryProofMode !== 'off') {
      const factoryBin = describeFactoryProofBin();
      if (factoryBin.status === 'ok') {
        info(`git factory:   ${factoryBin.version} (${factoryBin.bin})`);
      } else if (factoryBin.status === 'unsupported') {
        warn(
          `git factory:   ${factoryBin.version ?? 'unknown version'} at ${factoryBin.bin} is too old — ` +
            `no proofs are written until it is ${FACTORY_PROOF_MIN_VERSION} or newer`,
        );
      } else if (process.env[FACTORY_PROOF_BIN_ENV]?.trim()) {
        // `har hooks install` leaves an explicit binary alone, so it would not help here.
        warn(
          `git factory:   ${FACTORY_PROOF_BIN_ENV}=${process.env[FACTORY_PROOF_BIN_ENV]} is not executable; ` +
            'fix or unset it — no proofs are written',
        );
      } else {
        warn(`git factory:   ${FACTORY_PROOF_UNAVAILABLE_HINT}; no proofs are written`);
      }
    }
    info(
      `Gate:          enabled=${status.gate.enabled} mode=${status.gate.mode} scope=${status.gate.scope}`,
    );
    if (status.hooksDirMissing) {
      // git runs no hooks here, so the configured mode does not apply yet.
      warn(`Effective:     inactive in this checkout (would be ${status.effectiveMode} once ${status.configuredHooksPath} exists)`);
    } else {
      info(`Effective:     ${status.effectiveMode} (in this checkout)`);
    }
    info(
      `Claude guard:  ${claudeGuardInstalled(path.resolve(argv.repo)) ? `installed (${CLAUDE_GUARD_RELATIVE_PATH})` : 'not installed'}`,
    );
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

function handleCheck(): void {
  const result = runPreCommitWorker(process.cwd());
  for (const message of result.messages) {
    process.stderr.write(`${message}\n`);
  }
  process.exitCode = result.exitCode;
}

async function handleRecordCommit(): Promise<void> {
  const result = await recordCommitAssociation(process.cwd());
  if (result.skip) process.stderr.write(`${formatGateSkipMessage(result.skip)}\n`);
  if (result.proof) process.stderr.write(`${result.proof.message}\n`);
}

/**
 * pre-push worker: publish the pushed commits' proofs before git sends the
 * branch. Always exits 0 (one warning line on failure), and exits right away:
 * no drain or sync on the way out, so with proofs off nothing reaches the network.
 */
async function handlePrePush(argv: { remote: string; url?: string }): Promise<void> {
  let stdin = '';
  try {
    if (!process.stdin.isTTY) stdin = fs.readFileSync(0, 'utf8');
  } catch {
    // no stdin: the hook falls back to the current branch
  }
  try {
    const outcome = await publishProofsOnPush({ cwd: process.cwd(), remote: argv.remote, stdin });
    if (outcome.unproven) process.stderr.write(`${outcome.unproven}\n`);
    if (outcome.warning) process.stderr.write(`${outcome.warning}\n`);
    else if (outcome.action === 'published' && outcome.result) process.stderr.write(`har: ${outcome.result.message}\n`);
  } catch {
    // never blocks the push
  }
  process.exit(0);
}

function handleCommitMsg(argv: { file: string }): void {
  const outcome = recordCommitTrailers(process.cwd(), argv.file);
  if (outcome && outcome.status !== 'attested') process.stderr.write(`${outcome.message}\n`);
  process.exitCode = 0;
}

export const hooksCommand = {
  command: 'hooks <subcommand>',
  describe: 'Git commit gate: block commits of unverified change batches',
  builder: (yargs: Argv) =>
    yargs
      .command(
        'install',
        'Install the pre-commit/post-commit gate into this repo (covers all worktrees)',
        (y: Argv) =>
          repoOption(y)
            .option('force', {
              type: 'boolean',
              default: false,
              describe: 'Write hooks even when core.hooksPath points at a managed directory',
            })
            .option('managed', {
              type: 'boolean',
              default: false,
              describe:
                "Add the gate to husky's tracked hooks (.husky/pre-commit, post-commit, commit-msg) " +
                'for every worktree and clone',
            })
            .option('claude', {
              type: 'boolean',
              default: false,
              describe:
                'Install the Claude Code worktree guard instead (blocks Edit/Write in the main checkout, points to /har-wt)',
            }),
        handleInstall,
      )
      .command(
        'uninstall',
        'Remove the har commit gate hooks',
        (y: Argv) =>
          repoOption(y).option('claude', {
            type: 'boolean',
            default: false,
            describe: 'Remove the Claude Code worktree guard instead',
          }),
        handleUninstall,
      )
      .command(
        'status',
        'Show hook installation and gate configuration',
        (y: Argv) => repoOption(y).option('json', { type: 'boolean', default: false }),
        handleStatus,
      )
      .command(
        'check',
        'Pre-commit worker: verify the staged change batch (exit 1 = block)',
        () => {},
        handleCheck,
      )
      .command(
        'commit-msg <file>',
        'commit-msg worker: add Factory Commits trailers (HAR_FACTORY_PROOF=notes+trailers only; never fails)',
        (y: Argv) => y.positional('file', { type: 'string', demandOption: true, describe: 'Commit message file' }),
        (argv) => handleCommitMsg(argv as unknown as { file: string }),
      )
      .command(
        'pre-push <remote> [url]',
        'pre-push worker: publish the proofs of the pushed commits (proofs on only; never blocks the push)',
        (y: Argv) =>
          y
            .positional('remote', { type: 'string', demandOption: true, describe: 'Remote name (or URL) git pushes to' })
            .positional('url', { type: 'string', describe: 'Remote URL' }),
        (argv) => handlePrePush(argv as unknown as { remote: string; url?: string }),
      )
      .command(
        'record-commit',
        'Post-commit worker: associate the new commit with its validation',
        () => {},
        handleRecordCommit,
      )
      .demandCommand(1, 'Specify a subcommand. Try: har hooks install'),
  handler: () => {},
};
