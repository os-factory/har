import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Keep tests from reading the developer's global or system git config. CI runners have none
 * (no identity, no default branch, no hooksPath), so a test that leans on it passes locally and
 * fails in CI. Tests that commit set user.name/user.email in their repo, as CI requires.
 *
 * Set here and not in jest-setup.ts: a test file gets a copy of process.env, so what it sets there
 * does not reach a command it spawns without an explicit `env`.
 */
export default function globalSetup(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-jest-git-'));
  const gitConfig = path.join(dir, 'gitconfig');
  // After a commit, git runs maintenance in the background, still writing to .git while a test
  // deletes its temporary repository (ENOTEMPTY).
  fs.writeFileSync(gitConfig, '[maintenance]\n\tauto = false\n');
  process.env.GIT_CONFIG_GLOBAL = gitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
}
