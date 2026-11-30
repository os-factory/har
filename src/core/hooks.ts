import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { run } from '../utils/shell';
import { CommitGateConfig, CommitGateConfigSchema } from '../harness/schema';
import { readStageRegistry } from '../harness/stages';
import {
  computeStagedTree,
  getCurrentBranch,
  getHeadSha,
  getHeadTree,
  isMergeOrRebaseInProgress,
} from './change-batch';
import { attachCommit, ensureValidationsIgnored, findValidation } from './validations';
import { markDirty } from './sync-context';
import {
  addFactoryNoteForCommit,
  addFactoryTrailers,
  FactoryProofMode,
  FactoryProofOutcome,
  proofModeIncludesNotes,
  resolveFactoryProofMode,
  runFactoryProofSetup,
} from './proof';

const MARKER_START = '# >>> har commit gate (managed by `har hooks`) >>>';
const MARKER_END = '# <<< har commit gate <<<';

// The har-* workers always live in the repository's own hooks directory
// (<git-common-dir>/hooks), which a managed core.hooksPath (husky) never
// replaces. `--git-path hooks` follows core.hooksPath to a directory the
// workers are not in, so a pasted gate block would fail every commit.
const WORKERS = '$(git rev-parse --git-common-dir)/hooks';

/**
 * The hooks directory is shared by every worktree of a clone, so the managed
 * blocks only run where the gate was opted in: everywhere (opt-in file in the
 * git common dir) or in one worktree (opt-in file in that worktree's git dir).
 */
const ALL_WORKTREES_OPT_IN = 'har-commit-gate-all';
const WORKTREE_OPT_IN = 'har-commit-gate';
const OPTED_IN_TEST =
  `{ [ -f "$(git rev-parse --git-common-dir)/${ALL_WORKTREES_OPT_IN}" ] || ` +
  `[ -f "$(git rev-parse --git-dir)/${WORKTREE_OPT_IN}" ]; }`;

const PRE_COMMIT_BLOCK = [
  MARKER_START,
  `if [ "$HAR_SKIP_GATE" != "1" ] && ${OPTED_IN_TEST}; then`,
  `  "${WORKERS}/har-pre-commit" || exit 1`,
  'fi',
  MARKER_END,
].join('\n');

const POST_COMMIT_BLOCK = [
  MARKER_START,
  `if ${OPTED_IN_TEST}; then`,
  `  "${WORKERS}/har-post-commit" || true`,
  'fi',
  MARKER_END,
].join('\n');

// Installed only when the repo opted in to HAR_FACTORY_PROOF=notes+trailers.
const COMMIT_MSG_BLOCK = [
  MARKER_START,
  `if ${OPTED_IN_TEST}; then`,
  `  "${WORKERS}/har-commit-msg" "$1" || true`,
  'fi',
  MARKER_END,
].join('\n');

// Snippets for hooks managed elsewhere (husky etc.): that config decides where they run.
const MANAGED_PRE_COMMIT_SNIPPET = [
  MARKER_START,
  'if [ "$HAR_SKIP_GATE" != "1" ]; then',
  `  "${WORKERS}/har-pre-commit" || exit 1`,
  'fi',
  MARKER_END,
].join('\n');

const MANAGED_POST_COMMIT_SNIPPET = [MARKER_START, `"${WORKERS}/har-post-commit" || true`, MARKER_END].join('\n');

