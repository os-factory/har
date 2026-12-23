import * as path from 'path';
import { readHarnessEnv } from '../harness/env';
import { getHarnessDir, readManifest, resolveHarnessRoot } from '../harness/manifest';
import { composeProject, stopSharedServices, type ExecFn } from '../runtime';
import { canonicalizeControlRepoPath } from './control-repo-path';
import { listRegisteredRepos } from './control-registry';
import { collectEnvironmentStatus } from './slot-status';

/** A slot that may be using the shared services. */
export interface SharedServicesHolder {
  harnessRoot: string;
  agentId: number;
  branch?: string;
}

export type StopServicesResult =
  /** `HARNESS_INFRA_SERVICES` is empty and there is no shared pm2 config. */
  | { status: 'none'; project: string }
  /** Slots still hold the services: nothing was stopped. */
  | { status: 'in-use'; project: string; holders: SharedServicesHolder[] }
  | { status: 'stopped'; project: string; volumesRemoved: boolean }
  | { status: 'failed'; project: string; error: string };

/**
 * The harnesses that share `project`'s containers: this one, plus any other
 * registered checkout with the same HARNESS_PROJECT_NAME (a second clone). Each
 * checkout records only its own slots, so one alone cannot tell the services
 * are free.
 */
function harnessesSharing(harnessRoot: string, project: string): string[] {
  const roots = new Set([path.resolve(harnessRoot)]);
  const nested = path.relative(canonicalizeControlRepoPath(harnessRoot), path.resolve(harnessRoot));
  for (const repo of listRegisteredRepos()) {
    for (const root of new Set([repo, nested.startsWith('..') ? repo : path.join(repo, nested)])) {
      if (readManifest(root) && composeProject(readHarnessEnv(root)) === project) roots.add(path.resolve(root));
    }
  }
  return [...roots];
}

/**
 * `har env stop-services`: stop the containers (and shared pm2 apps) a repo's
 * slots share. Teardown never does it, because one slot cannot know who else
 * uses them; this is the explicit step, and it refuses while any slot is held.
 */
export function stopServices(options: { repoPath: string; volumes?: boolean; exec?: ExecFn }): StopServicesResult {
  const harnessRoot = resolveHarnessRoot(options.repoPath);
  const env = readHarnessEnv(harnessRoot);
  const project = composeProject(env);
  const holders = harnessesSharing(harnessRoot, project).flatMap((root) =>
    collectEnvironmentStatus(root)
      .slots.filter((slot) => slot.active || slot.worktreePath)
      .map((slot) => ({ harnessRoot: root, agentId: slot.agentId, ...(slot.branch ? { branch: slot.branch } : {}) })),
  );
  if (holders.length > 0) return { status: 'in-use', project, holders };
  const stopped = stopSharedServices({
    env,
    harnessDir: getHarnessDir(harnessRoot),
    volumes: options.volumes,
    exec: options.exec,
  });
  if (!stopped.found) return { status: 'none', project };
  if (stopped.error) return { status: 'failed', project, error: stopped.error };
  return { status: 'stopped', project, volumesRemoved: options.volumes === true };
}
