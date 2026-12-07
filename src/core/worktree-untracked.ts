import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_HAR_DIR, getManifestPath, resolveHarnessRoot } from '../harness/manifest';
import { findLaunchingCheckout } from '../harness/slot-owner';
import { resolveMainWorkingTree } from './control-repo-path';
import { resolveCheckoutRoot } from './hooks';

const MAX_LISTED = 8;

function gitOk(cwd: string, command: string): boolean {
  try {
    execSync(command, { cwd, stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the harness serving `repoPath` is in the checkout's HEAD commit —
 * what a new session worktree starts from. `undefined` when there is no
 * harness or no git checkout to ask.
 */
export function isHarnessInHead(repoPath: string): boolean | undefined {
  const harnessRoot = resolveHarnessRoot(repoPath);
  const manifest = getManifestPath(harnessRoot);
  const toplevel = resolveCheckoutRoot(harnessRoot);
  if (!toplevel || !manifest.startsWith(path.resolve(harnessRoot))) return undefined;
  // git prints the top level with symlinks resolved (macOS: /var → /private/var),
  // so compare real paths or the manifest looks outside the checkout.
  const realPath = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const manifestReal = path.join(realPath(harnessRoot), path.relative(path.resolve(harnessRoot), manifest));
  const rel = path.relative(realPath(toplevel), manifestReal).split(path.sep).join('/');
  if (rel.startsWith('..')) return undefined;
  if (!gitOk(toplevel, 'git rev-parse --verify -q HEAD')) return false;
  return gitOk(toplevel, `git cat-file -e ${JSON.stringify(`HEAD:${rel}`)}`);
}

export const HARNESS_NOT_IN_HEAD_WARNING =
  `The harness (${DEFAULT_HAR_DIR}/) is not committed, so the session worktree will not have it ` +
  'and har commands run inside it will fail. Commit .har/ before launching, or launch with --no-worktree.';

/** Untracked entries other than the harness dir itself (reported on its own). */
export function withoutHarnessDir(paths: string[]): string[] {
  return paths.filter((p) => p.replace(/\/$/, '').split('/').pop() !== DEFAULT_HAR_DIR);
}

/**
 * What to tell someone who just scaffolded a harness: commit it before the
 * first launch, and — in a linked worktree that is not a HAR slot — that slots
 * start from this branch and the rest of the repo sees the harness only once
 * it is merged.
 */
export function harnessSetupNotes(repoPath: string): string[] {
  const notes: string[] = [];
  if (isHarnessInHead(repoPath) === false) {
    notes.push(
      `Commit .har/ (and the AGENTS.md / .gitignore changes) before \`har env launch\`: a session worktree starts from HEAD, so an uncommitted harness is left out of it.`,
    );
  }
  const toplevel = resolveCheckoutRoot(repoPath);
  const main = toplevel ? resolveMainWorkingTree(toplevel) : undefined;
  if (toplevel && main && path.resolve(toplevel) !== path.resolve(main) && !findLaunchingCheckout(toplevel)) {
    notes.push(
      `This is a linked worktree, not the main checkout (${main}). Slots launch from this branch, and the main checkout and your team get the harness only once it is merged — or run \`har onboard\` from ${main} instead.`,
    );
  }
  return notes;
}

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
    `${them} only in this checkout — track them, or launch with --no-worktree.`
  );
}
