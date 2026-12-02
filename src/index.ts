import { runCli } from './cli';
import { maybeReexecPreferredRuntime } from './core/prefer-local-runtime';
import { syncDirtyRepos } from './core/sync-context';
import { reportError } from './core/error-reporting';

maybeReexecPreferredRuntime();

runCli().catch(async (err: Error) => {
  console.error(err.message);
  await Promise.all([syncDirtyRepos(), reportError(err)]);
  process.exit(1);
});
