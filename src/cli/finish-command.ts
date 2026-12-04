import { reportError } from '../core/error-reporting';
import { syncDirtyRepos } from '../core/sync-context';
import { drainDueIngestQueues } from '../core/ingest-queue';
import { error } from '../utils/logging';

export async function finishCommand(code: number): Promise<never> {
  await syncDirtyRepos();
  await drainDueIngestQueues();
  process.exit(code);
}

/** Print a command's failure, report it (when error reporting is on) and exit 1. */
export async function finishWithError(err: unknown, message?: string): Promise<never> {
  error(message ?? (err instanceof Error ? err.message : String(err)));
  await reportError(err);
  return finishCommand(1);
}
