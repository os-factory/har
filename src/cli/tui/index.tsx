/**
 * Entry of the dashboard bundle (`dist/tui.mjs`). Ink is ESM-only and its
 * layout engine uses top-level await, so it cannot live in the CommonJS CLI
 * bundle: the CLI loads this file with `import()` only when the dashboard opens.
 */
import React from 'react';
import { render } from 'ink';
import { Worker } from 'worker_threads';
import { fetchDashboardUsage, type DashboardProject } from '../../core/dashboard';
import { App } from './App';
import type { CollectorInput, FromCollector, ToCollector } from './collector-worker';
import type { TabId } from './model';

export interface RunTuiOptions {
  version: string;
  /** The repo it was opened in; listed first and the initial scope. */
  repoPath?: string;
  /** Start on all projects instead of `repoPath`. */
  allProjects?: boolean;
  tab?: TabId;
  /** `dist/tui-collector.js`. */
  collectorPath: string;
  /** `dist/index.js`. */
  cliEntry: string;
}

export async function runTui(options: RunTuiOptions): Promise<void> {
  const worker = new Worker(options.collectorPath, { workerData: { repoPath: options.repoPath } satisfies CollectorInput });
  const send = (msg: ToCollector) => worker.postMessage(msg);
  const listeners = new Set<(msg: FromCollector) => void>();
  // Keep what arrived before the app subscribed.
  const early: FromCollector[] = [];
  worker.on('message', (msg: FromCollector) => {
    if (listeners.size === 0) early.push(msg);
    for (const l of listeners) l(msg);
  });
  let workerError: Error | undefined;
  worker.on('error', (err) => {
    workerError = err;
  });

  const out = process.stdout;
  // Alternate screen, like k9s: the shell comes back as it was on quit.
  out.write('\x1b[?1049h\x1b[H');
  const app = render(
    <App
      version={options.version}
      initialScope={options.allProjects ? null : options.repoPath ?? null}
      initialTab={options.tab ?? 'slots'}
      cliEntry={options.cliEntry}
      subscribe={({ repos, project }) => {
        const listener = (msg: FromCollector) => (msg.type === 'repos' ? repos(msg.repoPaths) : project(msg.project as DashboardProject));
        listeners.add(listener);
        early.splice(0).forEach(listener);
        return () => listeners.delete(listener);
      }}
      setFocus={(repoPath) => send({ type: 'focus', repoPath })}
      refresh={() => send({ type: 'refresh' })}
      loadUsage={() => fetchDashboardUsage()}
    />,
    { exitOnCtrlC: true, patchConsole: true },
  );
  try {
    await app.waitUntilExit();
  } finally {
    await worker.terminate();
    out.write('\x1b[?1049l');
  }
  if (workerError) throw workerError;
}
