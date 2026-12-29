import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { readHarnessEnv } from '../harness/env';
import { getHarnessDir, resolveHarnessRoot } from '../harness/manifest';
import { listSlotRegistryEntries, readSlotRegistry, removeSlotRegistry } from '../core/slot-registry';
import { resolveSlotWorktreePath } from '../core/slot-worktree';
import { saveSlotArtifacts } from '../core/saved-artifacts';
import { defaultExec, ExecFn, LogFn } from './exec';
import {
  composeProject,
  dropAgentDatabase,
  infraEnabled,
  infraPortDefault,
  removeMinioBucket,
  sharedServiceNames,
  HttpRequestFn,
} from './infra';
import { deleteAgentProcesses } from './process';
import { defaultGit, GitRunner, removeSessionWorktree } from './worktree';
import { detectProcessManager } from './launch';
import { releaseSimulator } from './xcode-sim';
import { loadInfraState } from '../core/slot-ports';
import { postHookFailureMode, runLifecycleHook } from './hooks';

export interface TeardownSessionOptions {
  repoPath: string;
  agentId: number;
  deleteBranch?: boolean;
  /** Sink for the script-parity stdout lines (`==> …`, `✓ …`). */
  out?: LogFn;
  exec?: ExecFn;
  git?: GitRunner;
  homeDir?: string;
  httpRequest?: HttpRequestFn;
}

/**
 * The package-side teardown pipeline (#234): stop the slot's processes, drop
 * per-agent infra resources, remove generated files and the session worktree
 * (branch kept unless deleteBranch), release the simulator claim (ios), and
 * clear the slot registry. Line-for-line with the retired teardown.sh scripts.
 */
