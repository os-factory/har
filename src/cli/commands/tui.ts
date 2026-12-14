import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { Argv } from 'yargs';
import { scopeForPath, type DashboardScope } from '../../core/dashboard';
import { getHarPackageVersion } from '../../core/package-version';
import { error } from '../../utils/logging';
import { finishCommand } from '../finish-command';
import type { RunTuiOptions } from '../tui/index';

export interface TuiArgv {
  path?: string;
}

/** Why `har tui` cannot draw here, or undefined when it can. */
export function tuiUnavailable(
  stream: { isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (stream.isTTY && env.TERM !== 'dumb') return undefined;
  return 'har tui needs an interactive terminal. For scripts use: har env status --json';
}

/**
 * Where the `har tui` bundle is: next to the CLI bundle (`dist/`), or under
 * `dist/` of the checkout when the CLI runs from source (`npm run dev`).
 */
export function tuiBundleDir(here: string = __dirname): string | undefined {
  for (const dir of [here, path.resolve(here, '..', '..', 'dist'), path.resolve(here, '..', '..', '..', 'dist')]) {
    if (fs.existsSync(path.join(dir, 'tui.mjs')) && fs.existsSync(path.join(dir, 'tui-collector.js'))) return dir;
  }
  return undefined;
}

/**
 * What `har tui [path]` opens on: the whole computer without a path (the
 * project the shell is in listed first), else the project or folder named.
 */
export function tuiStart(target: string | undefined, cwd: string): { scope: DashboardScope; first: string[] } | { error: string } {
  if (target !== undefined) {
    const scope = scopeForPath(path.resolve(cwd, target));
    return 'error' in scope ? scope : { scope, first: [] };
  }
  const here = scopeForPath(cwd);
  return { scope: { kind: 'all' }, first: !('error' in here) && here.kind === 'project' ? [here.repoPath] : [] };
}

export async function handleTui(argv: TuiArgv): Promise<void> {
  const start = tuiStart(argv.path, process.cwd());
  if ('error' in start) {
    error(start.error);
    return finishCommand(1);
  }
  const unavailable = tuiUnavailable();
  if (unavailable) {
    error(unavailable);
    return finishCommand(1);
  }
  const dir = tuiBundleDir();
  if (!dir) {
    error('har tui is not built (dist/tui.mjs). Run: npm run build');
    return finishCommand(1);
  }
  // import() of the ESM bundle: the CommonJS CLI cannot require() it.
  const tui = (await import(pathToFileURL(path.join(dir, 'tui.mjs')).href)) as {
    runTui: (options: RunTuiOptions) => Promise<void>;
  };
  await tui.runTui({
    version: getHarPackageVersion(),
    scope: start.scope,
    first: start.first,
    collectorPath: path.join(dir, 'tui-collector.js'),
    cliEntry: process.argv[1] ?? path.join(dir, 'index.js'),
  });
}

export const tuiCommand = {
  command: 'tui [path]',
  describe: 'Terminal UI over every HAR project on this computer: slots, work, runs, health, cost',
  builder: (y: Argv) =>
    y.positional('path', {
      type: 'string',
      describe: 'Open on this project, or on the projects under this folder (default: all projects)',
    }),
  handler: (argv: TuiArgv) => handleTui(argv),
};
