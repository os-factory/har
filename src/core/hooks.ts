import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { run } from '../utils/shell';
import { CommitGateConfig, CommitGateConfigSchema } from '../harness/schema';
import { readStageRegistry } from '../harness/stages';
import { resolveHarnessRoot, resolveRecordCheckout } from '../harness/manifest';
import { isNewerHarness } from '../harness/newer-harness';
import { getHarPackageVersion } from './package-version';
import {
  computeStagedTree,
  diffTrees,
  getCurrentBranch,
  getHeadSha,
  getHeadTree,
  isMergeOrRebaseInProgress,
} from './change-batch';
import { attachCommit, ensureValidationsIgnored, findValidation, listValidations } from './validations';
import { markDirty } from './sync-context';
import { checkRequiredLines, describeUnmetRequiredLines } from './line-results';
import { renderSkillFiles } from '../harness/agent-skills';
import {
  addFactoryNoteForCommit,
  addFactoryTrailers,
  FactoryProofMode,
  FactoryProofOutcome,
  listFactoryProofGitConfig,
  proofModeIncludesNotes,
  readFactoryProofPush,
  removeFactoryProofGitConfig,
  resolveFactoryProofMode,
  ensureFactoryNotesNotCopiedOnAmend,
  runFactoryProofSetup,
} from './proof';
import { resolveVerifyLinePlan } from '../harness/verify-line';
import type { CommitGateSkip, IngestV2CommitGateSkipVia } from '../harness/schema';
import { clearGateRanMarker, markGateRan, recordGateSkip, takeGateRanMarker } from './gate-skips';
import { findSlotForPath } from './work-bind';

const MARKER_START = '# >>> har commit gate (managed by `har hooks`) >>>';
const MARKER_END = '# <<< har commit gate <<<';

// The har-* workers always live in the repository's own hooks directory
// (<git-common-dir>/hooks), which a managed core.hooksPath (husky) never
// replaces. `--git-path hooks` follows core.hooksPath to a directory the
// workers are not in, so a pasted gate block would fail every commit.
const WORKERS = '$(git rev-parse --git-common-dir)/hooks';

// Every block runs its worker only when it exists, so a block in a tracked
// hooks file (husky's .husky/<name>) is a no-op in a clone without HAR.
const PRE_COMMIT_BLOCK = [
  MARKER_START,
  // The worker runs even for HAR_SKIP_GATE=1: it refuses a skip without a reason (BE-3893).
  `if [ -x "${WORKERS}/har-pre-commit" ]; then`,
  `  "${WORKERS}/har-pre-commit" || exit 1`,
  'fi',
  MARKER_END,
].join('\n');

const POST_COMMIT_BLOCK = [
  MARKER_START,
  `if [ -x "${WORKERS}/har-post-commit" ]; then`,
  `  "${WORKERS}/har-post-commit" || true`,
  'fi',
  MARKER_END,
].join('\n');

// Installed only when the repo opted in to HAR_FACTORY_PROOF=notes+trailers.
const COMMIT_MSG_BLOCK = [
  MARKER_START,
  `if [ -x "${WORKERS}/har-commit-msg" ]; then`,
  `  "${WORKERS}/har-commit-msg" "$1" || true`,
  'fi',
  MARKER_END,
].join('\n');

// Installed only when proofs are on (HAR_FACTORY_PROOF=notes|notes+trailers): publishes
// the pushed commits' proofs before git sends the branch (#720). Never blocks the push.
// HAR_PROOF_PUBLISHING is set while HAR itself pushes the notes, so that push skips it.
const PRE_PUSH_BLOCK = [
  MARKER_START,
  `if [ "$HAR_PROOF_PUBLISHING" != "1" ] && [ -x "${WORKERS}/har-pre-push" ]; then`,
  `  "${WORKERS}/har-pre-push" "$1" "$2" || true`,
  'fi',
  MARKER_END,
].join('\n');

export type GateHook = 'pre-commit' | 'post-commit' | 'commit-msg' | 'pre-push';

const GATE_BLOCKS: Record<GateHook, string> = {
  'pre-commit': PRE_COMMIT_BLOCK,
  'post-commit': POST_COMMIT_BLOCK,
  'commit-msg': COMMIT_MSG_BLOCK,
  'pre-push': PRE_PUSH_BLOCK,
};

function tryGit(cwd: string, args: string): string | undefined {
  const result = run(`git ${args}`, { cwd });
  return result.code === 0 ? result.stdout.trim() : undefined;
}

export function resolveCheckoutRoot(cwd: string): string | undefined {
  return tryGit(cwd, 'rev-parse --show-toplevel');
}

export function resolveHooksDir(checkoutDir: string): string {
  const hooksPath = tryGit(checkoutDir, 'rev-parse --git-path hooks');
  if (!hooksPath) throw new Error(`Not a git checkout: ${checkoutDir}`);
  return path.resolve(checkoutDir, hooksPath);
}

/** Where the har-* worker scripts live: the repository's own hooks dir, whatever core.hooksPath says. */
export function resolveWorkerDir(checkoutDir: string): string {
  const commonDir = tryGit(checkoutDir, 'rev-parse --git-common-dir');
  if (!commonDir) throw new Error(`Not a git checkout: ${checkoutDir}`);
  return path.resolve(checkoutDir, commonDir, 'hooks');
}

/**
 * The tracked husky directory that holds the user's hooks: husky v9 points core.hooksPath at
 * `.husky/_` (generated shims that call `.husky/<name>`), husky v4–8 at `.husky` itself. A
 * relative core.hooksPath resolves against each worktree's root, like git does. Without a
 * core.hooksPath, a `.husky/` directory at the checkout root counts (husky not installed yet).
 */
export function resolveHuskyDir(checkoutDir: string, configuredHooksPath?: string): string | undefined {
  if (configuredHooksPath) {
    const resolved = path.resolve(checkoutDir, configuredHooksPath);
    if (path.basename(resolved) === '_' && path.basename(path.dirname(resolved)) === '.husky') {
      return path.dirname(resolved);
    }
    if (path.basename(resolved) === '.husky') return resolved;
    return undefined;
  }
  const candidate = path.join(checkoutDir, '.husky');
  return fs.existsSync(candidate) && fs.statSync(candidate).isDirectory() ? candidate : undefined;
}

/**
 * Files that may hold the gate block git actually runs for a hook: the hooks dir itself and,
 * under a husky core.hooksPath, husky's tracked hook file.
 */
