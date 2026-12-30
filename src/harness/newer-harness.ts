import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { checkoutRoot } from '../utils/git-checkout';
import { getHarnessDir, getManifestPath } from './manifest';

/** The file a HAR 3 harness has in place of `manifest.json` and `stages.json`. */
export const HAR3_CONFIG_FILE = 'config.json';

/**
 * Whether `dir` itself holds a HAR 3 harness: `.har/config.json` and neither
 * 2.x file. With a 2.x file beside it, this version can read the harness.
 */
export function isNewerHarness(dir: string): boolean {
  const harnessDir = getHarnessDir(dir);
  return (
    fs.existsSync(path.join(harnessDir, HAR3_CONFIG_FILE)) &&
    !fs.existsSync(getManifestPath(dir)) &&
    !fs.existsSync(path.join(harnessDir, 'stages.json'))
  );
}

/**
 * The HAR 3 harness that covers `inputPath`, if any: the nearest directory at
 * or above it with a harness decides. The search stops at the checkout root,
 * and never reads `~/.har`, which holds this machine's settings.
 */
export function findNewerHarness(inputPath: string): string | undefined {
  const start = path.resolve(inputPath);
  const top = checkoutRoot(start) ?? start;
  const home = path.resolve(os.homedir());
  for (let current = start; ; current = path.dirname(current)) {
    if (current !== home) {
      if (isNewerHarness(current)) return current;
      if (fs.existsSync(getManifestPath(current)) || fs.existsSync(path.join(getHarnessDir(current), 'stages.json'))) {
        return undefined;
      }
    }
    if (current === top || current === path.dirname(current)) return undefined;
  }
}

export function newerHarnessMessage(harnessRoot: string, version: string): string {
  return (
    'This harness needs HAR 3, run har upgrade.\n' +
    `  ${path.join(getHarnessDir(harnessRoot), HAR3_CONFIG_FILE)} is a HAR 3 file, and this is HAR ${version}. Nothing was changed.`
  );
}
