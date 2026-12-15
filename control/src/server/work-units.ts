import { Prisma, type Attempt, type WorkUnit } from '@prisma/client';
import { listRuns } from '@/server/run-history';
import { isLineRunPolicy } from '@/lib/run-policy';
import { prisma } from '@/lib/db';
import { attributeWorkUnitUsage } from '@/server/work-unit-usage';
import { changeBatchView } from '@/server/change-batches';
import { repositoryKeyFor } from '@/server/repository-key';
import { attemptUsageOf } from '@/server/work-unit-view';
import { isLegacyAttempt, liveAttemptIds, liveSlotOf, liveSlotTotals } from '@/lib/work-unit-live';
import { workUnitRunTotals } from '@/lib/work-unit-headline';

/** The attempts of a work unit, newest first. */
export async function attemptsOfWorkUnit(unit: Pick<WorkUnit, 'repositoryKey' | 'workUnitId'>): Promise<Attempt[]> {
  return prisma.attempt.findMany({
    where: { repositoryKey: unit.repositoryKey, workUnitId: unit.workUnitId },
    orderBy: { startedAt: 'desc' },
  });
}

/**
 * The attempts a live slot backs right now, judged from 2.0 records only (#557):
 * every attempt and slot row is read once, since a later launch on the same slot
 * (of any work unit) ends an occupancy.
 */
async function loadLiveness() {
  const [attempts, slots] = await Promise.all([
    prisma.attempt.findMany({
      select: {
        attemptId: true,
        repositoryKey: true,
        repositoryId: true,
        slotId: true,
        agentId: true,
        startedAt: true,
        endedAt: true,
        sessionKey: true,
        workDir: true,
        worktreePath: true,
      },
    }),
    prisma.agentSlot.findMany({
      select: { repositoryId: true, slotId: true, active: true, attemptId: true, occupancyKey: true, updatedAt: true },
    }),
  ]);
  return { attempts, live: liveAttemptIds(attempts, slots) };
}

export async function loadLiveAttemptIds(): Promise<Set<string>> {
  return (await loadLiveness()).live;
}

/** How many slots a live 2.0 attempt backs, and in how many repositories (the Now page). */
export async function loadLiveSlotTotals(): Promise<{ slots: number; repositories: number }> {
  const { attempts, live } = await loadLiveness();
  return liveSlotTotals(attempts, live);
}

async function factoryWorkUnit(unit: WorkUnit, live: Set<string>) {
  const attempts = await attemptsOfWorkUnit(unit);
  // 2.0 attempts carry the unit's run time and cost; 1.x records only when there are none.
  const v2Attempts = attempts.filter((attempt) => !isLegacyAttempt(attempt));
  const repositoryIds = [
    ...new Set([unit.repositoryId, ...attempts.map((attempt) => attempt.repositoryId)].filter((id): id is string => Boolean(id))),
  ];
  const primaryRepositoryId = unit.repositoryId ?? repositoryIds[0] ?? null;
  const attemptIds = attempts.map((attempt) => attempt.attemptId);
  const [repository, runs, factoryRuns, usage] = await Promise.all([
    primaryRepositoryId
      ? prisma.repository.findUnique({ where: { id: primaryRepositoryId }, select: { id: true, path: true, gitRemote: true } })
      : null,
    listRuns({ repositoryIds, workUnitId: unit.workUnitId, take: 100 }),
    prisma.factoryRun.findMany({
      where: {
        OR: [
          ...(attemptIds.length ? [{ attemptId: { in: attemptIds } }] : []),
          { repositoryKey: unit.repositoryKey, workUnitId: unit.workUnitId },
        ],
      },
      orderBy: { startedAt: 'desc' },
    }),
    primaryRepositoryId
      ? attributeWorkUnitUsage(primaryRepositoryId, unit.workUnitId, attempts)
      : Promise.resolve({ tokensTotal: null, costUsd: null, costSource: null, sessionCount: 0 }),
  ]);
  const v2Usage = await Promise.all(v2Attempts.map((attempt) => attemptUsageOf(attempt.attemptId)));
  // Only a live 2.0 attempt puts the unit on a slot; a 1.x slot row marked active is history (#557).
  const slot = liveSlotOf(attempts, live);
  const totals = workUnitRunTotals({
    legacy: {
      durationMs: runs.reduce((sum, run) => sum + (run.durationMs ?? 0), 0),
      costUsd: usage.costUsd == null ? null : Number(usage.costUsd),
    },
    v2Attempts: v2Attempts.map((attempt, index) => ({
      factoryRuns: factoryRuns.filter((run) => run.attemptId === attempt.attemptId),
      usage: { costUsd: v2Usage[index].costUsd },
    })),
  });
  // Verifies only: a verification pipeline's run (BE-3855) is neither a validation nor a validation binding.
  const verifies = factoryRuns.filter((run) => !isLineRunPolicy(run.policyId));
  const validations = verifies.filter((run) => run.status != null && run.tree !== '').map(changeBatchView);
  // Factory runs bound to one of the unit's attempts (1.x: its validation bindings).
  const validationBindings = verifies.filter((run) => run.attemptId != null);
  return { ...unit, repository, attempts, factoryRuns, validationBindings, slot, runs, usage, totals, validations };
}

export type FactoryWorkUnit = Awaited<ReturnType<typeof factoryWorkUnit>>;

/** Work units, newest first; with `repositoryId`, those of that registered repository or with an attempt in it. */
export async function listFactoryWorkUnits(repositoryId?: string): Promise<FactoryWorkUnit[]> {
  let where: Prisma.WorkUnitWhereInput | undefined;
  if (repositoryId) {
    const attempts = await prisma.attempt.findMany({
      where: { repositoryId, workUnitId: { not: null } },
      select: { repositoryKey: true, workUnitId: true },
    });
    where = {
      OR: [
        { repositoryId },
        ...attempts.map((attempt) => ({ repositoryKey: attempt.repositoryKey, workUnitId: attempt.workUnitId as string })),
      ],
    };
  }
  const [units, live] = await Promise.all([
    prisma.workUnit.findMany({ where, orderBy: { sourceUpdatedAt: 'desc' } }),
    loadLiveAttemptIds(),
  ]);
  return Promise.all(units.map((unit) => factoryWorkUnit(unit, live)));
}

export async function getFactoryWorkUnit(repositoryId: string, workUnitId: string) {
  const units = await listFactoryWorkUnits(repositoryId);
  return units.find((unit) => unit.workUnitId === workUnitId) ?? null;
}

export async function getFactoryWorkUnitById(id: string) {
  const record = await prisma.workUnit.findUnique({ where: { id } });
  return record ? factoryWorkUnit(record, await loadLiveAttemptIds()) : null;
}

/** Lightweight work-unit facts for slot headers (tracker / PR links, #340). */
export async function getWorkUnitRef(repositoryId: string, workUnitId: string) {
  const repository = await prisma.repository.findUnique({ where: { id: repositoryId }, select: { id: true, gitRemote: true } });
  const select = { id: true, workUnitId: true, title: true, source: true, sourceUrl: true, relatedLinks: true } as const;
  if (repository) {
    const scoped = await prisma.workUnit.findUnique({
      where: { repositoryKey_workUnitId: { repositoryKey: repositoryKeyFor(repository), workUnitId } },
      select,
    });
    if (scoped) return scoped;
  }
  return prisma.workUnit.findFirst({ where: { repositoryId, workUnitId }, select });
}