/** Where the commit gate applies: every worktree of the clone, or only the installing worktree. */
export type CommitGateScope = 'all-worktrees' | 'worktree';
export const COMMIT_GATE_SCOPES: readonly CommitGateScope[] = ['all-worktrees', 'worktree'];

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
 * Files that may hold the gate block for a hook: the hooks dir itself and, with a managed
 * core.hooksPath, its parent too (husky v9 points core.hooksPath at .husky/_ and keeps the
 * user's hooks in .husky/<name>).
 */
function blockCandidates(hooksDir: string, name: string, managed: boolean): string[] {
  const files = [path.join(hooksDir, name)];
  if (managed) files.push(path.join(path.dirname(hooksDir), name));
  return files;
}

function getConfiguredHooksPath(checkoutDir: string): string | undefined {
  return tryGit(checkoutDir, 'config core.hooksPath') || undefined;
}

interface GitDirs {
  /** This worktree's private git dir (`.git` in the main checkout, `.git/worktrees/<name>` in a linked one). */
  gitDir: string;
  /** The git dir shared by every worktree of the clone. */
  commonDir: string;
  linkedWorktree: boolean;
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function resolveGitDirs(checkoutDir: string): GitDirs {
  const gitDir = tryGit(checkoutDir, 'rev-parse --absolute-git-dir');
  const commonDir = tryGit(checkoutDir, 'rev-parse --git-common-dir');
  if (!gitDir || !commonDir) throw new Error(`Not a git checkout: ${checkoutDir}`);
  const resolvedGitDir = realpathOr(gitDir);
  const resolvedCommonDir = realpathOr(path.resolve(checkoutDir, commonDir));
  return {
    gitDir: resolvedGitDir,
    commonDir: resolvedCommonDir,
    linkedWorktree: resolvedGitDir !== resolvedCommonDir,
  };
}

/** Linked worktrees default to gating only themselves; the main checkout gates every worktree (HAR slots included). */
function defaultScope(dirs: GitDirs): CommitGateScope {
  return dirs.linkedWorktree ? 'worktree' : 'all-worktrees';
}

/** Git dirs of every worktree that opted in individually. */
function listWorktreeOptIns(commonDir: string): string[] {
  const out: string[] = [];
  if (fs.existsSync(path.join(commonDir, WORKTREE_OPT_IN))) out.push(commonDir);
  const worktreesDir = path.join(commonDir, 'worktrees');
  if (fs.existsSync(worktreesDir)) {
    for (const name of fs.readdirSync(worktreesDir).sort()) {
      const dir = path.join(worktreesDir, name);
      if (fs.existsSync(path.join(dir, WORKTREE_OPT_IN))) out.push(dir);
    }
  }
  return out;
}

/** Working-tree path for a worktree git dir (falls back to the git dir itself). */
function worktreePathForGitDir(gitDir: string, commonDir: string): string {
  if (gitDir === commonDir) return path.dirname(commonDir);
  try {
    return path.dirname(fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trim());
  } catch {
    return gitDir;
  }
}

function writeOptIn(file: string, description: string): void {
  fs.writeFileSync(file, `# Managed by \`har hooks\` — ${description}. Remove with \`har hooks uninstall\`.\n`);
}

function removeFile(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file);
  return true;
}

/** A block from before worktree scoping runs unconditionally, i.e. it already gates every worktree. */
function hasLegacyBlock(hooksDir: string): boolean {
  return ['pre-commit', 'post-commit', 'commit-msg'].some((name) => {
    const file = path.join(hooksDir, name);
    if (!fs.existsSync(file)) return false;
    const content = fs.readFileSync(file, 'utf8');
    return content.includes(MARKER_START) && !content.includes(ALL_WORKTREES_OPT_IN);
  });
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

function upsertMarkedBlock(filePath: string, block: string): 'created' | 'appended' | 'updated' {
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `#!/bin/sh\n${block}\n`, { mode: 0o755 });
    return 'created';
  }

  const content = fs.readFileSync(filePath, 'utf8');
  if (content.includes(MARKER_START)) {
    const pattern = new RegExp(
      `${escapeRegExp(MARKER_START)}[\\s\\S]*?${escapeRegExp(MARKER_END)}`,
    );
    fs.writeFileSync(filePath, content.replace(pattern, block));
    fs.chmodSync(filePath, 0o755);
    return 'updated';
  }

  const suffix = content.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(filePath, `${content}${suffix}\n${block}\n`);
  fs.chmodSync(filePath, 0o755);
  return 'appended';
}

function removeMarkedBlock(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const content = fs.readFileSync(filePath, 'utf8');
  if (!content.includes(MARKER_START)) return false;

  const pattern = new RegExp(
    `\\n?${escapeRegExp(MARKER_START)}[\\s\\S]*?${escapeRegExp(MARKER_END)}\\n?`,
  );
  const stripped = content.replace(pattern, '\n');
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
  /** Override the baked har invocation (used by tests). */
  harInvocation?: string;
  /** Default: `worktree` in a linked worktree, `all-worktrees` in the main checkout. */
  scope?: CommitGateScope;
}