export async function teardownSession(options: TeardownSessionOptions): Promise<{ code: number }> {
  const repoRoot = resolveHarnessRoot(options.repoPath);
  const harnessDir = getHarnessDir(repoRoot);
  const env = readHarnessEnv(repoRoot);
  const agentId = options.agentId;
  const pm = detectProcessManager(repoRoot);
  const exec = options.exec ?? defaultExec;
  const out = options.out ?? ((message: string) => process.stdout.write(`${message}\n`));
  const projectName = env.HARNESS_PROJECT_NAME ?? '';

  out(`==> Tearing down agent ${agentId}...`);

  const session = readSlotRegistry(repoRoot, agentId);
  const homeDir = options.homeDir ?? os.homedir();
  const git = options.git ?? defaultGit;
  const ownsWorktree = session?.mode === undefined || session.mode === 'worktree';
  const recordedWorktree =
    session?.worktreePath && fs.existsSync(session.worktreePath) ? session.worktreePath : undefined;
  // Without a usable record, find the worktree the way status does (BE-3890):
  // whatever status shows as holding the slot is what teardown frees.
  const discoveredWorktree =
    ownsWorktree && !recordedWorktree
      ? resolveSlotWorktreePath(repoRoot, agentId, undefined, homeDir)
      : undefined;
  const worktreePath = discoveredWorktree ?? session?.worktreePath ?? '';
  const workDir = session?.workDir ?? '';
  // A discovered worktree is not the recorded one, so its own branch is the one kept or deleted.
  const branch = discoveredWorktree
    ? readWorktreeBranch(git, discoveredWorktree) ?? ''
    : session?.branch ?? '';

  // No record proves the uncommitted work in a discovered worktree is
  // disposable, so it is never forced away.
  if (discoveredWorktree && worktreeIsDirty(git, discoveredWorktree)) {
    out(`ERROR: ${discoveredWorktree} holds slot ${agentId} and has uncommitted changes.`);
    out('  No session record says HAR owns that work, so teardown leaves it in place.');
    out(`  Commit or stash it, or remove it yourself: git worktree remove --force ${discoveredWorktree}`);
    return { code: 1 };
  }

  // ── pre-teardown hook (#238) — session resources still exist ────────────────
  const preHook = runLifecycleHook('pre-teardown', {
    harnessDir,
    agentId,
    workDir: workDir || repoRoot,
    envFile: workDir ? path.join(workDir, `.env.agent.${agentId}`) : undefined,
    exec: options.exec,
    log: (message) => out(`==> ${message}`),
  });
  if (preHook.ran && preHook.code !== 0) {
    out(`ERROR: pre-teardown hook failed (exit ${preHook.code}): ${preHook.file}`);
    return { code: preHook.code || 1 };
  }

  if (pm === 'pm2') {
    deleteAgentProcesses({
      projectName,
      agentId,
      exec,
    });
    out('✓ Stopped PM2 processes');

    if (infraEnabled(env, 'db')) {
      const infraState = loadInfraState(repoRoot, repoRoot);
      const dbPort = Number(infraState.AGENT_DB_PORT ?? infraPortDefault(env, 'db', 15432));
      dropAgentDatabase(agentId, { env, dbPort, exec });
      out(`✓ Dropped database: agent_${agentId}`);
    }

    if (infraEnabled(env, 'minio')) {
      await removeMinioBucket(agentId, { env, httpRequest: options.httpRequest });
      out(`✓ Removed MinIO bucket: agent-${agentId}`);
    }
  }

  const generated = (dir: string) => [
    path.join(dir, `.env.agent.${agentId}`),
    ...(pm === 'pm2' ? [path.join(dir, `ecosystem.agent.${agentId}.config.cjs`)] : []),
  ];
  for (const dir of [repoRoot, workDir]) {
    if (!dir) continue;
    for (const file of generated(dir)) fs.rmSync(file, { force: true });
  }

  // The slot's reports go with its work dir: save the ones no verify saved.
  if (ownsWorktree) {
    const saved = saveSlotArtifacts({ harnessRoot: repoRoot, workDir: discoveredWorktree ?? workDir });
    if (saved) {
      out(`✓ Saved ${saved.count} stage file(s): ${path.relative(repoRoot, saved.dir)}`);
      if (saved.skipped > 0) out(`WARN: ${saved.skipped} stage file(s) were not saved`);
    }
  }

  const removed = removeSessionWorktree({
    repoRoot,
    agentId,
    worktreePath,
    projectName,
    mode: session?.mode,
    branch: branch || undefined,
    deleteBranch: options.deleteBranch,
    homeDir: options.homeDir,
    git: options.git,
  });
  if (removed.removedWorktree) out(`✓ Removed worktree: ${removed.removedWorktree}`);
  if (removed.preservedWorktree) {
    out(`✓ Kept externally-owned worktree: ${removed.preservedWorktree} (HAR did not create it)`);
  }
  if (removed.deletedBranch) out(`✓ Deleted branch: ${removed.deletedBranch}`);
  if (removed.keptBranch) {
    out(`✓ Kept branch: ${removed.keptBranch} (push it or delete with: git branch -D ${removed.keptBranch})`);
  }

  if (pm === 'simulator') {
    releaseSimulator({ env, harnessDir, repoRoot, agentId }, out);
  }

  // Status must now see the slot free; anything it still finds was not torn
  // down. The record stays on failure, so a rerun can finish the job and close
  // the work unit's attempt.
  const remaining = resolveSlotWorktreePath(repoRoot, agentId, undefined, homeDir);
  const leftover =
    removed.removedWorktree && fs.existsSync(removed.removedWorktree) ? removed.removedWorktree : remaining;
  if (leftover) {
    out(`ERROR: slot ${agentId} is still held by ${leftover} — it could not be removed.`);
    out(`  Run teardown again, or remove it with: git worktree remove --force ${leftover}`);
    return { code: 1 };
  }

  removeSlotRegistry(repoRoot, agentId);

  // ── post-teardown hook (#238) — everything is gone; failure policy is config ─
  const postHook = runLifecycleHook('post-teardown', {
    harnessDir,
    agentId,
    workDir: repoRoot,
    exec: options.exec,
    log: (message) => out(`==> ${message}`),
  });
  if (postHook.ran && postHook.code !== 0) {
    if (postHookFailureMode(env) === 'fail') {
      out(`ERROR: post-teardown hook failed (exit ${postHook.code}): ${postHook.file}`);
      return { code: postHook.code || 1 };
    }
    out(
      `WARN: post-teardown hook failed (exit ${postHook.code}): ${postHook.file} — continuing (HARNESS_HOOK_POST_FAILURE=warn)`,
    );
  }

  if (!session && !removed.removedWorktree) {
    out(`Agent ${agentId}: no session record and no worktree found for ${repoRoot} — nothing to tear down.`);
    out('  If the slot was launched from a sub-harness or another checkout, run teardown from there.');
    return { code: 0 };
  }

  out(`✓ Agent ${agentId} torn down`);
  // Never stopped here: another clone, or a slot still launching, may use them.
  if (sharedServiceNames(env).length > 0 && listSlotRegistryEntries(repoRoot).length === 0) {
    out(`  Shared services still run (${composeProject(env)}). To stop them: har env stop-services`);
  }
  return { code: 0 };
}

function readWorktreeBranch(git: GitRunner, worktreePath: string): string | undefined {
  try {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath);
    return branch && branch !== 'HEAD' ? branch : undefined;
  } catch {
    return undefined;
  }
}

function worktreeIsDirty(git: GitRunner, worktreePath: string): boolean {
  try {
    return git(['status', '--porcelain'], worktreePath).length > 0;
  } catch {
    // Unreadable state is not proof of a clean tree.
    return true;
  }
}
