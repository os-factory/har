import * as path from 'path';
import {
  AgentSlotStatusSchema,
  RegisterRepoInputSchema,
  SyncSlotsInputSchema,
  UnregisterRepoInputSchema,
  type UnregisterRepoResult,
} from '@har/schemas';
import { Prisma } from '@prisma/client';
import { listRuns } from '@/server/run-history';
import { prisma } from '@/lib/db';
import { canonicalizeControlRepoPath } from '@/server/git-repo-path';
import { buildAgentSlotSyncFields } from '@/server/slot-sync-fields';
import { isNewOccupancy, shouldApplySlotSync, type OccupancyCandidate } from '@/server/occupancy';
import { cleanupSessionWorktrees } from '@/server/worktree-cleanup';
import { claimLateSlotEvidenceSafely } from '@/server/late-slot-evidence';
import { placeFactoryRunsOfAttemptSafely } from '@/server/factory-run-placement';
import { backfillAttemptRepositorySafely } from '@/server/attempt-repository';

function toJson(value: unknown) {
  return JSON.parse(JSON.stringify(value)) as object;
}

/** Current occupancy of every slot of a repository, for stamping synced records (#348). */
export async function listOccupancyCandidates(repositoryId: string): Promise<OccupancyCandidate[]> {
  return prisma.agentSlot.findMany({
    where: { repositoryId },
    select: { slotId: true, workDir: true, sessionCreatedAt: true, occupancyKey: true },
  });
}

export class RepositoryUnregisteredError extends Error {
  readonly path: string;

  constructor(repoPath: string) {
    super(
      `Repository was unregistered: ${repoPath}. Re-register with har control register --force (or force: true).`,
    );
    this.name = 'RepositoryUnregisteredError';
    this.path = repoPath;
  }
}

export async function registerRepository(input: unknown) {
  const data = RegisterRepoInputSchema.parse(input);
  const requested = path.resolve(data.path);
  const repoPath = canonicalizeControlRepoPath(requested);

  const blocked = await prisma.unregisteredRepository.findUnique({ where: { path: repoPath } });
  if (blocked && data.force !== true) {
    throw new RepositoryUnregisteredError(repoPath);
  }
  if (blocked && data.force === true) {
    await prisma.unregisteredRepository.delete({ where: { path: repoPath } });
  }

  const repo = await prisma.repository.upsert({
    where: { path: repoPath },
    create: {
      path: repoPath,
      gitRemote: data.gitRemote,
      manifest: data.manifest ? toJson(data.manifest) : undefined,
      stagesRegistry: data.stagesRegistry ? toJson(data.stagesRegistry) : undefined,
      lastSyncAt: new Date(),
    },
    update: {
      gitRemote: data.gitRemote,
      manifest: data.manifest ? toJson(data.manifest) : undefined,
      stagesRegistry: data.stagesRegistry ? toJson(data.stagesRegistry) : undefined,
      lastSyncAt: new Date(),
    },
  });

  // Drop a prior row that registered the linked worktree path as its own repo.
  if (requested !== repoPath) {
    await prisma.repository.deleteMany({ where: { path: requested } });
  }

  return repo;
}

export async function deleteRepository(
  id: string,
  input: unknown = {},
): Promise<UnregisterRepoResult | null> {
  const options = UnregisterRepoInputSchema.parse(input ?? {});
  const repo = await prisma.repository.findUnique({
    where: { id },
    include: { slots: true },
  });
  if (!repo) return null;

  const targets = repo.slots
    .map((slot) => ({
      agentId: slot.slotId,
      worktreePath: slot.worktreePath ?? slot.workDir ?? '',
    }))
    .filter((t) => Boolean(t.worktreePath));

  const worktrees = options.deleteWorktrees
    ? cleanupSessionWorktrees(repo.path, targets)
    : targets.map((t) => ({
        path: path.resolve(t.worktreePath),
        agentId: t.agentId,
        deleted: false,
      }));

  await prisma.unregisteredRepository.upsert({
    where: { path: repo.path },
    create: {
      path: repo.path,
      deleteWorktrees: options.deleteWorktrees === true,
    },
    update: {
      unregisteredAt: new Date(),
      deleteWorktrees: options.deleteWorktrees === true,
    },
  });

  await prisma.repository.delete({ where: { id: repo.id } });

  return {
    ok: true,
    id: repo.id,
    path: repo.path,
    deleteWorktrees: options.deleteWorktrees === true,
    worktrees,
  };
}

/** Remove linked-worktree rows when the main checkout is already registered. */
async function pruneWorktreeRepositoryDuplicates<
  T extends { id: string; path: string },
>(repos: T[]): Promise<T[]> {
  const paths = new Set(repos.map((repo) => repo.path));
  const duplicateIds: string[] = [];

  for (const repo of repos) {
    const canonical = canonicalizeControlRepoPath(repo.path);
    if (canonical !== repo.path && paths.has(canonical)) {
      duplicateIds.push(repo.id);
    }
  }

  if (duplicateIds.length === 0) return repos;

  await prisma.repository.deleteMany({ where: { id: { in: duplicateIds } } });
  return repos.filter((repo) => !duplicateIds.includes(repo.id));
}

export async function listRepositories() {
  const repos = await prisma.repository.findMany({
    orderBy: { updatedAt: 'desc' },
    include: {
      // 1.x runs plus v2 factory runs not converted from one of them.
      _count: { select: { runs: true, slots: true, factoryRuns: { where: { runId: null } } } },
    },
  });
  return pruneWorktreeRepositoryDuplicates(repos);
}

