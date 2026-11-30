import { runCli } from './cli';
import { maybeReexecPreferredRuntime } from './core/prefer-local-runtime';
import { syncDirtyRepos } from './core/sync-context';
import { reserveStdoutForProtocol } from './utils/protocol-stdout';

maybeReexecPreferredRuntime();

if (process.argv[2] === 'mcp') reserveStdoutForProtocol();

runCli().catch(async (err: Error) => {
  console.error(err.message);
  await syncDirtyRepos();
  process.exit(1);
});