export interface InstallHooksResult {
  hooksDir: string;
  scope: CommitGateScope;
  /** True when installed from a linked worktree (its hooks dir is shared with the main checkout). */
  linkedWorktree: boolean;
  preCommit: 'created' | 'appended' | 'updated';
  postCommit: 'created' | 'appended' | 'updated';
  /** Present only when the repo explicitly opted in to Factory Commits proofs (HAR_FACTORY_PROOF ≥ notes). */
  commitMsg?: 'created' | 'appended' | 'updated';
  factoryProof?: { mode: FactoryProofMode; setup?: FactoryProofOutcome };
}

export function installHooks(options: InstallHooksOptions): InstallHooksResult {
  const checkout = resolveCheckoutRoot(options.repoPath);
  if (!checkout) throw new Error(`Not a git repository: ${options.repoPath}`);

  // Workers first: the blocks below, or the snippets a managed hooks setup pastes, call them.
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

  const configuredHooksPath = getConfiguredHooksPath(checkout);
  if (configuredHooksPath && !options.force) {
    const indent = (block: string) => `  ${block.split('\n').join('\n  ')}`;
    throw new Error(
      `core.hooksPath is set to "${configuredHooksPath}" (managed hooks, e.g. husky).\n` +
        `The gate workers are installed in .git/hooks; call them from your managed hooks.\n\n` +
        `Add to your managed pre-commit:\n\n${indent(MANAGED_PRE_COMMIT_SNIPPET)}\n\n` +
        `Add to your managed post-commit:\n\n${indent(MANAGED_POST_COMMIT_SNIPPET)}\n\n` +
        `Or re-run with --force to write into that directory anyway.`,
    );
  }

  const dirs = resolveGitDirs(checkout);
  const scope = options.scope ?? defaultScope(dirs);
  const hooksDir = resolveHooksDir(checkout);
  fs.mkdirSync(hooksDir, { recursive: true });

  // Rewriting an unconditional block from an older install must not narrow who it gates.
  if (scope === 'all-worktrees' || hasLegacyBlock(hooksDir)) {
    writeOptIn(path.join(dirs.commonDir, ALL_WORKTREES_OPT_IN), 'commit gate enabled for every worktree of this clone');
  }
  if (scope === 'worktree') {
    writeOptIn(path.join(dirs.gitDir, WORKTREE_OPT_IN), `commit gate enabled for the worktree at ${checkout}`);
  }

  const preCommit = upsertMarkedBlock(path.join(hooksDir, 'pre-commit'), PRE_COMMIT_BLOCK);
  const postCommit = upsertMarkedBlock(path.join(hooksDir, 'post-commit'), POST_COMMIT_BLOCK);

  ensureValidationsIgnored(checkout);

  const result: InstallHooksResult = { hooksDir, scope, linkedWorktree: dirs.linkedWorktree, preCommit, postCommit };
  const { mode, explicit } = resolveFactoryProofMode(checkout);
  if (mode === 'notes+trailers') {
    fs.writeFileSync(
      path.join(workerDir, 'har-commit-msg'),
      buildHookScript(invocation, 'commit-msg "$1"', 'har: binary not found; skipping factory trailers'),
      { mode: 0o755 },
    );
    result.commitMsg = upsertMarkedBlock(path.join(hooksDir, 'commit-msg'), COMMIT_MSG_BLOCK);
  } else {
    removeCommitMsgHook(hooksDir, workerDir);
  }
  // Fetch refspecs and notes rewrite config only on an explicit opt-in: the
  // 2.0 default (local notes) leaves git config untouched.
  if (explicit && proofModeIncludesNotes(mode)) {
    result.factoryProof = { mode, setup: runFactoryProofSetup(checkout) };
  }

  return result;
}

/** Remove the managed commit-msg block and worker; false when neither was there. */
function removeCommitMsgHook(hooksDir: string, workerDir: string): boolean {
  let removed = removeMarkedBlock(path.join(hooksDir, 'commit-msg'));
  const worker = path.join(workerDir, 'har-commit-msg');
  if (fs.existsSync(worker)) {
    fs.rmSync(worker);
    removed = true;
  }
  return removed;
}

export interface UninstallHooksOptions {
  /** Default: `worktree` in a linked worktree, `all-worktrees` in the main checkout. */
  scope?: CommitGateScope;
}

