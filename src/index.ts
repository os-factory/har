import { runCli } from './cli';
import { maybeReexecPreferredRuntime } from './core/prefer-local-runtime';
import { syncDirtyRepos } from './core/sync-context';
import { reportError } from './core/error-reporting';
import { CANCELLED_EXIT_CODE, isPromptCancel } from './core/expected-errors';

maybeReexecPreferredRuntime();

runCli().catch(async (err: Error) => {
  if (isPromptCancel(err)) {
    await syncDirtyRepos();
    process.exit(CANCELLED_EXIT_CODE);
  }
  console.error(err.message);
  await Promise.all([syncDirtyRepos(), reportError(err)]);
  process.exit(1);
});
