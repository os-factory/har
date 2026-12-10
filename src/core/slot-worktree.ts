import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { readHarnessEnv } from '../harness/env';
import { sameGitCheckout } from '../utils/git-checkout';
import { snapshotMemo } from './status-snapshot';

/**
 * How HAR finds the worktree that holds a slot. `status`, the launch preflight
 * and `teardown` all use this, so teardown frees exactly what status reports
 * as occupied (BE-3890). Kept free of status/executor imports: the teardown
 * runtime imports it.
 */

/** git's `rev-parse --show-prefix` for cwd ('' at the repo root), memoized per status snapshot. */
export function gitPrefix(cwd: string): string {
  return snapshotMemo(`git-prefix\0${path.resolve(cwd)}`, () => {
    try {
      return execSync('git rev-parse --show-prefix', {
        cwd,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return '';
    }
  });
}

/** The bash-era worktree name, `~/worktrees/<project>-agent-<N>`. */
export function legacySlotWorktreePath(
  harnessRoot: string,
  agentId: number,
  homeDir: string = os.homedir(),
): string {
  const projectName = readHarnessEnv(harnessRoot).HARNESS_PROJECT_NAME ?? path.basename(harnessRoot);
  return path.join(homeDir, 'worktrees', `${projectName}-agent-${agentId}`);
}

/**
 * A launch-named worktree (`<base>-<sha>-har-agent-<N>-<rand>`) under
 * ~/worktrees that holds this root's `.env.agent.<N>` and belongs to the same
 * git checkout. Finds a slot whose session record is missing.
 */
export function discoverSessionWorktreePath(
  harnessRoot: string,
  agentId: number,
  homeDir: string = os.homedir(),
): string | undefined {
  const worktreesRoot = path.join(homeDir, 'worktrees');
  if (!fs.existsSync(worktreesRoot)) return undefined;

  const suffix = `-har-agent-${agentId}-`;
  const relPrefix = gitPrefix(harnessRoot);
  const matches = fs
    .readdirSync(worktreesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.includes(suffix))
    .map((entry) => path.join(worktreesRoot, entry.name))
    .filter(
      (candidate) =>
        fs.existsSync(path.join(candidate, relPrefix, `.env.agent.${agentId}`)) &&
        sameGitCheckout(harnessRoot, candidate),
    );

  return matches.sort()[0];
}

/**
 * The slot's worktree: the recorded one when it still exists, else the legacy
 * name, else a discovered launch-named worktree.
 */
export function resolveSlotWorktreePath(
  harnessRoot: string,
  agentId: number,
  recordedWorktreePath: string | undefined,
  homeDir: string = os.homedir(),
): string | undefined {
  if (recordedWorktreePath && fs.existsSync(recordedWorktreePath)) return recordedWorktreePath;
  const legacy = legacySlotWorktreePath(harnessRoot, agentId, homeDir);
  if (fs.existsSync(legacy)) return legacy;
  return discoverSessionWorktreePath(harnessRoot, agentId, homeDir);
}
