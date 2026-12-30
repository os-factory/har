import * as path from 'path';
import inquirer from 'inquirer';
import type { Argv } from 'yargs';
import { getControlApiUrl, isControlEnabled } from '../../core/control-config';
import { handleHqConnect } from './kerno';
import { CONTROL_REMOVAL_NOTICE } from '../../core/control-removal';
import { inspectControlUpReadiness } from '../../core/control-port';
import {
  discoverHarRepos,
  syncRepoWithControl,
  syncReposWithControl,
} from '../../core/control-sync';
import {
  readSyncSelection,
  resolveSyncSelection,
  writeSyncSelection,
  includeInSyncSelection,
  getSyncSelectionPath,
} from '../../core/control-sync-selection';
import {
  CONTROL_OTLP_GRPC_PORT_ENV,
  controlContainerOtlpGrpcHostPort,
  controlOtlpEndpoints,
  startMissionControl,
  stopMissionControl,
  syncReposAfterControlStart,
  upgradeStaleMissionControl,
  newerControlImageHint,
} from '../../core/control-lifecycle';
import {
  confirmUnregister,
  listUnregisterWorktreeCandidates,
  unregisterRepoWithControl,
} from '../../core/control-unregister';
import {
  confirmControlReset,
  resetMissionControlFromCli,
} from '../../core/control-reset';
import { error, header, info, success, warn } from '../../utils/logging';
import {
  isRepoPortalSyncEnabled,
  listRegisteredRepos,
  recordRepoForControlSync,
  setRepoPortalSync,
} from '../../core/control-registry';
import { finishCommand, finishWithError } from '../finish-command';
import { checkUsageOptions, handleCheckUsage } from './control-check-usage';
import { refreshAgentRouteAndReport } from './telemetry-destination';

export const controlCommand = {
  command: 'control <subcommand>',
  describe: 'Mission Control dashboard (local; removed in HAR 3.0)',
  builder: (yargs: Argv) => {
    const chain = yargs
      .command(
        'up',
        'Start Mission Control (single Docker container, SQLite)',
        (y: Argv) =>
          y
            .option('detach', { alias: 'd', type: 'boolean', default: true })
            .option('build', {
              type: 'boolean',
              default: false,
              describe: 'Build Mission Control locally instead of pulling from Docker Hub',
            }),
        handleUp,
      )
      .command(
        'down',
        'Stop Mission Control',
        () => {},
        handleDown,
      )
      .command(
        'register',
        'Register a repository with Mission Control and sync runs + slots',
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('api-url', { type: 'string', describe: 'Control API URL' })
            .option('dry-run', { type: 'boolean', default: false })
            .option('force', {
              type: 'boolean',
              default: false,
              describe: 'Re-register even if previously unregistered',
            })
            .option('portal', {
              type: 'boolean',
              describe:
                'Send this repo to Kerno when Kerno is a destination (har kerno connect). Use --no-portal to keep it local-only.',
            }),
        handleRegister,
      )
      .command(
        'unregister',
        'Remove a repository from Mission Control (optionally delete session worktrees)',
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('api-url', { type: 'string', describe: 'Control API URL' })
            .option('dry-run', { type: 'boolean', default: false })
            .option('yes', {
              alias: 'y',
              type: 'boolean',
              default: false,
              describe: 'Skip confirmation prompts',
            })
            .option('delete-worktrees', {
              type: 'boolean',
              default: false,
              describe: 'Delete session worktrees for this repo (prompted interactively when omitted)',
            })
            .option('json', { type: 'boolean', default: false }),
        handleUnregister,
      )
      .command(
        'sync',
        'Register repositories and sync slot status to Mission Control',
        (y: Argv) =>
          y
            .option('select', {
              type: 'boolean',
              default: false,
              describe: 'Choose which repositories to sync (interactive)',
            })
            .option('api-url', { type: 'string', describe: 'Control API URL' })
            .option('dry-run', { type: 'boolean', default: false })
            .option('json', { type: 'boolean', default: false })
            // Removed in 2.0; kept hidden only to fail with a pointer instead of a generic unknown-flag error.
            .option('cloud', { type: 'boolean', hidden: true }),
        handleSync,
      )
      .command(
        'check-usage',
        'Check the usage invariants over what Mission Control holds (read-only)',
        checkUsageOptions,
        (argv) =>
          handleCheckUsage({
            repo: argv.repo as string | undefined,
            apiUrl: argv.apiUrl as string | undefined,
            json: argv.json as boolean,
            limit: argv.limit as number,
          }),
      )
      .command(
        'login',
        'Deprecated alias for har kerno connect',
        (y: Argv) =>
          y
            .option('portal', {
              type: 'string',
              describe: 'Portal base URL (or HAR_PORTAL_URL)',
            })
            .option('api-key', {
              type: 'string',
              describe: 'Store this ingest token directly instead of browser login',
            })
            .option('repo', {
              type: 'string',
              array: true,
              describe: 'Repository to send to Kerno (with --scope); see har kerno connect',
            }),
        (argv) =>
          handleHqConnect({
            portal: argv.portal as string | undefined,
            apiKey: argv.apiKey as string | undefined,
            ...(argv.repo ? { repo: argv.repo as string[] } : {}),
            deprecated: true,
          }),
      )
      .command(
        'reset',
        'Clear all Mission Control data and optionally scrub local .har history',
        (y: Argv) =>
          y
            .option('api-url', { type: 'string', describe: 'Control API URL' })
            .option('yes', {
              alias: 'y',
              type: 'boolean',
              default: false,
              describe: 'Skip confirmation prompt',
            })
            .option('no-scrub-local', {
              type: 'boolean',
              default: false,
              describe: 'Keep local .har/{runs,validations,state,slots} directories',
            })
            .option('keep-registry', {
              type: 'boolean',
              default: false,
              describe: 'Keep ~/.har/repos.json entries (default clears them)',
            })
            .option('dry-run', { type: 'boolean', default: false })
            .option('json', { type: 'boolean', default: false }),
        handleReset,
      )
      .command(
        'trajectory [state]',
        'Forward agent prompts, tool arguments and tool results to the hosted portal (off by default)',
        (y: Argv) =>
          y
            .positional('state', {
              type: 'string',
              choices: ['on', 'off'] as const,
              describe: 'Omit to print the current setting',
            }),
        handleTrajectory,
      );
    return chain.demandCommand(
      1,
      'Please specify a subcommand: up, down, register, unregister, sync, check-usage, login, reset, trajectory',
    );
  },
  handler: () => {},
};

