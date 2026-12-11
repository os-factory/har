/**
 * Worker thread behind `har tui`. Reading a project's status runs git in every
 * slot (about 300 ms a project), so the UI thread would freeze for seconds
 * with many projects. This thread reads them and posts each one.
 *
 * Every second it reads the project in focus and the ones with a stage
 * running; every SWEEP_MS it reads them all. A folder the user opens is
 * scanned for HAR projects, which then join the list.
 */
import { parentPort, workerData } from 'worker_threads';
import { setTimeout as sleep } from 'timers/promises';
import { collectDashboardProject, dashboardRepoPaths, findHarProjects, type DashboardProject } from '../../core/dashboard';

export interface CollectorInput {
  /** Repos listed before the registered ones: the project it was opened on, a folder's projects. */
  first?: string[];
  /** A folder to scan for projects at start. */
  discover?: string;
}

export type ToCollector =
  | { type: 'focus'; repoPath: string | null }
  | { type: 'refresh' }
  | { type: 'discover'; dir: string }
  | { type: 'add'; repoPath: string };

export type FromCollector =
  | { type: 'repos'; repoPaths: string[] }
  | { type: 'project'; project: DashboardProject }
  | { type: 'discovered'; dir: string; repoPaths: string[] };

const FAST_MS = 1000;
const SWEEP_MS = 10_000;

async function main(): Promise<void> {
  const port = parentPort;
  if (!port) return;
  const input = (workerData ?? {}) as CollectorInput;
  const first = [...(input.first ?? [])];
  let focus: string | null = first[0] ?? null;
  let sweepAt = 0;
  const pending: string[] = input.discover ? [input.discover] : [];
  const busy = new Set<string>();
  let waker = new AbortController();

  const addFirst = (repoPaths: string[]) => {
    for (const repo of repoPaths) if (!first.includes(repo)) first.push(repo);
  };

  port.on('message', (msg: ToCollector) => {
    if (msg.type === 'focus') focus = msg.repoPath;
    if (msg.type === 'refresh') sweepAt = 0;
    if (msg.type === 'discover') pending.push(msg.dir);
    if (msg.type === 'add') {
      addFirst([msg.repoPath]);
      sweepAt = 0;
    }
    waker.abort();
  });

  const read = (repoPath: string) => {
    const project = collectDashboardProject(repoPath);
    if (project.status?.slots.some((s) => s.running)) busy.add(repoPath);
    else busy.delete(repoPath);
    port.postMessage({ type: 'project', project } satisfies FromCollector);
  };

  for (;;) {
    while (pending.length) {
      const dir = pending.shift()!;
      const repoPaths = findHarProjects(dir);
      addFirst(repoPaths);
      port.postMessage({ type: 'discovered', dir, repoPaths } satisfies FromCollector);
      sweepAt = 0;
    }
    if (Date.now() >= sweepAt) {
      const repoPaths = dashboardRepoPaths(first);
      port.postMessage({ type: 'repos', repoPaths } satisfies FromCollector);
      // The focused project first, so the screen the user is on fills in first.
      for (const repo of focus ? [focus, ...repoPaths.filter((r) => r !== focus)] : repoPaths) {
        read(repo);
        if (pending.length) break;
      }
      sweepAt = pending.length ? 0 : Date.now() + SWEEP_MS;
    } else {
      for (const repo of new Set([...(focus ? [focus] : []), ...busy])) read(repo);
    }
    if (pending.length) continue;
    waker = new AbortController();
    await sleep(FAST_MS, undefined, { signal: waker.signal }).catch(() => undefined);
  }
}

void main();
