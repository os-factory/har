import * as path from 'path';
import type { Argv } from 'yargs';
import { getHarPackageVersion } from '../../core/package-version';
import { HAR_PACKAGE, installHarGlobally, resolveTargetVersion, upgradePreflight } from '../../core/upgrade';
import { error, info, success, warn } from '../../utils/logging';
import { finishCommand } from '../finish-command';

export interface UpgradeArgv {
  /** npm version or dist-tag (`version` is reserved by yargs). */
  target?: string;
  repo: string;
  dryRun: boolean;
}

/** Preflight, then `npm install -g`. Returns the exit code. */
export async function handleUpgrade(argv: UpgradeArgv): Promise<number> {
  const spec = argv.target ?? 'latest';
  const to = resolveTargetVersion(spec);
  if (to === getHarPackageVersion()) {
    info(`${HAR_PACKAGE} ${to} is already installed (${spec}). Nothing to do.`);
    return 0;
  }
  const preflight = upgradePreflight({ cwd: path.resolve(argv.repo), to });
  info(`har upgrade: ${preflight.from} → ${preflight.to} (${HAR_PACKAGE}@${spec})`);
  // A warning only: the upgrade goes ahead.
  for (const line of preflight.warningLines) warn(line);
  if (preflight.warningLines.length === 0) {
    info(`No slot running in ${preflight.repos.length} known repositor${preflight.repos.length === 1 ? 'y' : 'ies'}.`);
  }

  if (argv.dryRun) {
    info('--dry-run: nothing installed.');
    return 0;
  }
  const code = installHarGlobally(spec);
  if (code !== 0) {
    error(`npm install -g ${HAR_PACKAGE}@${spec} failed (exit ${code}).`);
    return code;
  }
  success(`Installed ${HAR_PACKAGE}@${preflight.to}.`);
  // The package is upgraded machine-wide; each repository's .har/ is not.
  info('next: har env maintain — run it in each repository with a .har/ harness to pick up template changes:');
  for (const repo of preflight.repos) info(`  ${repo}`);
  return 0;
}

export const upgradeCommand = {
  command: 'upgrade [target]',
  describe: 'Upgrade the globally installed har (npm install -g), warning about slots still running',
  builder: (y: Argv) =>
    y
      .positional('target', { type: 'string', describe: 'npm version or dist-tag (default: latest)' })
      .option('repo', { type: 'string', default: '.', describe: 'Repository to check besides ~/.har/repos.json' })
      .option('dry-run', { type: 'boolean', default: false, describe: 'Print the warning only; install nothing' }),
  handler: async (argv: unknown) => finishCommand(await handleUpgrade(argv as UpgradeArgv)),
};