function blockCandidates(hooksDir: string, name: string, huskyDir: string | undefined): string[] {
  const files = [path.join(hooksDir, name)];
  if (huskyDir && huskyDir !== hooksDir) files.push(path.join(huskyDir, name));
  return files;
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * True when core.hooksPath names a directory that does not exist. git then runs
 * no hooks at all, silently: no HAR gate, proof note or trailers, and none of
 * the repository's own hooks. Typical under husky v9, whose `.husky/_` only
 * appears once the package install runs (`prepare`).
 */
export function hooksDirMissing(configuredHooksPath: string | undefined, hooksDir: string): boolean {
  return Boolean(configuredHooksPath) && !isDirectory(hooksDir);
}

/** The package install that recreates husky's hooks dir, from the checkout's lockfile. */
export function packageInstallCommand(checkoutDir: string): string {
  const lockfiles: Array<[string, string]> = [
    ['pnpm-lock.yaml', 'pnpm install'],
    ['yarn.lock', 'yarn install'],
    ['bun.lock', 'bun install'],
    ['bun.lockb', 'bun install'],
    ['package-lock.json', 'npm ci'],
    ['npm-shrinkwrap.json', 'npm ci'],
  ];
  const found = lockfiles.find(([file]) => fs.existsSync(path.join(checkoutDir, file)));
  return found ? found[1] : 'npm install';
}

/** The warning `har hooks status` and `har hooks install` print for {@link hooksDirMissing}. */
export function missingHooksDirWarning(options: {
  checkout: string;
  configuredHooksPath: string;
  huskyDir?: string;
}): string {
  const fix = options.huskyDir
    ? `run the package install (\`${packageInstallCommand(options.checkout)}\`), which recreates it through husky`
    : 'create it, or point core.hooksPath at a directory that exists';
  return (
    `core.hooksPath is "${options.configuredHooksPath}", which does not exist in this checkout: ` +
    'git runs NO hooks here (no HAR commit gate, no factory note, no trailers, none of the repository\'s own hooks). ' +
    `To fix: ${fix}.`
  );
}

function getConfiguredHooksPath(checkoutDir: string): string | undefined {
  return tryGit(checkoutDir, 'config core.hooksPath') || undefined;
}

/** Command line baked into the hook script that re-enters this CLI. */
export function defaultHarInvocation(): string {
  const entry = process.argv[1];
  if (entry && entry.endsWith('.js')) {
    return `"${process.execPath}" "${path.resolve(entry)}"`;
  }
  if (entry) return `"${path.resolve(entry)}"`;
  return 'har';
}

function buildHookScript(harInvocation: string, subcommand: string, failOpenNotice: string): string {
  return `#!/bin/sh
# Managed by \`har hooks\` — do not edit; reinstall with \`har hooks install\`.
if ${harInvocation} --version >/dev/null 2>&1; then
  exec ${harInvocation} hooks ${subcommand}
fi
if command -v har >/dev/null 2>&1; then
  exec har hooks ${subcommand}
fi
toplevel="$(git rev-parse --show-toplevel 2>/dev/null)"
if [ -n "$toplevel" ] && [ -x "$toplevel/node_modules/.bin/har" ]; then
  exec "$toplevel/node_modules/.bin/har" hooks ${subcommand}
fi
echo "${failOpenNotice}" >&2
exit 0
`;
}

/**
 * Add or refresh the block in a hook file. `keepMode` leaves an existing file's mode alone: a
 * tracked hook (husky's `.husky/<name>`) keeps its git mode, and husky runs it with `sh`.
 */
function upsertMarkedBlock(
  filePath: string,
  block: string,
  options: { keepMode?: boolean } = {},
): 'created' | 'appended' | 'updated' {
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `#!/bin/sh\n${block}\n`, { mode: 0o755 });
    return 'created';
  }
  const chmod = () => {
    if (!options.keepMode) fs.chmodSync(filePath, 0o755);
  };

  const content = fs.readFileSync(filePath, 'utf8');
  if (content.includes(MARKER_START)) {
    const pattern = new RegExp(
      `${escapeRegExp(MARKER_START)}[\\s\\S]*?${escapeRegExp(MARKER_END)}`,
    );
    fs.writeFileSync(filePath, content.replace(pattern, block));
    chmod();
    return 'updated';
  }

  const suffix = content.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(filePath, `${content}${suffix}\n${block}\n`);
  chmod();
  return 'appended';
}