async function handleUp(argv: { detach: boolean; build: boolean }): Promise<void> {
  header('har control up');
  warn(CONTROL_REMOVAL_NOTICE);
  const readiness = inspectControlUpReadiness(process.cwd());
  for (const message of readiness.warnings) {
    warn(message);
  }
  if (readiness.controlAlreadyRunning) {
    success(`Mission Control is already running at ${getControlApiUrl()}`);
    printOtlpEndpoints(getControlApiUrl(), controlContainerOtlpGrpcHostPort());
    if (!isControlEnabled()) return;
    info('Syncing repositories with Mission Control...');
    const { synced, failed, apiReady } = await syncReposAfterControlStart(process.cwd());
    if (!apiReady) {
      warn('Mission Control API did not become ready — run har control sync later');
      return;
    }
    if (synced > 0) {
      success(`Synced ${synced} ${synced === 1 ? 'repository' : 'repositories'} with Mission Control`);
    }
    if (failed > 0) {
      warn(`${failed} ${failed === 1 ? 'repository' : 'repositories'} could not be synced`);
    }
    return;
  }
  const { code, apiUrl, imageRef, reason, otlpGrpc } = await startMissionControl({
    detach: argv.detach,
    build: argv.build,
  });
  if (code !== 0) {
    if (reason) {
      warn(`Mission Control not started: ${reason}`);
    } else if (!argv.build) {
      warn(
        `Could not pull ${imageRef}. For local development use har control up --build, or publish the matching image.`,
      );
    }
    return finishCommand(code);
  }
  success(`Mission Control running at ${apiUrl} (${imageRef})`);
  // Agent traces that went straight to a destination now go through Mission Control.
  refreshAgentRouteAndReport();
  if (otlpGrpc?.hint) warn(`OTLP/gRPC: ${otlpGrpc.hint}`);
  printOtlpEndpoints(apiUrl, otlpGrpc?.hostPort ?? null);

  if (!isControlEnabled()) return;

  info('Syncing repositories with Mission Control...');
  const { synced, failed, apiReady } = await syncReposAfterControlStart(process.cwd());
  if (!apiReady) {
    warn('Mission Control API did not become ready — run har control sync later');
    return;
  }
  if (synced > 0) {
    success(`Synced ${synced} ${synced === 1 ? 'repository' : 'repositories'} with Mission Control`);
  }
  if (failed > 0) {
    warn(`${failed} ${failed === 1 ? 'repository' : 'repositories'} could not be synced`);
  }
}

