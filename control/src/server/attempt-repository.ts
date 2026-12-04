import type { PrismaClient } from '@prisma/client';
import { registeredRepositoryFor } from '@/server/repository-key';

type Db = Pick<
  PrismaClient,
  'repository' | 'agentSlot' | 'attempt' | 'factoryRun' | 'sessionSegment' | 'commitBinding' | 'attestation' | 'workUnit'
>;

/**
 * Give an attempt's records the registered repository they belong to, once it
 * is known. Records arrive in any order and before the slot sync (seconds
 * later) says which registered checkout holds the attempt, so a record of a
 * remote-less checkout, or of a remote several registered checkouts share,
 * is stored without one. This runs when an attempt is written and when a slot
 * sync sets the attempt on a slot; it only fills `repositoryId` where it is
 * still null, never moves a record, and stores nothing about the slot on the
 * records (History is the record, slots are live only).
 */
export async function backfillAttemptRepository(db: Db, attemptId: string | null | undefined): Promise<string | null> {
  if (!attemptId) return null;
  const attempt = await db.attempt.findUnique({
    where: { attemptId },
    select: { id: true, repositoryId: true, repositoryUrl: true, repositoryKey: true, branch: true, workUnitId: true },
  });
  if (!attempt) return null;
  let repositoryId = attempt.repositoryId;
  if (!repositoryId) {
    repositoryId = await registeredRepositoryFor(db, attempt.repositoryUrl, { attemptId, branch: attempt.branch });
    if (!repositoryId) return null;
    await db.attempt.updateMany({ where: { id: attempt.id, repositoryId: null }, data: { repositoryId } });
  }
  const data = { repositoryId };
  await db.factoryRun.updateMany({ where: { attemptId, repositoryId: null }, data });
  await db.sessionSegment.updateMany({ where: { attemptId, repositoryId: null }, data });
  const runs = await db.factoryRun.findMany({ where: { attemptId }, select: { factoryRunId: true } });
  if (runs.length > 0) {
    const factoryRunId = { in: runs.map((run) => run.factoryRunId) };
    await db.commitBinding.updateMany({ where: { factoryRunId, repositoryId: null }, data });
    await db.attestation.updateMany({ where: { factoryRunId, repositoryId: null }, data });
  }
  if (attempt.workUnitId) {
    await db.workUnit.updateMany({
      where: { repositoryKey: attempt.repositoryKey, workUnitId: attempt.workUnitId, repositoryId: null },
      data,
    });
  }
  return repositoryId;
}

/** Best effort: a backfill must never fail an ingest or a slot sync. */
export async function backfillAttemptRepositorySafely(db: Db, attemptId: string | null | undefined): Promise<void> {
  try {
    await backfillAttemptRepository(db, attemptId);
  } catch {
    // the next write of the attempt or slot sync tries again
  }
}
