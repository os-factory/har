/**
 * Worker thread behind the dashboard. Reading a project's status runs git in
 * every slot (about 300 ms a project), so the UI thread would freeze for
 * seconds with many projects. This thread reads them and posts each one.
 *
 * Every second it reads the project in focus and the ones with a stage
 * running; every SWEEP_MS it reads them all.
 */
import { parentPort, workerData } from 'worker_threads';
import { setTimeout as sleep } from 'timers/promises';
import { collectDashboardProject, dashboardRepoPaths, type DashboardProject } from '../../core/dashboard';

export interface CollectorInput {
  /** The repo the dashboard was opened in: listed first. */
  repoPath?: string;
}

export type ToCollector = { type: 'focus'; repoPath: string | null } | { type: 'refresh' };

export type FromCollector =
  | { type: 'repos'; repoPaths: string[] }
  | { type: 'project'; project: DashboardProject };

const FAST_MS = 1000;
const SWEEP_MS = 10_000;

async function main(): Promise<void> {
  const port = parentPort;
  if (!port) return;
  const input = (workerData ?? {}) as CollectorInput;
  let focus: string | null = input.repoPath ?? null;
  let sweepAt = 0;
  const busy = new Set<string>();
  let waker = new AbortController();

  port.on('message', (msg: ToCollector) => {
    if (msg.type === 'focus') focus = msg.repoPath;
    if (msg.type === 'refresh') sweepAt = 0;
    waker.abort();
  });

  const read = (repoPath: string) => {
    const project = collectDashboardProject(repoPath);
    if (project.status?.slots.some((s) => s.running)) busy.add(repoPath);
    else busy.delete(repoPath);
    port.postMessage({ type: 'project', project } satisfies FromCollector);
  };

  for (;;) {
    if (Date.now() >= sweepAt) {
      const repoPaths = dashboardRepoPaths(input.repoPath);
      port.postMessage({ type: 'repos', repoPaths } satisfies FromCollector);
      // The focused project first, so the screen the user is on fills in first.
      for (const repo of focus ? [focus, ...repoPaths.filter((r) => r !== focus)] : repoPaths) read(repo);
      sweepAt = Date.now() + SWEEP_MS;
    } else {
      for (const repo of new Set([...(focus ? [focus] : []), ...busy])) read(repo);
    }
    waker = new AbortController();
    await sleep(FAST_MS, undefined, { signal: waker.signal }).catch(() => undefined);
  }
}

void main();
