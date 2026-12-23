import * as fs from 'fs';
import * as path from 'path';
import { getHarnessDir, resolveHarnessRoot } from '../harness/manifest';
import { HarSlotMode, SlotRegistryEntry, SlotRegistryEntrySchema } from '../harness/schema';
import { getStageRegistryPath } from '../harness/stages';
import { canonicalizeControlRepoPath } from './control-repo-path';
import { notifyControlSync } from './control-notify';

export interface SlotRegistryContext {
  harnessRoot: string;
  session: SlotRegistryEntry;
}

export function getSlotRegistryDir(repoPath: string): string {
  return path.join(getHarnessDir(repoPath), 'slots');
}

export function getSlotRegistryPath(repoPath: string, agentId: number): string {
  return path.join(getSlotRegistryDir(repoPath), `agent-${agentId}.json`);
}

/** Whether a partial launch can be resumed via --resume instead of tearing down first. */
export function isSlotResumable(session: SlotRegistryEntry | undefined): boolean {
  return session?.status === 'failed' || session?.status === 'starting';
}

/**
 * Resolve the harness root that owns a slot's registry entry.
 * Session worktrees carry their own `.har/manifest.json`, so
 * `resolveHarnessRoot(cwd)` may point at the worktree while the slot file
 * lives under the main checkout — mirror teardown's cwd tolerance.
 */
export function resolveSlotRegistryContext(
  repoPath: string,
  agentId: number,
): SlotRegistryContext | undefined {
  const localHarnessRoot = resolveHarnessRoot(repoPath);
  const localSession = readSlotRegistry(localHarnessRoot, agentId);
  if (localSession) {
    return { harnessRoot: localHarnessRoot, session: localSession };
  }

  const mainRepoPath = canonicalizeControlRepoPath(repoPath);
  if (mainRepoPath === path.resolve(repoPath)) {
    return undefined;
  }

  const mainHarnessRoot = resolveHarnessRoot(mainRepoPath);
  if (mainHarnessRoot === localHarnessRoot) {
    return undefined;
  }

  const mainSession = readSlotRegistry(mainHarnessRoot, agentId);
  if (mainSession) {
    return { harnessRoot: mainHarnessRoot, session: mainSession };
  }

  return undefined;
}

/**
 * The root whose harness **definition** a slot runs: `.har/stages.json`, the
 * stage scripts, the pre-verify hook, line programs (#611). That is the slot's
 * work dir when it carries a `.har/stages.json` of its own — a committed
 * harness, so verify, the proof and the line gate describe the tree under
 * test, including harness changes made on the session branch. Otherwise
 * (`fallback`): the harness is not committed yet, so the work dir has no
 * `.har/` and the main checkout's copy is the only one (#598).
 *
 * The stages also run with this root's harness.env (BE-4057). What manages the
 * slot itself reads the main checkout's harness.env: launch, teardown, setup,
 * the shared infrastructure, the worktree default and the proof mode.
 *
 * State never comes from here: the slot registry, run records and validations
 * stay in the main checkout ({@link resolveSlotRegistryContext}).
 */
export function resolveSlotDefinitionRoot(workDir: string | undefined, fallback: string): string {
  if (workDir && fs.existsSync(getStageRegistryPath(workDir))) return path.resolve(workDir);
  return fallback;
}

/**
 * {@link resolveSlotDefinitionRoot} for a stage run against `repoPath` for
 * `agentId`: the live slot's work dir when it has its own `.har/stages.json`,
 * else `repoPath` itself (no slot, a completed one, or an uncommitted harness).
 */
export function resolveStageDefinitionRoot(repoPath: string, agentId: number | undefined): string {
  const resolved = path.resolve(repoPath);
  if (agentId === undefined) return resolved;
  const session = resolveSlotRegistryContext(resolved, agentId)?.session;
  if (!session || session.status === 'completed') return resolved;
  return resolveSlotDefinitionRoot(session.workDir, resolved);
}

/** Read one slot's session entry; undefined when missing or invalid. */
export function readSlotRegistry(
  repoPath: string,
  agentId: number,
): SlotRegistryEntry | undefined {
  const file = getSlotRegistryPath(repoPath, agentId);
  if (!fs.existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const result = SlotRegistryEntrySchema.safeParse(raw);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

export interface SlotRegistryWriteInput {
  agentId: number;
  projectName: string;
  mode: HarSlotMode;
  workDir: string;
  status?: 'starting' | 'active' | 'failed' | 'completed';
  suffix?: string;
  worktreePath?: string;
  branch?: string;
  baseBranch?: string;
  baseCommit?: string;
  lastError?: string;
  workUnitId?: string;
  attemptId?: string;
  ports?: Record<string, number>;
  previewUrls?: Record<string, string>;
  /** Injectable for byte-compat tests; defaults to now. */
  createdAt?: string;
  /** Skip the detached Mission Control nudge (tests, batch writes). */
  notifyControl?: boolean;
}

/**
 * Write one slot's session entry — the single registry writer (#234).
 * Field order and formatting (2-space indent, trailing newline) are
 * byte-compatible with the retired bash write_slot_registry, so existing
 * tooling diffing registry files sees no change.
 */
export function writeSlotRegistry(repoPath: string, input: SlotRegistryWriteInput): string {
  const entry: Record<string, unknown> = {
    version: 1,
    agentId: input.agentId,
    projectName: input.projectName ?? '',
    mode: input.mode,
    workDir: input.workDir,
    createdAt: input.createdAt ?? new Date().toISOString(),
    status: input.status ?? 'active',
  };
  if (input.suffix) entry.suffix = input.suffix;
  if (input.worktreePath) entry.worktreePath = input.worktreePath;
  if (input.branch) entry.branch = input.branch;
  if (input.baseBranch) entry.baseBranch = input.baseBranch;
  if (input.baseCommit) entry.baseCommit = input.baseCommit;
  if (input.lastError) entry.lastError = input.lastError;
  if (input.workUnitId) entry.workUnitId = input.workUnitId;
  if (input.attemptId) entry.attemptId = input.attemptId;
  if (input.ports) entry.ports = input.ports;
  if (input.previewUrls) entry.previewUrls = input.previewUrls;

  const result = SlotRegistryEntrySchema.safeParse(entry);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid slot registry entry for agent ${input.agentId}: ${issues}`);
  }

  const file = getSlotRegistryPath(repoPath, input.agentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Serialize the ordered literal, not the parsed copy — zod re-keys objects.
  fs.writeFileSync(file, JSON.stringify(entry, null, 2) + '\n');
  if (input.notifyControl !== false) notifyControlSync(repoPath);
  return file;
}

/** Remove one slot's session entry and nudge Mission Control. */
export function removeSlotRegistry(
  repoPath: string,
  agentId: number,
  options: { notifyControl?: boolean } = {},
): void {
  fs.rmSync(getSlotRegistryPath(repoPath, agentId), { force: true });
  if (options.notifyControl !== false) notifyControlSync(repoPath);
}

export function listSlotRegistryEntries(repoPath: string): SlotRegistryEntry[] {
  const dir = getSlotRegistryDir(repoPath);
  if (!fs.existsSync(dir)) return [];
  const entries: SlotRegistryEntry[] = [];
  for (const name of fs.readdirSync(dir)) {
    const match = name.match(/^agent-(\d+)\.json$/);
    if (!match) continue;
    const entry = readSlotRegistry(repoPath, Number(match[1]));
    if (entry) entries.push(entry);
  }
  return entries;
}
