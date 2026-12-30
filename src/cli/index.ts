import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { getHarPackageVersion } from '../core/package-version';
import { assertSupportedHarness } from '../core/harness';
import { commandPathFromArgs, initErrorReporting } from '../core/error-reporting';
import { syncDirtyRepos } from '../core/sync-context';
import { drainDueIngestQueues } from '../core/ingest-queue';
import { agentsCommand } from './commands/agents';
import { envCommand } from './commands/env';
import { controlCommand } from './commands/control';
import { errorReportingCommand } from './commands/error-reporting';
import { hqAliasCommand, kernoCommand } from './commands/kerno';
import { hooksCommand } from './commands/hooks';
import { mcpCommand } from './commands/mcp';
import { onboardCommand } from './commands/onboard';
import { lineCommand } from './commands/line';
import { pluginCommand } from './commands/plugin';
import { proofCommand } from './commands/proof';
import { preferencesCommand } from './commands/preferences';
import { telemetryCommand } from './commands/telemetry';
import { worktreeCommand } from './commands/worktree';
import { tuiCommand } from './commands/tui';
import { upgradeCommand } from './commands/upgrade';
import { finishWithError } from './finish-command';
import { HAR_ROOT_EPILOG } from './help-text';
import { runHqUpgradeMigration } from '../core/hq-upgrade';

/**
 * Commands that read or write a repository's harness. `har hooks` is not one:
 * git runs its workers, and the commit gate answers for itself.
 */
const HARNESS_COMMANDS = new Set(['onboard', 'env', 'plugin', 'pipeline', 'line', 'agents']);

export async function refuseNewerHarness(argv: { _: Array<string | number>; repo?: unknown }): Promise<void> {
  if (!HARNESS_COMMANDS.has(String(argv._[0])) || typeof argv.repo !== 'string') return;
  try {
    assertSupportedHarness(argv.repo);
  } catch (err: unknown) {
    await finishWithError(err);
  }
}

export async function runCli(): Promise<void> {
  const args = hideBin(process.argv);
  const command = commandPathFromArgs(args);
  // `har onboard` and `har env maintain` ask about crash reports themselves, last;
  // when they do not ask (--yes, no terminal), their summary carries the notice.
  const asksItself = command === 'onboard' || command === 'env maintain';
  initErrorReporting({ surface: command === 'mcp' ? 'mcp' : 'cli', command, notice: !asksItself });
  // 1.x → 2.0: keep sending to the hosted receiver a connected machine used (once).
  runHqUpgradeMigration();
  await yargs(args)
    .scriptName('har')
    .usage('$0 <command> [options]')
    .middleware(refuseNewerHarness)
    .command(onboardCommand)
    .command(envCommand)
    .command(agentsCommand)
    .command(controlCommand)
    .command(kernoCommand)
    .command(hqAliasCommand)
    .command(hooksCommand)
    .command(mcpCommand)
    .command(pluginCommand)
    .command(lineCommand)
    .command(proofCommand)
    .command(preferencesCommand)
    .command(telemetryCommand)
    .command(worktreeCommand)
    .command(tuiCommand)
    .command(upgradeCommand)
    .command(errorReportingCommand)
    .demandCommand(1, 'Please specify a command. Try: har onboard   or   har env --help')
    .epilog(HAR_ROOT_EPILOG)
    .strict()
    .help()
    .version(getHarPackageVersion())
    .parse();

  await syncDirtyRepos();
  // Records, proofs and evidence a receiver missed earlier: retried on every command (bounded).
  await drainDueIngestQueues();
}