function printOtlpEndpoints(apiUrl: string, otlpGrpcHostPort: number | null): void {
  const endpoints = controlOtlpEndpoints(apiUrl, otlpGrpcHostPort);
  info(`OTLP/HTTP: ${endpoints.http}`);
  info(
    endpoints.grpc
      ? `OTLP/gRPC: ${endpoints.grpc}`
      : `OTLP/gRPC: not published (${CONTROL_OTLP_GRPC_PORT_ENV} picks the host port; har control down, then up, to apply)`,
  );
}

async function handleDown(): Promise<void> {
  header('har control down');
  const code = stopMissionControl();
  refreshAgentRouteAndReport();
  return finishCommand(code);
}

async function handleRegister(argv: {
  repo: string;
  apiUrl?: string;
  dryRun: boolean;
  force: boolean;
  portal?: boolean;
}): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  header('har control register');
  info(`Repository: ${repoPath}`);

  try {
    if (!argv.dryRun) {
      recordRepoForControlSync(repoPath);
      if (includeInSyncSelection(repoPath)) {
        info(`Added to the saved sync selection (${getSyncSelectionPath()})`);
      }
      // Only persist when the user passed --portal / --no-portal (undefined = leave as-is).
      if (argv.portal !== undefined) {
        setRepoPortalSync(repoPath, argv.portal);
      }
    }
    // Explicit register always clears a prior unregister blocklist entry.
    await syncRepoWithControl({
      repoPath,
      apiUrl: argv.apiUrl,
      dryRun: argv.dryRun,
      force: true,
    });
    if (argv.dryRun) {
      info('Dry run — no API call made');
    } else {
      success('Registered and synced with Mission Control');
      if (!isRepoPortalSyncEnabled(repoPath)) {
        info('Local-only — nothing is sent to Kerno');
      }
    }
  } catch (err: unknown) {
    return finishWithError(err);
  }
}

async function handleReset(argv: {
  apiUrl?: string;
  yes: boolean;
  noScrubLocal: boolean;
  keepRegistry: boolean;
  dryRun: boolean;
  json: boolean;
}): Promise<void> {
  try {
    const repoCount = listRegisteredRepos().length;
    if (!argv.yes && !argv.dryRun) {
      const proceed = await confirmControlReset({ yes: false, repoCount });
      if (!proceed) {
        error('Aborted — Mission Control left unchanged.');
        return finishCommand(2);
      }
    }

    const result = await resetMissionControlFromCli({
      apiUrl: argv.apiUrl,
      dryRun: argv.dryRun,
      scrubLocalHarness: !argv.noScrubLocal,
      clearRegistry: !argv.keepRegistry,
    });

    if (argv.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      return;
    }

    header('har control reset');
    if (argv.dryRun) {
      info(
        `Dry run — would clear Mission Control for ${result.repoPaths.length} repositor${
          result.repoPaths.length === 1 ? 'y' : 'ies'
        }`,
      );
      if (result.scrubLocalHarness) {
        info(`Would scrub ${result.scrubbed.length} local .har director${result.scrubbed.length === 1 ? 'y' : 'ies'}`);
      }
      if (result.clearRegistry) {
        info('Would clear local sync registry (~/.har/repos.json)');
      }
      return;
    }

    if (result.apiUnreachable) {
      warn('Mission Control API unreachable — dashboard DB not cleared');
    } else {
      success(
        `Cleared ${result.repositoriesDeleted} repositor${
          result.repositoriesDeleted === 1 ? 'y' : 'ies'
        } from Mission Control`,
      );
      if (result.unregisteredCleared > 0) {
        success(`Cleared ${result.unregisteredCleared} unregister blocklist entr${result.unregisteredCleared === 1 ? 'y' : 'ies'}`);
      }
    }

    if (result.scrubLocalHarness) {
      const deleted = result.scrubbed.filter((row) => row.deleted).length;
      const failed = result.scrubbed.filter((row) => !row.deleted && row.error);
      success(`Scrubbed ${deleted} local .har director${deleted === 1 ? 'y' : 'ies'}`);
      for (const failure of failed) {
        warn(`Failed to delete ${failure.path}: ${failure.error}`);
      }
    }

    if (result.registryCleared) {
      success('Cleared local sync registry (~/.har/repos.json)');
    } else if (result.clearRegistry) {
      info('Local sync registry was already empty');
    }

    info('Re-register with: har control register --repo <path>');
  } catch (err: unknown) {
    if (argv.json) {
      process.stdout.write(
        JSON.stringify({ ok: false, error: (err as Error).message }, null, 2) + '\n',
      );
      return finishCommand(1);
    }
    return finishWithError(err);
  }
}

