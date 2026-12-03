import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { resolveCheckoutRoot } from './hooks';

const MAX_LISTED = 8;

/**
 * Paths present in the checkout but absent from a fresh `git worktree add`:
 * untracked and not ignored. `--directory` collapses a fully untracked tree
 * to one entry so a dirty `node_modules/` is a single line, not a walk.
 * Returns `[]` outside a git checkout and never throws.
 */
export function listUntrackedAbsentFromWorktree(repoPath: string): string[] {
  const toplevel = resolveCheckoutRoot(repoPath);
  if (!toplevel) return [];
  try {
    const raw = execSync(
      'git --literal-pathspecs ls-files --others --exclude-standard --directory -z',
      {
        cwd: toplevel,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    return raw.split('\0').filter(Boolean).sort();
  } catch {
    return [];
  }
}

/**
 * Split out whole uncommitted harness directories (`.har/`, `docs/.har/`)
 * that hold a manifest: slots read and write the main checkout's harness, so
 * they are not missing there. Paths are relative to `checkoutRoot`. Untracked
 * files inside a committed `.har/`, and a `.har/` without a manifest, stay in
 * `paths` — those really are absent from the slot.
 */
export function splitUncommittedHarnessDirs(
  paths: string[],
  checkoutRoot: string,
): {
  paths: string[];
  harnessDirs: string[];
} {
  const isHarnessDir = (p: string) =>
    /(^|\/)\.har\/$/.test(p) && fs.existsSync(path.join(checkoutRoot, p, 'manifest.json'));
  return {
    paths: paths.filter((p) => !isHarnessDir(p)),
    harnessDirs: paths.filter(isHarnessDir),
  };
}

/** Readiness note when the harness itself is uncommitted. */
export function formatUncommittedHarnessNote(harnessDirs: string[]): string | undefined {
  if (harnessDirs.length === 0) return undefined;
  return (
    `Harness ${harnessDirs.join(', ')} is not committed: worktree slots use the main checkout's copy. ` +
    'Commit it when you want teammates and CI to share it.'
  );
}

/** One readiness warning: count plus a capped example list. */
export function formatUntrackedWorktreeWarning(
  paths: string[],
  maxListed = MAX_LISTED,
): string | undefined {
  if (paths.length === 0) return undefined;
  const shown = paths.slice(0, maxListed);
  const omitted = paths.length - shown.length;
  const listed = shown.join(', ') + (omitted > 0 ? ` (+${omitted} more)` : '');
  const n = paths.length;
  const noun = n === 1 ? 'path' : 'paths';
  const them = n === 1 ? 'It is' : 'They are';
  return (
    `${n} untracked ${noun} will not appear in the session worktree: ${listed}. ` +
    `${them} only in the main checkout — track them, or launch with --no-worktree.`
  );
}