export async function getRepository(id: string) {
  const repository = await prisma.repository.findUnique({
    where: { id },
    include: { slots: { orderBy: { slotId: 'asc' } } },
  });
  if (!repository) return null;
  return { ...repository, runs: await listRuns({ repositoryIds: [id], take: 20 }) };
}

export async function listActiveWorktrees() {
  // Require a path so stale `active: true` rows without a worktree (missed sync
  // after teardown) do not appear under Active sessions.
  return prisma.agentSlot.findMany({
    where: { active: true, worktreePath: { not: null } },
    include: {
      repository: { select: { id: true, path: true, gitRemote: true } },
    },
    orderBy: [{ updatedAt: 'desc' }],
  });
}

/** All session slots that record a worktree/work dir path (active or idle). */
export async function listSessionWorktrees() {
  return prisma.agentSlot.findMany({
    where: {
      OR: [{ worktreePath: { not: null } }, { workDir: { not: null } }],
    },
    include: {
      repository: { select: { id: true, path: true, gitRemote: true } },
    },
    orderBy: [{ active: 'desc' }, { updatedAt: 'desc' }],
  });
}

export async function syncSlots(repositoryId: string, input: unknown) {
  const { slots } = SyncSlotsInputSchema.parse(input);

  let synced = 0;
  for (const slot of slots) {
    const parsed = AgentSlotStatusSchema.parse(slot);
    const existing = await prisma.agentSlot.findUnique({
      where: { repositoryId_slotId: { repositoryId, slotId: parsed.agentId } },
      select: { occupancyKey: true, active: true, workDir: true, worktreePath: true },
    });
    if (!shouldApplySlotSync(existing, parsed)) continue;

    const fields = buildAgentSlotSyncFields(parsed);

    // #316: a slot number is a workstation, an occupancy is one session in it.
    // `purpose` is OTEL-derived so it is never synced from the harness — but it
    // belongs to an occupancy. Without this, `complete` then `launch` on the
    // same slot keeps describing the previous agent's task. Cleared on any
    // occupancy change (including → idle); the next occupancy's first prompt
    // sets it again.
    const occupancyChanged = isNewOccupancy(existing?.occupancyKey, fields.occupancyKey);

    // Prisma JSON columns need DbNull for SQL NULL (plain `null` is rejected).
    const data = {
      ...fields,
      previewUrls:
        fields.previewUrls === null ? Prisma.DbNull : fields.previewUrls,
      ...(occupancyChanged ? { purpose: null } : {}),
    };
    await prisma.agentSlot.upsert({
      where: { repositoryId_slotId: { repositoryId, slotId: parsed.agentId } },
      create: {
        repositoryId,
        slotId: parsed.agentId,
        ...data,
      },
      update: data,
    });
    if (fields.active && fields.occupancyKey && fields.sessionCreatedAt && (fields.branch || fields.workDir)) {
      // Tool events may have targeted this worktree before the slot was known.
      await claimLateSlotEvidenceSafely(repositoryId, {
        slotId: parsed.agentId,
        occupancyKey: fields.occupancyKey,
        branch: fields.branch ?? null,
        workDir: fields.workDir ?? fields.worktreePath ?? null,
        since: fields.sessionCreatedAt,
      });
    }
    // The slot view is where a v2 factory run's work dir comes from.
    await placeFactoryRunsOfAttemptSafely(fields.attemptId);
    // The slot says which registered checkout holds the attempt: its records
    // stored without a repository (no remote, or a shared one) take this one.
    if (fields.active) await backfillAttemptRepositorySafely(prisma, fields.attemptId);
    synced++;
  }

  return { synced };
}

export async function getRun(repositoryId: string, runId: string) {
  return prisma.run.findUnique({
    where: { repositoryId_runId: { repositoryId, runId } },
  });
}

export async function getRepositoryHealth(repositoryId: string) {
  const repo = await prisma.repository.findUnique({ where: { id: repositoryId } });
  if (!repo) return null;

  const recentRuns = await listRuns({ repositoryIds: [repositoryId], take: 100 });

  const verifyRuns = recentRuns.filter((r) => r.stageId === 'verify');
  const passCount = verifyRuns.filter((r) => r.status === 'pass').length;
  const mcpCount = recentRuns.filter((r) => r.trigger === 'mcp').length;
  const cliCount = recentRuns.filter((r) => r.trigger === 'cli').length;
  const scriptCount = recentRuns.filter((r) => r.trigger === 'script').length;

  return {
    repositoryId,
    manifest: repo.manifest,
    lastSyncAt: repo.lastSyncAt,
    harnessAdoption: {
      total: recentRuns.length,
      mcp: mcpCount,
      cli: cliCount,
      script: scriptCount,
      mcpPercent: recentRuns.length ? Math.round((mcpCount / recentRuns.length) * 100) : 0,
    },
    verificationTrend: {
      total: verifyRuns.length,
      pass: passCount,
      fail: verifyRuns.length - passCount,
      passRate: verifyRuns.length ? Math.round((passCount / verifyRuns.length) * 100) : 0,
    },
  };
}

export async function getVerificationTrend(repositoryId: string, days = 14) {
  const since = new Date();
  since.setDate(since.getDate() - days);

  const runs = await listRuns({ repositoryIds: [repositoryId], stageIds: ['verify'], since, order: 'asc', take: 1000 });

  return runs.map((r) => ({
    date: r.startedAt.toISOString().slice(0, 10),
    status: r.status,
    durationMs: r.durationMs,
    agentId: r.agentId,
  }));
}