export interface UninstallHooksResult {
  hooksDir: string;
  scope: CommitGateScope;
  /** Something was removed (an opt-in, a managed block, or a worker script). */
  removed: boolean;
  /** The shared hook blocks and workers were removed because no opt-in remains. */
  hooksRemoved: boolean;
  /** Opt-ins that keep the gate running elsewhere after a worktree-scoped uninstall. */
  remaining: { allWorktrees: boolean; worktrees: string[] };
  factoryProof?: { mode: FactoryProofMode; setup?: FactoryProofOutcome };
}

export function uninstallHooks(repoPath: string, options: UninstallHooksOptions = {}): UninstallHooksResult {
  const checkout = resolveCheckoutRoot(repoPath);
  if (!checkout) throw new Error(`Not a git repository: ${repoPath}`);

  const dirs = resolveGitDirs(checkout);
  const scope = options.scope ?? defaultScope(dirs);
  const hooksDir = resolveHooksDir(checkout);
  const workerDir = resolveWorkerDir(checkout);
  let removed = false;

  if (scope === 'worktree') {
    removed = removeFile(path.join(dirs.gitDir, WORKTREE_OPT_IN)) || removed;
  } else {
    removed = removeFile(path.join(dirs.commonDir, ALL_WORKTREES_OPT_IN)) || removed;
    for (const gitDir of listWorktreeOptIns(dirs.commonDir)) {
      removed = removeFile(path.join(gitDir, WORKTREE_OPT_IN)) || removed;
    }
  }

  const allWorktrees =
    fs.existsSync(path.join(dirs.commonDir, ALL_WORKTREES_OPT_IN)) ||
    (scope === 'worktree' && hasLegacyBlock(hooksDir));
  const worktrees = listWorktreeOptIns(dirs.commonDir).map((d) => worktreePathForGitDir(d, dirs.commonDir));
  if (allWorktrees || worktrees.length > 0) {
    return { hooksDir, scope, removed, hooksRemoved: false, remaining: { allWorktrees, worktrees } };
  }

  removed = removeMarkedBlock(path.join(hooksDir, 'pre-commit')) || removed;
  removed = removeMarkedBlock(path.join(hooksDir, 'post-commit')) || removed;
  for (const file of ['har-pre-commit', 'har-post-commit']) {
    const full = path.join(workerDir, file);
    if (fs.existsSync(full)) {
      fs.rmSync(full);
      removed = true;
    }
  }
  removed = removeCommitMsgHook(hooksDir, workerDir) || removed;
  const result: UninstallHooksResult = {
    hooksDir,
    scope,
    removed,
    hooksRemoved: true,
    remaining: { allWorktrees: false, worktrees: [] },
  };
  const { mode, explicit } = resolveFactoryProofMode(checkout);
  if (explicit && proofModeIncludesNotes(mode)) {
    result.factoryProof = { mode, setup: runFactoryProofSetup(checkout, { undo: true }) };
  }
  return result;
}

export interface HooksStatus {
  checkout: string;
  hooksDir: string;
  configuredHooksPath?: string;
  /** This checkout is a linked worktree; its hooks dir is shared with the main checkout. */
  linkedWorktree: boolean;
  /**
   * Why the gate runs (or not) in this checkout: opted in for every worktree, for this
   * worktree only, via an unconditional block (an older install, or a managed-hooks
   * snippet), or not at all.
   */
  scope: CommitGateScope | 'legacy-all-worktrees' | 'none';
  /** Worktrees opted in individually (paths). */
  optedInWorktrees: string[];
  /** pre-commit gate block + worker present and opted in for this checkout. */
  preCommitInstalled: boolean;
  postCommitInstalled: boolean;
  /** Factory trailers commit-msg hook (only installed for HAR_FACTORY_PROOF=notes+trailers). */
  commitMsgInstalled: boolean;
  factoryProofMode: FactoryProofMode;
  /** Where the mode comes from: `HAR_FACTORY_PROOF` in harness.env, or the 2.0 default. */
  factoryProofModeSource: 'harness.env' | 'default';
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
  const gate = getCommitGateConfig(checkout);
  const proofMode = resolveFactoryProofMode(checkout);
  const dirs = resolveGitDirs(checkout);
  const blocks = (name: string) =>
    blockCandidates(hooksDir, name, Boolean(configuredHooksPath))
      .filter((file) => fs.existsSync(file))
      .map((file) => fs.readFileSync(file, 'utf8'))
      .filter((content) => content.includes(MARKER_START));
  const hasBlock = (name: string) => blocks(name).length > 0;
  const hasUnconditionalBlock = ['pre-commit', 'post-commit', 'commit-msg'].some((name) =>
    blocks(name).some((content) => !content.includes(ALL_WORKTREES_OPT_IN)),
  );
  const hasWorker = (name: string) => fs.existsSync(path.join(workerDir, name));
  const scope: HooksStatus['scope'] = fs.existsSync(path.join(dirs.commonDir, ALL_WORKTREES_OPT_IN))
    ? 'all-worktrees'
    : fs.existsSync(path.join(dirs.gitDir, WORKTREE_OPT_IN))
      ? 'worktree'
      : hasUnconditionalBlock
        ? 'legacy-all-worktrees'
        : 'none';
  const active = scope !== 'none';
  const installed = (hook: string, worker: string) => active && hasBlock(hook) && hasWorker(worker);

