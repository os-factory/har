import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { getHarPackageVersion } from '../core/package-version';
import { readManifest } from '../harness/manifest';
import type { RunTuiOptions } from './tui/index';

/** Why `--watch` cannot draw here, or undefined when it can. */
export function watchUnavailable(
  stream: { isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (stream.isTTY && env.TERM !== 'dumb') return undefined;
  return '--watch needs an interactive terminal. For scripts use: har env status --json';
}

/**
 * Where the dashboard bundle is: next to the CLI bundle (`dist/`), or under
 * `dist/` of the checkout when the CLI runs from source (`npm run dev`).
 */
export function dashboardBundleDir(here: string = __dirname): string | undefined {
  for (const dir of [here, path.resolve(here, '..', '..', 'dist')]) {
    if (fs.existsSync(path.join(dir, 'tui.mjs')) && fs.existsSync(path.join(dir, 'tui-collector.js'))) return dir;
  }
  return undefined;
}

function isHarProject(repoPath: string): boolean {
  try {
    return readManifest(repoPath) !== null;
  } catch {
    return false;
  }
}

/** The dashboard: every HAR project, slots, work, runs, health and cost, until q. */
export async function watchStatus(repoPath: string): Promise<void> {
  const dir = dashboardBundleDir();
  if (!dir) throw new Error('The dashboard is not built (dist/tui.mjs). Run: npm run build');
  // import() of the ESM bundle: the CommonJS CLI cannot require() it.
  const tui = (await import(pathToFileURL(path.join(dir, 'tui.mjs')).href)) as {
    runTui: (options: RunTuiOptions) => Promise<void>;
  };
  const inProject = isHarProject(repoPath);
  await tui.runTui({
    version: getHarPackageVersion(),
    repoPath: inProject ? repoPath : undefined,
    allProjects: !inProject,
    tab: inProject ? 'slots' : 'now',
    collectorPath: path.join(dir, 'tui-collector.js'),
    cliEntry: process.argv[1] ?? path.join(dir, 'index.js'),
  });
}
