import { spawnSync } from 'child_process';
import * as path from 'path';
import { readManifest, resolveHarnessRoot } from '../harness/manifest';
import { listRegisteredRepos } from './control-registry';
import { getHarPackageVersion } from './package-version';
import { formatUpgradeSlotLines, listOccupiedSlots, type OccupiedSlot } from './upgrade-slots';

export const HAR_PACKAGE = '@osfactory/har';

export interface UpgradePreflight {
  from: string;
  to: string;
  /** Repos with slots still running (warning only). */
  occupied: { repoPath: string; slots: OccupiedSlot[] }[];
  /** The occupied-slot warning, one line each. */
  warningLines: string[];
  /** Repositories whose slot registries were read: this one plus `~/.har/repos.json`. */
  repos: string[];
}

/** The repository `cwd` belongs to (its main checkout), when it has a harness. */
function harnessRepoFor(cwd: string): string | undefined {
  const root = resolveHarnessRoot(cwd);
  return readManifest(root) ? root : undefined;
}

/**
 * Slots an upgrade leaves on the old version's files — a warning, never a
 * blocker. Slot registries are read for this repository and every repository
 * in `~/.har/repos.json`.
 */
export function upgradePreflight(options: { cwd: string; to: string; from?: string }): UpgradePreflight {
  const from = options.from ?? getHarPackageVersion();
  const own = harnessRepoFor(options.cwd);
  const repos = [...new Set([...(own ? [own] : []), ...listRegisteredRepos().map((r) => path.resolve(r))])];
  const occupied = repos
    .map((repoPath) => ({ repoPath, slots: listOccupiedSlots(repoPath) }))
    .filter(({ slots }) => slots.length > 0);
  const warningLines = occupied.flatMap(({ repoPath, slots }) => [
    `${repoPath}:`,
    ...formatUpgradeSlotLines(from, options.to, slots).map((line, i) =>
      i === 0 ? line.replace('HAR upgraded', 'Upgrading HAR') : line,
    ),
  ]);
  return { from, to: options.to, occupied, warningLines, repos };
}

/** The version an npm spec (`latest`, `2.3.0`, `next`) resolves to; the spec itself when npm cannot tell. */
export function resolveTargetVersion(spec: string): string {
  const result = spawnSync('npm', ['view', `${HAR_PACKAGE}@${spec}`, 'version'], { encoding: 'utf8' });
  const version = result.status === 0 ? result.stdout.trim().split('\n').pop()?.trim() : undefined;
  return version || spec;
}

/** `npm install -g @osfactory/har@<spec>`, output streamed; returns npm's exit code. */
export function installHarGlobally(spec: string): number {
  const result = spawnSync('npm', ['install', '-g', `${HAR_PACKAGE}@${spec}`], { stdio: 'inherit' });
  return result.status ?? 1;
}
