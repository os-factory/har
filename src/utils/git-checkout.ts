import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Same-checkout detection without a `git` process per call.
 *
 * Slot discovery compares the harness root against every `*-har-agent-*`
 * directory under `~/worktrees` (all projects' slots live there), so a status
 * poll used to spawn two `git rev-parse --git-common-dir` per candidate per
 * slot — over a hundred processes for a busy machine. The common dir is
 * readable from the filesystem: a checkout's `.git` is either the git dir
 * itself or a `gitdir: <path>` file, and a linked worktree's git dir holds a
 * `commondir` file pointing back at the shared one.
 */

function findDotGit(start: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, '.git');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** Reads the common dir from disk; null means "unusual layout, ask git". */
function commonDirFromFs(cwd: string): string | undefined | null {
  const dotGit = findDotGit(cwd);
  if (!dotGit) return process.env.GIT_DIR ? null : undefined;

  let gitDir: string;
  const stat = fs.statSync(dotGit);
  if (stat.isDirectory()) {
    gitDir = dotGit;
  } else {
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!match) return null;
    gitDir = path.resolve(path.dirname(dotGit), match[1]);
  }
  if (!fs.existsSync(gitDir)) return undefined;

  const commonDirFile = path.join(gitDir, 'commondir');
  const common = fs.existsSync(commonDirFile)
    ? path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim())
    : gitDir;
  return realpathOrSelf(common);
}

function commonDirFromGit(cwd: string): string | undefined {
  try {
    const out = execSync('git rev-parse --git-common-dir', {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    }).trim();
    return out ? realpathOrSelf(path.resolve(cwd, out)) : undefined;
  } catch {
    return undefined;
  }
}

/** Absolute, symlink-resolved `git rev-parse --git-common-dir` for `cwd`. */
export function gitCommonDir(cwd: string): string | undefined {
  try {
    const fromFs = commonDirFromFs(cwd);
    if (fromFs !== null) return fromFs;
  } catch {
    // fall through to git
  }
  return commonDirFromGit(cwd);
}

export interface CheckoutGitDirs {
  /** Git dir of the working tree holding the path: `.git/`, or `<common>/worktrees/<name>` when linked. */
  gitDir: string;
  /** The repository's shared git dir (`git rev-parse --git-common-dir`). */
  commonDir: string;
  /** True only for a linked worktree, whose git dir is its own and not the common one. */
  linked: boolean;
}

function gitDirsOf(gitDir: string, commonDir: string): CheckoutGitDirs {
  const resolvedGitDir = realpathOrSelf(gitDir);
  const resolvedCommonDir = realpathOrSelf(commonDir);
  return { gitDir: resolvedGitDir, commonDir: resolvedCommonDir, linked: resolvedGitDir !== resolvedCommonDir };
}

function gitDirsFromGit(cwd: string): CheckoutGitDirs | undefined {
  try {
    const [gitDir, commonDir] = execSync('git rev-parse --absolute-git-dir --git-common-dir', {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    })
      .trim()
      .split('\n')
      .map((line) => line.trim());
    return gitDir && commonDir ? gitDirsOf(path.resolve(cwd, gitDir), path.resolve(cwd, commonDir)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The git dir and common dir of the working tree holding `p`, symlink-resolved.
 * Read from the filesystem (a `.git` directory, or a `gitdir:` file whose
 * target holds `commondir` for a linked worktree), with git as the fallback
 * for unusual layouts. A submodule's `.git` file points at a git dir without
 * `commondir`, so it is not `linked`. Undefined outside a git checkout.
 */
export function checkoutGitDirs(p: string): CheckoutGitDirs | undefined {
  try {
    const dotGit = findDotGit(p);
    if (!dotGit) return process.env.GIT_DIR ? gitDirsFromGit(p) : undefined;
    let gitDir: string;
    if (fs.statSync(dotGit).isDirectory()) {
      gitDir = dotGit;
    } else {
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!match) return gitDirsFromGit(p);
      gitDir = path.resolve(path.dirname(dotGit), match[1]);
    }
    if (!fs.existsSync(gitDir)) return undefined;
    const commonDirFile = path.join(gitDir, 'commondir');
    const commonDir = fs.existsSync(commonDirFile)
      ? path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim())
      : gitDir;
    return gitDirsOf(gitDir, commonDir);
  } catch {
    return gitDirsFromGit(p);
  }
}

/** True when both paths belong to the same repository (main checkout or linked worktree). */
export function sameGitCheckout(a: string, b: string): boolean {
  const left = gitCommonDir(a);
  if (left === undefined) return false;
  const right = gitCommonDir(b);
  return right !== undefined && left === right;
}

/** Root of the working tree containing `p` (the directory holding its `.git`), if any. */
export function checkoutRoot(p: string): string | undefined {
  const dotGit = findDotGit(p);
  return dotGit ? path.dirname(dotGit) : undefined;
}

/**
 * Every working tree of `p`'s repository — the main one (unless bare) and each
 * linked worktree — read from `<common-dir>/worktrees/<name>/gitdir`, so no
 * `git` process. Paths are symlink-resolved; missing worktrees are skipped.
 */
export function listWorkingTrees(p: string): string[] {
  let commonDir: string | undefined;
  try {
    const fromFs = commonDirFromFs(p);
    commonDir = fromFs === null ? commonDirFromGit(p) : fromFs;
  } catch {
    commonDir = commonDirFromGit(p);
  }
  if (!commonDir) return [];

  const trees: string[] = [];
  if (path.basename(commonDir) === '.git') trees.push(path.dirname(commonDir));
  const linkedDir = path.join(commonDir, 'worktrees');
  let names: string[] = [];
  try {
    names = fs.readdirSync(linkedDir);
  } catch {
    names = [];
  }
  for (const name of names) {
    try {
      const gitdirFile = fs.readFileSync(path.join(linkedDir, name, 'gitdir'), 'utf8').trim();
      const tree = path.dirname(path.resolve(linkedDir, name, gitdirFile));
      if (fs.existsSync(tree)) trees.push(realpathOrSelf(tree));
    } catch {
      // half-removed worktree: skip
    }
  }
  return trees;
}

/**
 * The same location in the repository's main working tree when `p` is inside a
 * linked worktree (`<main>/<same relative path>`); `p` itself otherwise — main
 * checkout, submodule, bare-repo worktree, or no git at all. Filesystem only:
 * no `git` process, so it is cheap enough for every registry read.
 */
export function mainWorktreePath(p: string): string {
  const resolved = path.resolve(p);
  try {
    const dotGit = findDotGit(resolved);
    if (!dotGit || fs.statSync(dotGit).isDirectory()) return resolved;

    const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!match) return resolved;
    const gitDir = path.resolve(path.dirname(dotGit), match[1]);
    // Only linked worktrees have `commondir`; a submodule's .git file does not.
    const commonDirFile = path.join(gitDir, 'commondir');
    if (!fs.existsSync(commonDirFile)) return resolved;
    const commonDir = path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim());
    if (path.basename(commonDir) !== '.git') return resolved;

    const rel = path.relative(path.dirname(dotGit), resolved);
    return path.join(path.dirname(commonDir), rel);
  } catch {
    return resolved;
  }
}
