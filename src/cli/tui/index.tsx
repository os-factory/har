/**
 * Entry of the `har tui` bundle (`dist/tui.mjs`). Ink is ESM-only and its
 * layout engine uses top-level await, so it cannot live in the CommonJS CLI
 * bundle: the CLI loads this file with `import()` only when `har tui` runs.
 */
import React from 'react';
import { render } from 'ink';
import * as os from 'os';
import { Worker } from 'worker_threads';
import { fetchDashboardUsage, type DashboardProject, type DashboardScope } from '../../core/dashboard';
import { App } from './App';
import type { CollectorInput, FromCollector, ToCollector } from './collector-worker';
import type { TabId } from './model';

export interface RunTuiOptions {
  version: string;
  /** What it opens on. A project is listed first; a folder is scanned for projects. */
  scope: DashboardScope;
  /** Listed before the registered projects (the project the shell is in). */
  first?: string[];
  tab?: TabId;
  /** `dist/tui-collector.js`. */
  collectorPath: string;
  /** `dist/index.js`. */
  cliEntry: string;
}

export async function runTui(options: RunTuiOptions): Promise<void> {
  const { scope } = options;
  const workerData: CollectorInput = {
    first: [...(scope.kind === 'project' ? [scope.repoPath] : []), ...(options.first ?? [])],
    discover: scope.kind === 'folder' ? scope.dir : undefined,
  };
  const worker = new Worker(options.collectorPath, { workerData });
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
      initialScope={scope}
      initialTab={options.tab ?? (scope.kind === 'project' ? 'slots' : 'now')}
      home={os.homedir()}
      cliEntry={options.cliEntry}
      subscribe={({ repos, project, discovered }) => {
        const listener = (msg: FromCollector) => {
          if (msg.type === 'repos') repos(msg.repoPaths);
          else if (msg.type === 'project') project(msg.project as DashboardProject);
          else discovered(msg.dir, msg.repoPaths);
        };
        listeners.add(listener);
        early.splice(0).forEach(listener);
        return () => listeners.delete(listener);
      }}
      setFocus={(repoPath) => send({ type: 'focus', repoPath })}
      refresh={() => send({ type: 'refresh' })}
      discover={(dir) => send({ type: 'discover', dir })}
      addProject={(repoPath) => send({ type: 'add', repoPath })}
      loadUsage={() => fetchDashboardUsage()}
    />,
    { exitOnCtrlC: true, patchConsole: true },
  );
  // The terminal went away (window closed, SSH dropped): stop quietly instead of crashing on the next frame.
  let gone = false;
  const onGone = () => {
    gone = true;
    app.unmount();
  };
  out.on('error', onGone);
  process.once('SIGHUP', onGone);
  try {
    await app.waitUntilExit();
  } finally {
    process.removeListener('SIGHUP', onGone);
    await worker.terminate();
    if (!gone) out.write('\x1b[?1049l');
  }
  if (workerError) throw workerError;
}