async function handleUnregister(argv: {
  repo: string;
  apiUrl?: string;
  dryRun: boolean;
  yes: boolean;
  deleteWorktrees: boolean;
  json: boolean;
}): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  const worktrees = listUnregisterWorktreeCandidates(repoPath);

  try {
    let deleteWorktrees = argv.deleteWorktrees;
    if (!argv.yes && !argv.dryRun) {
      const confirmation = await confirmUnregister({ yes: false, worktrees });
      if (!confirmation.proceed) {
        error('Aborted — repository left registered.');
        return finishCommand(2);
      }
      // Explicit flag wins; otherwise use the interactive answer.
      deleteWorktrees = argv.deleteWorktrees || confirmation.deleteWorktrees;
    } else if (argv.yes && !argv.deleteWorktrees && worktrees.some((w) => w.exists)) {
      // --yes without --delete-worktrees keeps worktrees (safe default).
      deleteWorktrees = false;
    }

    const result = await unregisterRepoWithControl({
      repoPath,
      apiUrl: argv.apiUrl,
      dryRun: argv.dryRun,
      deleteWorktrees,
    });

    if (argv.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      return;
    }

    header('har control unregister');
    info(`Repository: ${result.path}`);
    if (argv.dryRun) {
      info('Dry run — no changes made');
      if (worktrees.filter((w) => w.exists).length > 0) {
        info(
          `Would propose deleting ${worktrees.filter((w) => w.exists).length} session worktree(s)`,
        );
      }
      return;
    }

    if (result.apiUnreachable) {
      warn('Mission Control API unreachable — removed from local registry only');
    } else if (result.id) {
      success('Removed from Mission Control');
    } else {
      info('Repository was not present in Mission Control');
    }
    if (result.removedFromRegistry) {
      success('Removed from local sync registry (~/.har/repos.json)');
    }
    if (result.deleteWorktrees) {
      const deleted = result.worktrees.filter((w) => w.deleted).length;
      const failed = result.worktrees.filter((w) => !w.deleted && w.error);
      success(`Deleted ${deleted} session worktree(s)`);
      for (const failure of failed) {
        warn(`Failed to delete ${failure.path}: ${failure.error}`);
      }
    } else if (result.worktrees.length > 0) {
      info(
        `Left ${result.worktrees.length} session worktree(s) on disk (rerun with --delete-worktrees to remove)`,
      );
    }
  } catch (err: unknown) {
    if (argv.json) {
      process.stdout.write(
        JSON.stringify({ ok: false, error: (err as Error).message }, null, 2) + '\n',
      );
      return finishCommand(1);
    }
    return finishWithError(err);
  }
}

export const CONTROL_SYNC_CLOUD_REMOVED =
  'har control sync --cloud was removed in 2.0: send to a hosted receiver with har kerno connect or har telemetry destination add.';

