import { execFileSync, execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { readManifest } from '../harness/manifest';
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
    const untracked = raw.split('\0').filter(Boolean).sort();
    // A launch carries an uncommitted harness into the worktree: those paths do appear there.
    const carried = new Set(listUncommittedHarness(repoPath)?.paths ?? []);
    if (carried.size === 0) return untracked;
    return untracked.filter((entry) => {
      if (!entry.endsWith('/')) return !carried.has(entry);
      if (![...carried].some((file) => file.startsWith(entry))) return true;
      return !gitFiles(toplevel, ['ls-files', '--others', '--exclude-standard', '--', entry]).every((file) =>
        carried.has(file),
      );
    });
  } catch {
    return [];
  }
}

/**
 * Files `har env init` writes outside `.har/`, relative to the harness root: agent instructions,
 * the Cursor rule, and the `.gitignore` lines for slot artifacts. Skills come from the manifest.
 */
const INIT_WRITTEN_PATHS = ['AGENTS.md', 'AGENT.md', 'CLAUDE.md', '.cursor/rules/har-workflow.mdc', '.gitignore'];

/** NUL-separated output of a listing subcommand (`-z` goes right after it, before any `--`). */
function gitFiles(cwd: string, [subcommand, ...args]: string[]): string[] {
  const raw = execFileSync('git', ['--literal-pathspecs', subcommand, '-z', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return raw.split('\0').filter(Boolean);
}

export interface UncommittedHarness {
  /** The git top level the paths are relative to. */
  toplevel: string;
  /** The harness root relative to the top level (`git rev-parse --show-prefix`; '' at the top). */
  prefix: string;
  /** Untracked, modified or deleted harness files, relative to the git top level. */
  paths: string[];
}

/**
 * A harness that exists in the checkout but not at HEAD — `har env init` ran and nobody
 * committed yet. A session worktree is created from HEAD, so without help it has no `.har/`
 * and the first verify cannot cover the harness about to be committed. Returns the files a
 * launch carries: `.har/` and the other files init wrote (AGENTS.md, CLAUDE.md, skills,
 * Cursor rule, .gitignore), when they are untracked or changed. Undefined once HEAD tracks `.har/`.
 */
export function listUncommittedHarness(harnessRoot: string): UncommittedHarness | undefined {
  const toplevel = resolveCheckoutRoot(harnessRoot);
  if (!toplevel || !fs.existsSync(path.join(harnessRoot, '.har', 'stages.json'))) return undefined;
  try {
    if (gitFiles(harnessRoot, ['ls-tree', '--name-only', 'HEAD', '--', '.har']).length > 0) return undefined;
    const scaffolded = (readManifest(harnessRoot)?.scaffoldedAgentFiles ?? [])
      .filter((entry) => entry.scope === 'repo')
      .map((entry) => entry.path);
    const specs = ['.har', ...INIT_WRITTEN_PATHS, ...scaffolded];
    const paths = new Set([
      ...gitFiles(harnessRoot, ['ls-files', '--full-name', '--others', '--exclude-standard', '--', ...specs]),
      ...gitFiles(harnessRoot, ['ls-files', '--full-name', '--modified', '--', ...specs]),
    ]);
    if (paths.size === 0) return undefined;
    const prefix = execFileSync('git', ['rev-parse', '--show-prefix'], { cwd: harnessRoot, encoding: 'utf8' }).trim();
    return { toplevel, prefix, paths: [...paths].sort() };
  } catch {
    return undefined;
  }
}

/**
 * Copy an uncommitted harness (see listUncommittedHarness) from the checkout into a new
 * session worktree, so verify and the commit there cover it. A file deleted in the checkout
 * is deleted in the worktree too. Returns the carried paths, relative to the git top level.
 */
export function carryUncommittedHarness(harnessRoot: string, worktreeDir: string): string[] {
  const found = listUncommittedHarness(harnessRoot);
  if (!found) return [];
  for (const rel of found.paths) {
    const source = path.join(found.toplevel, rel);
    const target = path.join(worktreeDir, rel);
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    fs.rmSync(target, { force: true });
    if (!stat) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(source), target);
    else fs.copyFileSync(source, target);
  }
  return found.paths;
}

/**
 * The carried paths folded to their top-level entries (`.har/`, `.claude/`, `AGENTS.md`), for
 * a banner and for a `git stash push -- <entries>` in the main checkout.
 */
export function summarizeCarriedPaths(paths: string[], relPrefix = ''): string[] {
  const entries = new Set<string>();
  for (const file of paths) {
    const inRoot = relPrefix && file.startsWith(relPrefix) ? file.slice(relPrefix.length) : file;
    const slash = inRoot.indexOf('/');
    entries.add(relPrefix + (slash === -1 ? inRoot : inRoot.slice(0, slash + 1)));
  }
  return [...entries].sort();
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
