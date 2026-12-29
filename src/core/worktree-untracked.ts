import { execFileSync, execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_HAR_DIR, getManifestPath, resolveHarnessRoot } from '../harness/manifest';
import { readLineLedger } from '../harness/line-ledger';
import { findLaunchingCheckout } from '../harness/slot-owner';
import { VERIFY_LINE_ID } from '../harness/verify-line';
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
  return isHarnessFileInHead(harnessRoot, getManifestPath(harnessRoot));
}

/** Whether `file`, under `harnessRoot`, is in the checkout's HEAD commit. */
function isHarnessFileInHead(harnessRoot: string, file: string): boolean | undefined {
  const toplevel = resolveCheckoutRoot(harnessRoot);
  if (!toplevel || !path.resolve(file).startsWith(path.resolve(harnessRoot))) return undefined;
  // git prints the top level with symlinks resolved (macOS: /var → /private/var),
  // so compare real paths or the file looks outside the checkout.
  const fileReal = path.join(realPath(harnessRoot), path.relative(path.resolve(harnessRoot), path.resolve(file)));
  const rel = path.relative(realPath(toplevel), fileReal).split(path.sep).join('/');
  if (rel.startsWith('..')) return undefined;
  if (!gitOk(toplevel, 'git rev-parse --verify -q HEAD')) return false;
  return gitOk(toplevel, `git cat-file -e ${JSON.stringify(`HEAD:${rel}`)}`);
}

/**
 * The verify pipeline's program path (as `.har/lines.json` records it) when
 * the ledger lists the pipeline but HEAD lacks its program (BE-4015): a slot
 * would then verify nothing.
 */
export function verifyPipelineMissingFromHead(repoPath: string): string | undefined {
  const harnessRoot = resolveHarnessRoot(repoPath);
  const entry = readLineLedger(harnessRoot, 'team')?.lines.find((line) => line.id === VERIFY_LINE_ID);
  if (!entry) return undefined;
  return isHarnessFileInHead(harnessRoot, path.join(harnessRoot, entry.programPath)) === false
    ? entry.programPath
    : undefined;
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

/** A HAR path the repo's own ignore rules hide from git (BE-4015). */
export interface IgnoredHarnessPath {
  /** Repo-relative; a directory ends with `/`. */
  path: string;
  /** The ignore file whose pattern hides it, as git names it. */
  source: string;
  line: number;
  pattern: string;
}

function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Ignored paths under the harness dir that a pattern from outside it hides
 * (the repo's `.gitignore`, `.git/info/exclude`, the global excludes file).
 * HAR's own rules in `.har/` decide first for every path they match, so a
 * path they keep out of git is never listed. Such a path is never committed,
 * and a slot starts without it. Returns `[]` outside a git checkout and
 * never throws.
 */
export function listHarnessPathsIgnoredByRepo(repoPath: string): IgnoredHarnessPath[] {
  const harnessRoot = resolveHarnessRoot(repoPath);
  const toplevel = resolveCheckoutRoot(harnessRoot);
  if (!toplevel) return [];
  const harDir = path
    .relative(realPath(toplevel), path.join(realPath(harnessRoot), DEFAULT_HAR_DIR))
    .split(path.sep)
    .join('/');
  if (harDir.startsWith('..') || !fs.existsSync(path.join(harnessRoot, DEFAULT_HAR_DIR))) return [];
  const git = (args: string[], input?: string) =>
    execFileSync('git', args, {
      cwd: toplevel,
      encoding: 'utf8',
      input,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  try {
    // --directory: an ignored folder is one entry, its contents are not walked.
    const ignored = git(
      ['--literal-pathspecs', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', '--', harDir],
    )
      .split('\0')
      .filter(Boolean);
    if (ignored.length === 0) return [];
    // -v -z: source, line, pattern, path per entry.
    const fields = git(['check-ignore', '-v', '-z', '--stdin'], ignored.join('\0') + '\0').split('\0');
    const found: IgnoredHarnessPath[] = [];
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const [source, line, pattern, file] = fields.slice(i, i + 4);
      if (!source || source.startsWith(`${harDir}/`)) continue;
      found.push({ path: file, source, line: Number(line), pattern });
    }
    return found.sort((a, b) => a.path.localeCompare(b.path));
  } catch {
    return [];
  }
}

/**
 * The fix for one hidden path: a negation below the hiding pattern. A
 * `.gitignore` in the checkout takes it relative to its own folder; another
 * source (info/exclude, a global file) is overridden by the root `.gitignore`.
 */
export function ignoredHarnessPathFix(hidden: IgnoredHarnessPath): string {
  const inCheckout = hidden.source.endsWith('.gitignore') && !path.isAbsolute(hidden.source);
  if (!inCheckout) return `Add "!/${hidden.path}" to .gitignore.`;
  const dir = path.posix.dirname(hidden.source);
  const rel = dir === '.' ? hidden.path : path.posix.relative(dir, hidden.path) + (hidden.path.endsWith('/') ? '/' : '');
  return `Add "!/${rel}" to ${hidden.source} below line ${hidden.line}.`;
}

/** What to tell someone whose ignore rules hide HAR files, one line per path. */
export function formatIgnoredHarnessPaths(hidden: IgnoredHarnessPath[], maxListed = MAX_LISTED): string[] {
  if (hidden.length === 0) return [];
  const lines = [
    `The repository's ignore rules hide ${hidden.length === 1 ? 'a HAR path' : `${hidden.length} HAR paths`}, so git never commits ${hidden.length === 1 ? 'it' : 'them'} and a slot starts without ${hidden.length === 1 ? 'it' : 'them'}:`,
  ];
  for (const item of hidden.slice(0, maxListed)) {
    lines.push(`  ${item.path} is matched by "${item.pattern}" (${item.source}:${item.line}). ${ignoredHarnessPathFix(item)}`);
  }
  if (hidden.length > maxListed) lines.push(`  (+${hidden.length - maxListed} more)`);
  lines.push('Then commit: git add .gitignore .har && git commit');
  return lines;
}