async function handleSync(argv: {
  select: boolean;
  apiUrl?: string;
  dryRun: boolean;
  json: boolean;
  cloud?: boolean;
}): Promise<void> {
  if (argv.cloud) {
    error(CONTROL_SYNC_CLOUD_REMOVED);
    return finishCommand(1);
  }
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  // Disabled: no container is upgraded and nothing is sent to the default
  // Mission Control, which may belong to another install on this machine.
  if (!argv.apiUrl && !isControlEnabled()) {
    if (argv.json) {
      process.stdout.write(
        JSON.stringify({ ok: true, disabled: true, synced: 0, failed: 0, results: [] }, null, 2) + '\n',
      );
    } else {
      info('Mission Control is disabled (HAR_CONTROL_DISABLED=true); nothing to sync.');
    }
    return;
  }
  if (!argv.apiUrl && !argv.dryRun) {
    const upgrade = await upgradeStaleMissionControl();
    if (upgrade.upgraded && !argv.json) {
      if (upgrade.code === 0) {
        info(`Upgraded Mission Control from ${upgrade.from} to ${upgrade.to}`);
      } else {
        warn(`Could not upgrade Mission Control from ${upgrade.from} to ${upgrade.to}; run har control up`);
      }
    } else if (!upgrade.upgraded && upgrade.newer && !argv.json) {
      info(newerControlImageHint(upgrade.newer.running, upgrade.newer.expected));
    }
  }
  const discovered = await discoverHarRepos({ apiUrl: argv.apiUrl, cwd: process.cwd() });

  if (argv.select && !isTTY) {
    error('--select needs an interactive terminal.');
    return finishCommand(1);
  }

  if (discovered.length === 0) {
    if (argv.json) {
      process.stdout.write(JSON.stringify({ ok: true, synced: 0, failed: 0, results: [] }, null, 2) + '\n');
    } else {
      header('har control sync');
      info('No repositories are registered with Mission Control.');
      info('Register one with: har control register --repo <path>');
    }
    return;
  }

  const resolution = resolveSyncSelection({
    discovered,
    stored: readSyncSelection(),
    forceSelect: argv.select,
    isTTY,
  });

  let repoPaths = resolution.toSync;
  if (resolution.needsPrompt) {
    info('Only repositories registered with Mission Control are listed.');
    info('Missing one? Register it with: har control register --repo <path>');
    const defaults = new Set(resolution.promptDefaults);
    const { selection } = await inquirer.prompt<{ selection: string[] }>([
      {
        type: 'checkbox',
        name: 'selection',
        message: 'Select repositories to sync',
        choices: discovered.map((repoPath) => ({
          name: repoPath,
          value: repoPath,
          checked: defaults.has(repoPath),
        })),
      },
    ]);
    writeSyncSelection(selection);
    repoPaths = selection;
  }

  if (repoPaths.length === 0) {
    if (argv.json) {
      process.stdout.write(JSON.stringify({ ok: true, results: [] }, null, 2) + '\n');
    } else {
      header('har control sync');
      info('No repositories selected to sync.');
    }
    return;
  }

  if (!argv.json) {
    header('har control sync');
  }

  const { synced, failed, incomplete, results } = await syncReposWithControl({
    repoPaths,
    apiUrl: argv.apiUrl,
    dryRun: argv.dryRun,
  });

  if (argv.json) {
    process.stdout.write(
      JSON.stringify({ ok: failed === 0, synced, failed, incomplete, results }, null, 2) + '\n',
    );
    if (failed > 0) return finishCommand(1);
    return;
  }

  for (const result of results) {
    if (!result.ok) {
      warn(`Failed ${result.repoPath}: ${result.error}`);
    } else if (result.warnings && result.warnings.length > 0) {
      warn(`Synced ${result.repoPath} — incomplete`);
    } else {
      success(`Synced ${result.repoPath}`);
    }
  }
  if (synced > incomplete) {
    const complete = synced - incomplete;
    success(`Synced ${complete} ${complete === 1 ? 'repository' : 'repositories'}`);
  }
  if (incomplete > 0) {
    warn(
      `${incomplete} ${incomplete === 1 ? 'repository' : 'repositories'} synced with incomplete telemetry — see the warnings above`,
    );
  }
  if (failed > 0) {
    warn(`${failed} ${failed === 1 ? 'repository' : 'repositories'} could not be synced`);
    return finishCommand(1);
  }
}

/**
 * 1.x switch for forwarding the trajectory to Kerno. In 2.0 Kerno receives
 * each repository at the scope chosen for it, so this only points there.
 */
async function handleTrajectory(argv: { state?: string }): Promise<void> {
  header('har control trajectory');
  info('HAR 2.0 sends to Kerno per repository, at the scope you choose (off, usage, outline, full).');
  info('  see what is sent:        har kerno status');
  if (argv.state === 'on') info('  send the full trajectory: har kerno repos add <repo> --scope full --content raw');
  else if (argv.state === 'off') info('  keep the text local:     har kerno repos add <repo> --scope outline');
  else info('  change a repository:     har kerno repos add <repo> --scope <off|usage|outline|full>');
}
