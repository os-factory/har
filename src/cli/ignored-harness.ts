import { formatIgnoredHarnessPaths, listHarnessPathsIgnoredByRepo } from '../core/worktree-untracked';
import { emit, error } from '../utils/logging';

/**
 * Print the HAR paths the repo's own ignore rules hide (BE-4015), with the
 * line that fixes each. True when there are any: the command then exits 1.
 */
export function reportIgnoredHarnessPaths(repoPath: string): boolean {
  const [first, ...rest] = formatIgnoredHarnessPaths(listHarnessPathsIgnoredByRepo(repoPath));
  if (!first) return false;
  error(first);
  for (const line of rest) emit(line);
  return true;
}