  return {
    checkout,
    hooksDir,
    configuredHooksPath,
    linkedWorktree: dirs.linkedWorktree,
    scope,
    optedInWorktrees: listWorktreeOptIns(dirs.commonDir).map((d) => worktreePathForGitDir(d, dirs.commonDir)),
    preCommitInstalled: installed('pre-commit', 'har-pre-commit'),
    postCommitInstalled: installed('post-commit', 'har-post-commit'),
    commitMsgInstalled: installed('commit-msg', 'har-commit-msg'),
    factoryProofMode: proofMode.mode,
    factoryProofModeSource: proofMode.explicit ? 'harness.env' : 'default',
    gate,
    effectiveMode: resolveEffectiveMode(checkout, gate),
  };
}

export interface GateCheckResult {
  exitCode: number;
  messages: string[];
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

/** Pre-commit gate: is the staged tree covered by a passing full verification? */
export function checkCommitGate(cwd: string): GateCheckResult {
  if (process.env.HAR_SKIP_GATE === '1') {
    return { exitCode: 0, messages: ['har: commit gate skipped (HAR_SKIP_GATE=1)'] };
  }

  const checkout = resolveCheckoutRoot(cwd);
  if (!checkout) return { exitCode: 0, messages: [] };

  if (!fs.existsSync(path.join(checkout, '.har', 'stages.json'))) {
    return { exitCode: 0, messages: [] };
  }

  const gate = getCommitGateConfig(checkout);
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
  if (record && record.status === 'pass' && record.full) {
    return { exitCode: 0, messages: [formatVerifiedTreeMessage(stagedTree, record)] };
  }

  const messages: string[] = [];
  const verb = mode === 'block' ? 'commit blocked' : 'warning';
  messages.push(
    `har: ${verb} — no passing verification for this exact change batch (tree ${stagedTree.slice(0, 8)}).`,
  );
  if (record && record.status === 'fail') {
    messages.push(
      `  This exact batch was verified and FAILED${record.runId ? ` (run ${record.runId.slice(0, 8)})` : ''}. Fix and re-run.`,
    );
  } else if (record && !record.full) {
    messages.push(
      `  This batch only passed a partial verify${record.runId ? ` (run ${record.runId.slice(0, 8)})` : ''}; the gate requires --full.`,
    );
  }
  messages.push('  Run the full pipeline:   har env verify <agentId> --full');
  messages.push(
    '  Note: verify hashes the WORKING TREE — stage exactly what you verified (git add -A).',
  );
  messages.push('  Bypass (humans only):    HAR_SKIP_GATE=1 git commit …   or   git commit --no-verify');
  messages.push('  Configure via commitGate { mode: block|warn, scope: worktrees|all } in .har/stages.json');

  return { exitCode: mode === 'block' ? 1 : 0, messages };
}

/** Post-commit: associate the new commit with the validation for its tree. */
export async function recordCommitAssociation(
  cwd: string,
): Promise<{ attached: boolean; commitSha?: string; proof?: FactoryProofOutcome }> {
  try {
    const checkout = resolveCheckoutRoot(cwd);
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
    // Factory Commits note (HAR_FACTORY_PROOF ≥ notes, or a git-notes destination); fail-open.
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