function removeMarkedBlock(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const content = fs.readFileSync(filePath, 'utf8');
  if (!content.includes(MARKER_START)) return false;

  const pattern = new RegExp(
    `\\n?${escapeRegExp(MARKER_START)}[\\s\\S]*?${escapeRegExp(MARKER_END)}\\n?`,
  );
  // Appending added a blank line before the block: drop it, so a tracked file returns to what it was.
  const stripped = content.replace(pattern, '\n').replace(/\n+$/, '\n');
  if (stripped.replace(/^#!\/bin\/sh\n?/, '').trim() === '') {
    fs.rmSync(filePath);
  } else {
    fs.writeFileSync(filePath, stripped);
  }
  return true;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface InstallHooksOptions {
  repoPath: string;
  force?: boolean;
  /** Add the gate blocks to husky's tracked hooks (`.husky/<name>`) instead of git's hooks dir. */
  managed?: boolean;
  /** Override the baked har invocation (used by tests). */
  harInvocation?: string;
}

type BlockOutcome = 'created' | 'appended' | 'updated';

/**
 * How the gate reaches git:
 * - `hooks-dir`: blocks in the hooks dir git runs (`.git/hooks`, or a core.hooksPath with --force);
 * - `managed`: blocks in husky's tracked hooks, which every worktree and clone shares;
 * - `manual`: core.hooksPath points at a managed dir HAR did not write to — nothing is wired.
 */
export type HookWiring = 'hooks-dir' | 'managed' | 'manual';

export interface InstallHooksResult {
  checkout: string;
  /** Where the blocks were written (`hooks-dir`, `managed`), or the dir git runs hooks from (`manual`). */
  hooksDir: string;
  /** Where the har-* workers live: `<git-common-dir>/hooks`. */
  workerDir: string;
  wiring: HookWiring;
  configuredHooksPath?: string;
  /** husky's tracked hooks dir, when one was found (the target of `--managed`). */
  huskyDir?: string;
  preCommit?: BlockOutcome;
  postCommit?: BlockOutcome;
  /** Present only when the repo explicitly opted in to Factory Commits proofs (HAR_FACTORY_PROOF ≥ notes). */
  commitMsg?: BlockOutcome;
  /** Proof publishing on `git push`; present only when proofs are on (HAR_FACTORY_PROOF=notes|notes+trailers). */
  prePush?: BlockOutcome;
  /** `manual` only: every hook the gate needs, with the block to add to it. */
  manualHooks?: Array<{ hook: GateHook; block: string }>;
  /** core.hooksPath names a directory that does not exist, so git runs no hooks in this checkout. */
  hooksDirMissing: boolean;
  factoryProof?: { mode: FactoryProofMode; setup?: FactoryProofOutcome };
  /**
   * Proof pieces HAR added that the current mode does not use, removed by this
   * install (#643): the trailer commit-msg hook unless `notes+trailers`, and the
   * notes git config when proofs are off. One line each; empty when none.
   */
  proofCleanup: string[];
}

/**
 * Where HAR's pieces of an optional proof hook (commit-msg trailers, pre-push
 * publishing) can be: its worker, and its block in the hooks dir git runs and
 * in husky's tracked hook.
 */
function proofHookPieces(checkout: string, hook: 'commit-msg' | 'pre-push'): { worker: string; blockFiles: string[] } {
  const workerDir = resolveWorkerDir(checkout);
  const hooksDir = resolveHooksDir(checkout);
  const configured = getConfiguredHooksPath(checkout);
  const huskyDir = resolveHuskyDir(checkout, configured) ?? resolveHuskyDir(checkout, undefined);
  const blockFiles = [...new Set([hooksDir, ...(huskyDir ? [huskyDir] : [])].map((dir) => path.join(dir, hook)))];
  return { worker: path.join(workerDir, `har-${hook}`), blockFiles };
}

function hasMarkedBlock(file: string): boolean {
  try {
    return fs.readFileSync(file, 'utf8').includes(MARKER_START);
  } catch {
    return false;
  }
}

function describeHookFile(checkout: string, file: string): string {
  const rel = path.relative(checkout, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
}

/**
 * The proof pieces HAR added that `mode` does not use (#643), without changing
 * anything: the trailer commit-msg hook unless `notes+trailers`, and the
 * pre-push proof publishing hook and the notes git config (fetch refspec,
 * `notes.rewriteRef`) when proofs are off.
 */
export function listUnusedProofPieces(checkout: string, mode: FactoryProofMode): string[] {
  const pieces: string[] = [];
  const list = (label: string, { worker, blockFiles }: { worker: string; blockFiles: string[] }) => {
    if (fs.existsSync(worker)) pieces.push(`${label} worker ${describeHookFile(checkout, worker)}`);
    for (const file of blockFiles) {
      if (hasMarkedBlock(file)) pieces.push(`HAR block in ${describeHookFile(checkout, file)}`);
    }
  };
  if (mode !== 'notes+trailers') list('commit-msg', proofHookPieces(checkout, 'commit-msg'));
  if (mode === 'off') {
    list('pre-push', proofHookPieces(checkout, 'pre-push'));
    for (const { key, value } of listFactoryProofGitConfig(checkout)) pieces.push(`git config ${key} ${value}`);
  }
  return pieces;
}

/**
 * Remove those pieces. Never touches `refs/notes/factory` or any note, nor the
 * pre-commit and post-commit gate. Returns what was removed, one line each.
 */
export function removeUnusedProofPieces(checkout: string, mode: FactoryProofMode): string[] {
  const removed: string[] = [];
  const remove = (label: string, { worker, blockFiles }: { worker: string; blockFiles: string[] }) => {
    if (fs.existsSync(worker)) {
      fs.rmSync(worker);
      removed.push(`${label} worker ${describeHookFile(checkout, worker)}`);
    }
    for (const file of blockFiles) {
      if (removeMarkedBlock(file)) removed.push(`HAR block in ${describeHookFile(checkout, file)}`);
    }
  };
  if (mode !== 'notes+trailers') remove('commit-msg', proofHookPieces(checkout, 'commit-msg'));
  if (mode === 'off') {
    remove('pre-push', proofHookPieces(checkout, 'pre-push'));
    for (const entry of removeFactoryProofGitConfig(checkout)) removed.push(`git config ${entry}`);
  }
  return removed;
}

/**
 * The hooks a gate needs: commit-msg only for HAR_FACTORY_PROOF=notes+trailers,
 * pre-push (proof publishing) whenever proofs are on.
 */
function gateHooks(trailers: boolean, prePush: boolean): GateHook[] {
  return [
    'pre-commit',
    'post-commit',
    ...(trailers ? (['commit-msg'] as const) : []),
    ...(prePush ? (['pre-push'] as const) : []),
  ];
}

export function installHooks(options: InstallHooksOptions): InstallHooksResult {
  const checkout = resolveCheckoutRoot(options.repoPath);
  if (!checkout) throw new Error(`Not a git repository: ${options.repoPath}`);

  const configuredHooksPath = getConfiguredHooksPath(checkout);
  const huskyDir = resolveHuskyDir(checkout, configuredHooksPath);
  if (options.managed && !huskyDir) {
    throw new Error(
      configuredHooksPath
        ? `--managed adds the gate to husky's hooks, but core.hooksPath "${configuredHooksPath}" ` +
            'is not a husky directory. Run `har hooks install` for the blocks to add to your hooks, ' +
            'or --force to write into that directory.'
        : '--managed adds the gate to husky\'s hooks, but this checkout has no .husky/ directory.',
    );
  }

  // Workers first: the blocks below, or the ones a managed hooks setup holds, call them.
  const workerDir = resolveWorkerDir(checkout);
  fs.mkdirSync(workerDir, { recursive: true });
  const invocation = options.harInvocation ?? defaultHarInvocation();
  fs.writeFileSync(
    path.join(workerDir, 'har-pre-commit'),
    buildHookScript(invocation, 'check', 'har: binary not found; skipping commit gate (reinstall with har hooks install)'),
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(workerDir, 'har-post-commit'),
    buildHookScript(invocation, 'record-commit', 'har: binary not found; skipping commit association'),
    { mode: 0o755 },
  );
  const { mode } = resolveFactoryProofMode(checkout);
  const trailers = mode === 'notes+trailers';
  const prePush = proofModeIncludesNotes(mode);
  if (trailers) {
    fs.writeFileSync(
      path.join(workerDir, 'har-commit-msg'),
      buildHookScript(invocation, 'commit-msg "$1"', 'har: binary not found; skipping factory trailers'),
      { mode: 0o755 },
    );
  }
  if (prePush) {
    fs.writeFileSync(
      path.join(workerDir, 'har-pre-push'),
      buildHookScript(invocation, 'pre-push "$1" "$2"', 'har: binary not found; proofs not published'),
      { mode: 0o755 },
    );
  }
  // Proofs off, or no trailers: take out what HAR added for them (#643), notes kept.
  const proofCleanup = removeUnusedProofPieces(checkout, mode);

  ensureValidationsIgnored(checkout);

  const gitHooksDir = resolveHooksDir(checkout);
  let wiring: HookWiring;
  let targetDir: string | undefined;
  if (options.managed && huskyDir) {
    wiring = 'managed';
    targetDir = huskyDir;
  } else if (!configuredHooksPath || options.force) {
    wiring = 'hooks-dir';
    targetDir = gitHooksDir;
  } else {
    wiring = 'manual';
  }

  const result: InstallHooksResult = {
    checkout,
    hooksDir: targetDir ?? gitHooksDir,
    workerDir,
    wiring,
    ...(configuredHooksPath ? { configuredHooksPath } : {}),
    ...(huskyDir ? { huskyDir } : {}),
    hooksDirMissing: false,
    proofCleanup,
  };
  if (targetDir) {
    fs.mkdirSync(targetDir, { recursive: true });
    const keepMode = wiring === 'managed';
    result.preCommit = upsertMarkedBlock(path.join(targetDir, 'pre-commit'), PRE_COMMIT_BLOCK, { keepMode });
    result.postCommit = upsertMarkedBlock(path.join(targetDir, 'post-commit'), POST_COMMIT_BLOCK, { keepMode });
    if (trailers) {
      result.commitMsg = upsertMarkedBlock(path.join(targetDir, 'commit-msg'), COMMIT_MSG_BLOCK, { keepMode });
    }
    if (prePush) {
      result.prePush = upsertMarkedBlock(path.join(targetDir, 'pre-push'), PRE_PUSH_BLOCK, { keepMode });
    }
  } else {
    result.manualHooks = gateHooks(trailers, prePush).map((hook) => ({ hook, block: GATE_BLOCKS[hook] }));
  }
  // After the writes: --force creates the dir it writes into.
  result.hooksDirMissing = hooksDirMissing(configuredHooksPath, gitHooksDir);

  // Fetch refspecs and notes rewrite config only under an opt-in
  // (HAR_FACTORY_PROOF=notes|notes+trailers; unset means off). It does not
  // depend on how the hooks are wired: a managed hooks dir must not leave
  // proofs half-configured.
  if (proofModeIncludesNotes(mode)) {
    result.factoryProof = { mode, setup: runFactoryProofSetup(checkout) };
    ensureFactoryNotesNotCopiedOnAmend(checkout);
  }

  return result;
}

export interface RefreshGateHooksResult {
  /** HAR blocks in the clone's own hooks updated to the current one. */
  refreshed: GateHook[];
  /** Tracked hook files (husky) whose HAR block is outdated: a change to commit, so left to `har hooks install --managed`. */
  outdatedTracked: string[];
}

function markedBlockOf(content: string): string | undefined {
  const start = content.indexOf(MARKER_START);
  const end = content.indexOf(MARKER_END, start);
  return start >= 0 && end > start ? content.slice(start, end + MARKER_END.length) : undefined;
}

/**
 * Bring installed HAR hook blocks up to date, so a clone keeps the gate's
 * current behaviour without a `har hooks install` (BE-3893: the pre-commit
 * block now runs the worker for HAR_SKIP_GATE=1, which asks for a reason).
 * Only blocks git runs from the clone's own hooks directory are rewritten; an
 * outdated block in a tracked (husky) file is reported instead. Never throws.
 */
export function refreshGateHooks(repoPath: string): RefreshGateHooksResult {
  const result: RefreshGateHooksResult = { refreshed: [], outdatedTracked: [] };
  try {
    const status = getHooksStatus(repoPath);
    const tracked = status.huskyDir ? path.resolve(status.huskyDir) : undefined;
    for (const [hook, file] of Object.entries(status.hookFiles) as [GateHook, string][]) {
      const current = markedBlockOf(fs.readFileSync(file, 'utf8'));
      if (current === undefined || current === GATE_BLOCKS[hook]) continue;
      if (tracked && path.resolve(path.dirname(file)) === tracked) {
        result.outdatedTracked.push(file);
        continue;
      }
      upsertMarkedBlock(file, GATE_BLOCKS[hook], { keepMode: true });
      result.refreshed.push(hook);
    }
    // BE-4050: a clone set up before HAR stopped amends copying proof notes.
    if (status.checkout) ensureFactoryNotesNotCopiedOnAmend(status.checkout);
  } catch {
    // never fails launch, verify or maintain
  }
  return result;
}

/** One line for what {@link refreshGateHooks} did, or undefined when nothing was outdated. */
export function describeGateHooksRefresh(result: RefreshGateHooksResult): string | undefined {
  if (result.outdatedTracked.length > 0) {
    return `Commit gate: HAR's block in ${result.outdatedTracked.join(', ')} is outdated ` +
      '(HAR_SKIP_GATE=1 is not asked for a reason); run `har hooks install --managed` and commit the change';
  }
  if (result.refreshed.length > 0) return `Commit gate: updated HAR's ${result.refreshed.join(', ')} hook to the current version`;
  return undefined;
}

export function uninstallHooks(repoPath: string): {
  checkout: string;
  hooksDir: string;
  removed: boolean;
  /** Tracked hook files (husky) the HAR block was removed from — a change to commit. */
  managedFiles?: string[];
  /** The notes git config HAR's proof setup added, removed with the hooks (`<key> <value>`). */
  proofConfigRemoved: string[];
} {
  const checkout = resolveCheckoutRoot(repoPath);
  if (!checkout) throw new Error(`Not a git repository: ${repoPath}`);

  const hooksDir = resolveHooksDir(checkout);
  const workerDir = resolveWorkerDir(checkout);
  const huskyDir = resolveHuskyDir(checkout, getConfiguredHooksPath(checkout)) ?? resolveHuskyDir(checkout, undefined);
  let removed = false;
  const managedFiles: string[] = [];
  for (const hook of gateHooks(true, true)) {
    removed = removeMarkedBlock(path.join(hooksDir, hook)) || removed;
    if (huskyDir && huskyDir !== hooksDir && removeMarkedBlock(path.join(huskyDir, hook))) {
      managedFiles.push(path.join(huskyDir, hook));
      removed = true;
    }
  }
  for (const file of ['har-pre-commit', 'har-post-commit', 'har-commit-msg', 'har-pre-push']) {
    const full = path.join(workerDir, file);
    if (fs.existsSync(full)) {
      fs.rmSync(full);
      removed = true;
    }
  }
  // What `git factory setup` added, removed without git-factory (it may not be
  // installed); refs/notes/factory and every note stay.
  const proofConfigRemoved = removeFactoryProofGitConfig(checkout);
  return { checkout, hooksDir, removed, ...(managedFiles.length > 0 ? { managedFiles } : {}), proofConfigRemoved };
}

export interface HooksStatus {
  checkout: string;
  hooksDir: string;
  configuredHooksPath?: string;
  /** husky's tracked hooks dir, when one was found. */
  huskyDir?: string;
  /** Where git runs the gate from: its hooks dir, husky's tracked hooks, or nowhere yet. */
  wiring: 'hooks-dir' | 'managed' | 'none';
  /**
   * core.hooksPath names a directory that does not exist: git runs no hooks in
   * this checkout, so every installed hook below is inactive.
   */
  hooksDirMissing: boolean;
  preCommitInstalled: boolean;
  postCommitInstalled: boolean;
  /** Factory trailers commit-msg hook (only installed for HAR_FACTORY_PROOF=notes+trailers). */
  commitMsgInstalled: boolean;
  /** Proof publishing pre-push hook (only installed while proofs are on). */
  prePushInstalled: boolean;
  /** `HAR_FACTORY_PROOF_PUSH`: notes are pushed when a branch is pushed (undefined: not chosen). */
  factoryProofPush?: boolean;
  /** The file git runs that holds each installed hook's block. */
  hookFiles: Partial<Record<GateHook, string>>;
  factoryProofMode: FactoryProofMode;
  /** Where the mode comes from: `HAR_FACTORY_PROOF` in harness.env, or the default (off). */
  factoryProofModeSource: 'harness.env' | 'default';
  /** Proof pieces HAR added that the mode does not use; `har hooks install` removes them. */
  unusedProofPieces: string[];
  gate: CommitGateConfig;
  effectiveMode: 'block' | 'warn' | 'off';
}

export function getCommitGateConfig(checkoutDir: string): CommitGateConfig {
  try {
    const registry = readStageRegistry(checkoutDir);
    return CommitGateConfigSchema.parse(registry.commitGate ?? {});
  } catch {
    return CommitGateConfigSchema.parse({});
  }
}

/** True when this checkout is a HAR session worktree (current or legacy naming). */
export function isAgentWorktree(checkoutDir: string): boolean {
  const branch = getCurrentBranch(checkoutDir);
  if (branch && (/^har-agent-\d+$/.test(branch) || /-har-agent-\d+-[a-z0-9]+$/.test(branch))) {
    return true;
  }

  const worktreesRoot = path.join(os.homedir(), 'worktrees');
  const resolved = path.resolve(checkoutDir);
  const name = path.basename(resolved);
  return (
    resolved.startsWith(`${worktreesRoot}${path.sep}`) &&
    (/-agent-\d+$/.test(name) || /-har-agent-\d+-[a-z0-9]+$/.test(name))
  );
}

export function resolveEffectiveMode(checkoutDir: string, gate: CommitGateConfig): 'block' | 'warn' | 'off' {
  if (!gate.enabled) return 'off';
  if (gate.scope === 'all') return gate.mode;
  return isAgentWorktree(checkoutDir) ? gate.mode : 'warn';
}

export function getHooksStatus(repoPath: string): HooksStatus {
  const checkout = resolveCheckoutRoot(repoPath);
  if (!checkout) throw new Error(`Not a git repository: ${repoPath}`);

  const hooksDir = resolveHooksDir(checkout);
  const workerDir = resolveWorkerDir(checkout);
  const configuredHooksPath = getConfiguredHooksPath(checkout);
  // Only husky's hooks under a husky core.hooksPath are ones git runs.
  const huskyDir = configuredHooksPath ? resolveHuskyDir(checkout, configuredHooksPath) : undefined;
  const anyHuskyDir = huskyDir ?? resolveHuskyDir(checkout);
  const gate = getCommitGateConfig(checkout);
  const proofMode = resolveFactoryProofMode(checkout);
  const factoryProofPush = readFactoryProofPush(checkout);
  const blockFile = (name: GateHook) =>
    blockCandidates(hooksDir, name, huskyDir).find(
      (file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(MARKER_START),
    );
  const hasWorker = (name: GateHook) => fs.existsSync(path.join(workerDir, `har-${name}`));

  const hookFiles: Partial<Record<GateHook, string>> = {};
  for (const hook of gateHooks(true, true)) {
    const file = blockFile(hook);
    if (file && hasWorker(hook)) hookFiles[hook] = file;
  }
  const installed = Object.values(hookFiles);
  const wiring =
    installed.length === 0
      ? 'none'
      : huskyDir && huskyDir !== hooksDir && installed.some((file) => path.dirname(file) === huskyDir)
        ? 'managed'
        : 'hooks-dir';

  return {
    checkout,
    hooksDir,
    configuredHooksPath,
    ...(anyHuskyDir ? { huskyDir: anyHuskyDir } : {}),
    wiring,
    hooksDirMissing: hooksDirMissing(configuredHooksPath, hooksDir),
    preCommitInstalled: Boolean(hookFiles['pre-commit']),
    postCommitInstalled: Boolean(hookFiles['post-commit']),
    commitMsgInstalled: Boolean(hookFiles['commit-msg']),
    prePushInstalled: Boolean(hookFiles['pre-push']),
    ...(factoryProofPush !== undefined ? { factoryProofPush } : {}),
    hookFiles,
    factoryProofMode: proofMode.mode,
    factoryProofModeSource: proofMode.explicit ? 'harness.env' : 'default',
    unusedProofPieces: listUnusedProofPieces(checkout, proofMode.mode),
    gate,
    effectiveMode: resolveEffectiveMode(checkout, gate),
  };
}

export interface GateCheckResult {
  exitCode: number;
  messages: string[];
  /** The gate warned or blocked: the staged tree is not covered. */
  stops?: boolean;
  /** `HAR_SKIP_GATE=1` (with a reason) took the commit past a warning or a block. */
  skipped?: boolean;
}

/**
 * The gate's pass line. Two ids, labelled so they are not confused: the
 * validation id is the Factory run id that the proof (`predicate.run.id`) and
 * the traces (`factory.run.id`) carry; the run id is HAR's record of the one
 * `har env verify` invocation that produced it.
 */
export function formatVerifiedTreeMessage(
  tree: string,
  record: { validationId?: string; runId?: string },
): string {
  const ids = [
    ...(record.validationId ? [`Factory run ${record.validationId.slice(0, 8)} (proof)`] : []),
    ...(record.runId ? [`verify run ${record.runId.slice(0, 8)}`] : []),
  ];
  return `har: tree ${tree.slice(0, 8)} verified${ids.length > 0 ? ` — ${ids.join(', ')}` : ''} ✓`;
}

/** Repo-relative files HAR writes for the agents (skills, commands) at onboarding. */
function harManagedAgentFiles(): Set<string> {
  try {
    return new Set(
      renderSkillFiles(['claude', 'cursor'])
        .filter((file) => file.scope === 'repo')
        .map((file) => file.relPath.split(path.sep).join('/')),
    );
  } catch {
    return new Set();
  }
}

/**
 * Whether a staged path is one onboarding writes: anything under `.har/`, the
 * root `AGENTS.md` and `.gitignore`, and HAR's own agent skill files.
 */
export function isHarnessOnboardingPath(file: string, managed: Set<string> = harManagedAgentFiles()): boolean {
  return file.startsWith('.har/') || file === 'AGENTS.md' || file === '.gitignore' || managed.has(file);
}

/** Paths that differ between HEAD and the index (both sides of a rename). */
function stagedPaths(checkout: string): string[] | undefined {
  const out = tryGit(checkout, 'diff --cached --name-only --no-renames HEAD');
  if (out === undefined) return undefined;
  return out.split('\n').filter(Boolean);
}

/** One line in place of the full warning for a harness-only commit in the main checkout. */
export const HARNESS_ONLY_COMMIT_MESSAGE =
  'har: harness files only (.har/, AGENTS.md, .gitignore, HAR skills) — not checked in the main checkout; a slot verifies the harness: har env verify <agentId> --full';

/** How a human gets past the gate; both ways are recorded (BE-3893). */
export const BYPASS_HINT =
  '  Bypass (humans only, recorded): HAR_SKIP_GATE=1 HAR_SKIP_GATE_REASON="…" git commit …   or   git commit --no-verify';

/** The pre-commit refusal of a `HAR_SKIP_GATE=1` commit without a reason. */
export const SKIP_REASON_REQUIRED_MESSAGE =
  'har: commit blocked — HAR_SKIP_GATE=1 needs a reason, which is recorded with the commit: HAR_SKIP_GATE=1 HAR_SKIP_GATE_REASON="…" git commit …';

/**
 * Pre-commit worker: check the gate, then mark that it let this commit through
 * (the post-commit hook tells a `--no-verify` commit by the missing mark). A
 * blocked commit leaves no mark, so a `--no-verify` retry is still recorded.
 */
export function runPreCommitWorker(cwd: string, env: NodeJS.ProcessEnv = process.env): GateCheckResult {
  const result = checkCommitGate(cwd, env);
  const checkout = resolveCheckoutRoot(cwd);
  if (checkout) {
    if (result.exitCode === 0) markGateRan(checkout, { skipped: result.skipped === true });
    else clearGateRanMarker(checkout);
  }
  return result;
}

/**
 * Pre-commit gate: is the staged tree covered by a passing full verification?
 * `HAR_SKIP_GATE=1` takes a commit past a warning or a block only with a
 * `HAR_SKIP_GATE_REASON`; where the gate lets the commit through anyway, it
 * changes nothing.
 */
export function checkCommitGate(cwd: string, env: NodeJS.ProcessEnv = process.env): GateCheckResult {
  const result = evaluateCommitGate(cwd);
  if (env.HAR_SKIP_GATE !== '1' || !result.stops) return result;
  const reason = env.HAR_SKIP_GATE_REASON?.trim();
  if (!reason) {
    return {
      exitCode: 1,
      stops: true,
      messages: [
        SKIP_REASON_REQUIRED_MESSAGE,
        ...(result.exitCode === 0 ? ['  Or commit without HAR_SKIP_GATE: the gate only warns here.'] : []),
      ],
    };
  }
  return {
    exitCode: 0,
    stops: true,
    skipped: true,
    messages: [`har: commit gate skipped (HAR_SKIP_GATE=1) — recorded with reason: ${reason}`],
  };
}

/**
 * A HAR 3 harness: this version cannot read its gate settings or its
 * verification, so it applies the default policy (block in a HAR worktree,
 * warn elsewhere) instead of letting the commit through unchecked in silence.
 */
function newerHarnessGateResult(checkout: string): GateCheckResult {
  const blocks = isAgentWorktree(checkout) || /-har-workspace-\d+-[a-z0-9]+$/.test(getCurrentBranch(checkout) ?? '');
  return {
    exitCode: blocks ? 1 : 0,
    stops: true,
    messages: [
      `har: ${blocks ? 'commit blocked' : 'warning'} — this harness needs HAR 3, run har upgrade. ` +
        `HAR ${getHarPackageVersion()} cannot check whether this change was verified.`,
      ...(blocks ? [BYPASS_HINT] : []),
    ],
  };
}

function evaluateCommitGate(cwd: string): GateCheckResult {
  const checkout = resolveCheckoutRoot(cwd);
  if (!checkout) return { exitCode: 0, messages: [] };

  // A slot of an uncommitted harness has no `.har/`: gate it with the
  // launching checkout's config and records instead of letting it through.
  const harnessCheckout = resolveRecordCheckout(checkout);
  if (!fs.existsSync(path.join(harnessCheckout, '.har', 'stages.json'))) {
    return isNewerHarness(harnessCheckout) ? newerHarnessGateResult(checkout) : { exitCode: 0, messages: [] };
  }

  const gate = getCommitGateConfig(harnessCheckout);
  const mode = resolveEffectiveMode(checkout, gate);
  if (mode === 'off') return { exitCode: 0, messages: [] };

  if (!getHeadSha(checkout)) {
    return { exitCode: 0, messages: ['har: commit gate skipped (initial commit)'] };
  }
  if (isMergeOrRebaseInProgress(checkout)) {
    return { exitCode: 0, messages: ['har: commit gate skipped (merge/rebase in progress)'] };
  }

  let stagedTree: string;
  try {
    stagedTree = computeStagedTree(checkout);
  } catch {
    return { exitCode: 0, messages: ['har: commit gate skipped (index has unmerged entries)'] };
  }

  if (stagedTree === getHeadTree(checkout)) {
    return { exitCode: 0, messages: [] };
  }

  const record = findValidation(checkout, stagedTree);
  const verified = !!record && record.status === 'pass' && record.full;
  // Required lines (`har pipeline require`) must also have passed on this tree.
  const lines = checkRequiredLines(harnessCheckout, checkout, stagedTree);
  if (verified && lines.satisfied) {
    return { exitCode: 0, messages: [formatVerifiedTreeMessage(stagedTree, record!)] };
  }
  const verb = mode === 'block' ? 'commit blocked' : 'warning';
  if (verified) {
    return {
      exitCode: mode === 'block' ? 1 : 0,
      stops: true,
      messages: [
        `har: ${verb} — required pipelines have not passed on this exact change batch (tree ${stagedTree.slice(0, 8)}).`,
        ...describeUnmetRequiredLines(lines).map((line) => `  ${line}`),
        '  Run them:                har pipeline gate --agent <agentId>',
        '  Note: pipeline gates hash the WORKING TREE — stage exactly what they ran on (git add -A).',
        BYPASS_HINT,
      ],
    };
  }

  // Committing what `har onboard` wrote, in the main checkout, is the step
  // onboarding asks for before the first launch; nothing can verify it yet.
  // Only a warning is shortened: block mode, and every slot, are unchanged.
  if (mode === 'warn' && !isAgentWorktree(checkout)) {
    const files = stagedPaths(checkout);
    if (files && files.length > 0) {
      const managed = harManagedAgentFiles();
      if (files.every((file) => isHarnessOnboardingPath(file, managed))) {
        return { exitCode: 0, messages: [HARNESS_ONLY_COMMIT_MESSAGE] };
      }
    }
  }

  const messages: string[] = [];
  messages.push(
    `har: ${verb} — no passing verification for this exact change batch (tree ${stagedTree.slice(0, 8)}).`,
  );
  if (record && record.status === 'fail') {
    messages.push(
      `  This exact batch was verified and FAILED${record.runId ? ` (run ${record.runId.slice(0, 8)})` : ''}. Fix and re-run.`,
    );
  } else if (record && !record.full) {
    messages.push(
      `  This batch only passed a partial verify${record.runId ? ` (run ${record.runId.slice(0, 8)})` : ''}; the gate needs a full one.`,
    );
    // Only where the verify line is the verify plan: next to a verificationStages list it is no verify.
    if (resolveVerifyLinePlan(harnessCheckout, { full: true })) {
      messages.push('  A full run of the verify pipeline counts too: har pipeline gate full --pipeline verify --agent <agentId>');
    }
  }
  if (!record) messages.push(...describeDifferenceFromLastVerify(checkout, stagedTree));
  messages.push('  Run the full pipeline:   har env verify <agentId> --full');
  if (!lines.satisfied) {
    messages.push('  Then the required pipelines: har pipeline gate --agent <agentId>');
  }
  messages.push(
    '  Note: verify hashes the WORKING TREE — stage exactly what you verified (git add -A).',
  );
  messages.push(BYPASS_HINT);
  messages.push(
    '  Configure via har onboard --commit-gate off|warn|block, or commitGate { enabled, mode: block|warn, scope: worktrees|all } in .har/stages.json',
  );

  return { exitCode: mode === 'block' ? 1 : 0, stops: true, messages };
}

/**
 * What separates this commit from the last passing full verify, so a file the
 * slot's install changed (a lockfile) or one left unstaged is named (BE-4058).
 */
function describeDifferenceFromLastVerify(checkout: string, stagedTree: string): string[] {
  // The main checkout also holds a copy of every slot's records: compare with
  // this checkout's own verify, never another slot's tree.
  const own = path.resolve(checkout);
  const last = listValidations(checkout).find((r) => r.status === 'pass' && r.full && path.resolve(r.workDir) === own);
  if (!last) return [];
  const files = diffTrees(checkout, last.treeHash, stagedTree);
  if (!files || files.length === 0) return [];
  const shown = files.slice(0, 10).map((f) => {
    const where = f.status === 'A' ? 'not in the verified tree' : f.status === 'D' ? 'verified, not in this commit' : 'differs';
    return `    ${f.path} (${where})`;
  });
  return [
    `  The last passing full verify (tree ${last.treeHash.slice(0, 8)}) differs from this commit in:`,
    ...shown,
    ...(files.length > 10 ? [`    … and ${files.length - 10} more`] : []),
    '  Stage what you left out. If a file changed after that verify, verify again.',
  ];
}

/**
 * Whether the gate would have let HEAD's commit through: its tree is its
 * parent's, it passed a full verify and every required pipeline, or it is a
 * harness-only change in a main checkout where the gate warns.
 */
function headCommitCovered(checkout: string, harnessCheckout: string, mode: 'block' | 'warn'): boolean {
  const tree = tryGit(checkout, 'rev-parse HEAD^{tree}');
  if (!tree) return false;
  if (tree === tryGit(checkout, 'rev-parse HEAD~1^{tree}')) return true;
  const record = findValidation(checkout, tree);
  if (record && record.status === 'pass' && record.full && checkRequiredLines(harnessCheckout, checkout, tree).satisfied) {
    return true;
  }
  if (mode === 'warn' && !isAgentWorktree(checkout)) {
    const files = (tryGit(checkout, 'diff --name-only --no-renames HEAD~1 HEAD') ?? '').split('\n').filter(Boolean);
    const managed = harManagedAgentFiles();
    if (files.length > 0 && files.every((file) => isHarnessOnboardingPath(file, managed))) return true;
  }
  return false;
}

/**
 * How the commit HEAD now names got past the gate, if it did: `skip-env` when
 * `HAR_SKIP_GATE=1` took it past a warning or a block, `no-verify` when the
 * pre-commit gate never let it through although it is wired. Undefined when
 * the gate would not have stopped the commit (gate off, no harness, tree
 * covered, initial or merge commit, rebase/cherry-pick/revert). Takes the
 * pre-commit mark either way.
 */
export function detectGateSkip(
  checkout: string,
  env: NodeJS.ProcessEnv = process.env,
): IngestV2CommitGateSkipVia | undefined {
  const mark = takeGateRanMarker(checkout);
  const skipEnv = env.HAR_SKIP_GATE === '1';
  // The gate ran and let the commit through: a skip only when HAR_SKIP_GATE took it past.
  if (mark.ran && !(skipEnv && mark.skipped)) return undefined;

  // Only a plain `git commit` (or --amend) runs the pre-commit hook; the
  // sequencer (rebase, cherry-pick, revert) runs post-commit without it.
  const subject = tryGit(checkout, 'reflog -1 --format=%gs HEAD');
  if (subject !== undefined ? !/^commit(?: \(amend\))?:/.test(subject) : !skipEnv) return undefined;
  const parents = (tryGit(checkout, 'log -1 --format=%P') ?? '').split(/\s+/).filter(Boolean);
  if (parents.length !== 1) return undefined;
  if (isMergeOrRebaseInProgress(checkout)) return undefined;

  const harnessCheckout = resolveRecordCheckout(checkout);
  if (!fs.existsSync(path.join(harnessCheckout, '.har', 'stages.json'))) return undefined;
  const mode = resolveEffectiveMode(checkout, getCommitGateConfig(harnessCheckout));
  if (mode === 'off') return undefined;

  if (mark.ran) return 'skip-env';
  // No mark: `--no-verify`, or a hook block from before BE-3893 that never runs
  // the worker for HAR_SKIP_GATE=1. Nothing to record where the gate would
  // have let the commit through anyway.
  if (headCommitCovered(checkout, harnessCheckout, mode)) return undefined;
  if (skipEnv) return 'skip-env';
  try {
    return getHooksStatus(checkout).preCommitInstalled ? 'no-verify' : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Post-commit: record HEAD as made past the commit gate when it was (BE-3893),
 * and queue it for Kerno. Never throws.
 */
export async function recordGateSkipForHead(
  checkout: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CommitGateSkip | undefined> {
  try {
    const via = detectGateSkip(checkout, env);
    if (!via) return undefined;
    const commitSha = getHeadSha(checkout);
    const tree = tryGit(checkout, 'rev-parse HEAD^{tree}');
    if (!commitSha || !tree) return undefined;
    const [authorName, authorEmail, committedAt] = (tryGit(checkout, 'log -1 --format=%an%x00%ae%x00%cI') ?? '').split('\0');
    const branch = tryGit(checkout, 'rev-parse --abbrev-ref HEAD');
    const reason = via === 'skip-env' ? env.HAR_SKIP_GATE_REASON?.trim() : undefined;
    const harnessRoot = resolveHarnessRoot(checkout);
    let slot: ReturnType<typeof findSlotForPath>;
    try {
      slot = findSlotForPath(checkout, checkout);
    } catch {
      slot = undefined;
    }
    const record = recordGateSkip({
      commitSha,
      tree,
      via,
      ...(reason ? { reason } : {}),
      ...(branch && branch !== 'HEAD' ? { branch } : {}),
      ...(authorName ? { authorName } : {}),
      ...(authorEmail ? { authorEmail } : {}),
      committedAt: committedAt || new Date().toISOString(),
      recordedAt: new Date().toISOString(),
      repoPath: checkout,
      harnessRoot,
      ...(slot ? { agentId: slot.session.agentId } : {}),
      ...(slot?.session.workUnitId ? { workUnitId: slot.session.workUnitId } : {}),
      ...(slot?.session.attemptId ? { attemptId: slot.session.attemptId } : {}),
    });
    try {
      const { publishCommitGateSkip } = await import('./ingest-publish');
      await publishCommitGateSkip(record, { budgetMs: 1_000 });
    } catch {
      // never fails the commit
    }
    return record;
  } catch {
    return undefined;
  }
}

/** The line the post-commit hook prints for a commit recorded as past the gate. */
export function formatGateSkipMessage(skip: Pick<CommitGateSkip, 'commitSha' | 'via' | 'reason'>): string {
  const sha = skip.commitSha.slice(0, 8);
  if (skip.via === 'no-verify') {
    return `har: commit ${sha} skipped the commit gate (--no-verify) — recorded`;
  }
  return skip.reason
    ? `har: commit ${sha} skipped the commit gate (HAR_SKIP_GATE=1) — recorded with reason: ${skip.reason}`
    : `har: commit ${sha} skipped the commit gate (HAR_SKIP_GATE=1) — recorded without a reason: this clone's hooks predate the required HAR_SKIP_GATE_REASON; run har hooks install`;
}

/** Post-commit: associate the new commit with the validation for its tree. */
export async function recordCommitAssociation(
  cwd: string,
): Promise<{ attached: boolean; commitSha?: string; proof?: FactoryProofOutcome; skip?: CommitGateSkip }> {
  const checkout = resolveCheckoutRoot(cwd);
  const skip = checkout ? await recordGateSkipForHead(checkout) : undefined;
  const result = await attachHeadCommit(checkout);
  return skip ? { ...result, skip } : result;
}

async function attachHeadCommit(
  checkout: string | undefined,
): Promise<{ attached: boolean; commitSha?: string; proof?: FactoryProofOutcome }> {
  try {
    if (!checkout) return { attached: false };

    const commitSha = getHeadSha(checkout);
    const tree = tryGit(checkout, 'rev-parse HEAD^{tree}');
    if (!commitSha || !tree) return { attached: false };

    const parentLine = tryGit(checkout, 'log -1 --format=%P');
    const message = tryGit(checkout, 'log -1 --format=%s');
    const refList = tryGit(checkout, 'for-each-ref --points-at=HEAD --format=%(refname:short)');
    const updated = attachCommit(checkout, tree, commitSha, {
      parents: parentLine ? parentLine.split(/\s+/).filter(Boolean) : [],
      refs: refList ? refList.split('\n').filter(Boolean) : [],
      message,
    });
    // Factory Commits note (HAR_FACTORY_PROOF=notes|notes+trailers only); fail-open.
    const proof = addFactoryNoteForCommit(checkout, tree);
    if (updated) {
      markDirty(updated.harnessRoot);
      // ADR 0005 §3: the commit binding goes straight to every receiver (queued, bounded, fail-open).
      try {
        const { publishCommitBinding } = await import('./ingest-publish');
        const branch = tryGit(checkout, 'rev-parse --abbrev-ref HEAD');
        await publishCommitBinding({
          harnessRoot: updated.harnessRoot,
          commitSha,
          treeHash: tree,
          validation: updated,
          ...(branch && branch !== 'HEAD' ? { branch } : {}),
        }, { budgetMs: 1_000 });
      } catch {
        // never fails the commit
      }
      return { attached: true, commitSha, ...(proof ? { proof } : {}) };
    }
    return { attached: false, commitSha, ...(proof ? { proof } : {}) };
  } catch {
    return { attached: false };
  }
}

/**
 * commit-msg worker: add Factory trailers for the tree being committed
 * (HAR_FACTORY_PROOF=notes+trailers only). Never fails the commit.
 */
export function recordCommitTrailers(cwd: string, messageFile: string): FactoryProofOutcome | undefined {
  try {
    const checkout = resolveCheckoutRoot(cwd);
    if (!checkout) return undefined;
    const tree = computeStagedTree(checkout);
    return addFactoryTrailers(checkout, path.resolve(cwd, messageFile), tree);
  } catch {
    return undefined;
  }
}
