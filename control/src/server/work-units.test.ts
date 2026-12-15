import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * #557: on a Mission Control with 1.x history, the Work list showed torn-down 1.x
 * units as active (their slot rows were never cleared) and the live 2.0 units on
 * the same slots without slot, run time or cost. Real SQLite, the reported shapes.
 */

vi.mock('@/lib/db', async () => {
  const path = await import('path');
  const { clientFor, pushSchema, tempDirectory } = await import('@/server/testing/sqlite-db');
  const file = path.join(tempDirectory('mc-work-units-'), 'control.db');
  pushSchema(file);
  return { prisma: clientFor(file) };
});

vi.mock('@/server/git-worktrees', () => ({
  WORKTREE_MISS_REFRESH_MS: 0,
  listLinkedWorktrees: () => ({ worktrees: [] }),
}));

import { prisma } from '@/lib/db';
import { getAttemptRecord } from '@/server/attempt-record';
import { getFactoryWorkUnitById, listFactoryWorkUnits, loadLiveSlotTotals } from '@/server/work-units';
import { factoryProofsOf } from '@/server/factory-runs';

const KEY = 'github.com/kernoio-benchmark/ghostfolio';
const URL = 'https://github.com/kernoio-benchmark/ghostfolio';

beforeAll(async () => {
  const repo = await prisma.repository.create({ data: { path: '/repos/ghostfolio' } });
  const old = new Date('2026-11-13T16:58:30Z');
  // 1.x: units 7900 and 7852 on slots 1 and 2. Slot rows still say active; the attempts never ended.
  for (const [slotId, workUnitId, attemptId] of [
    [1, '7900', 'old-7900'],
    [2, '7852', 'old-7852'],
  ] as const) {
    await prisma.workUnit.create({
      data: { repositoryKey: KEY, repositoryId: repo.id, workUnitId, sourceCreatedAt: old, sourceUpdatedAt: old },
    });
    await prisma.attempt.create({
      data: {
        attemptId,
        workUnitId,
        repositoryKey: KEY,
        repositoryId: repo.id,
        slotId: String(slotId),
        agentId: slotId,
        startedAt: old,
        sessionKey: `main-7dfee-har-agent-${slotId}`,
        workDir: `/worktrees/main-7dfee-har-agent-${slotId}`,
      },
    });
    await prisma.agentSlot.create({
      data: {
        repositoryId: repo.id,
        slotId,
        active: true,
        workUnitId,
        attemptId,
        occupancyKey: `attempt::${attemptId}`,
        branch: `main-7dfee-har-agent-${slotId}`,
      },
    });
  }

  // 2.0: GF-1 live on slot 1 (an unregistered remote), with a factory run and usage.
  const started = new Date('2026-11-30T22:52:51Z');
  await prisma.workUnit.create({
    data: { repositoryKey: KEY, repositoryUrl: URL, workUnitId: 'GF-1', sourceCreatedAt: started, sourceUpdatedAt: started },
  });
  await prisma.attempt.create({
    data: { attemptId: 'gf-1', workUnitId: 'GF-1', repositoryKey: KEY, repositoryUrl: URL, slotId: '1', agentId: 1, startedAt: started },
  });
  await prisma.factoryRun.create({
    data: {
      factoryRunId: 'run-gf-1',
      attemptId: 'gf-1',
      workUnitId: 'GF-1',
      repositoryKey: KEY,
      tree: 'abc',
      verdict: 'pass',
      startedAt: new Date('2026-11-30T23:00:00Z'),
      finishedAt: new Date('2026-11-30T23:02:00Z'),
    },
  });
  await prisma.usageObservation.create({
    data: {
      repositoryId: repo.id,
      agentTool: 'claude',
      sessionId: 's-1',
      observationKey: 'req-1',
      observedAt: new Date('2026-11-30T23:01:00Z'),
      granularity: 'request',
      source: 'otel',
      producer: 'claude.api_request',
      costUsd: 0.615169,
      attemptId: 'gf-1',
      workUnitId: 'GF-1',
    },
  });

  // 2.0: an earlier GF-0 on slot 2 that never sent its end, then GF-2 launched on slot 2.
  for (const [workUnitId, attemptId, at] of [
    ['GF-0', 'gf-0', '2026-11-29T10:00:00Z'],
    ['GF-2', 'gf-2', '2026-11-30T23:00:08Z'],
  ] as const) {
    const startedAt = new Date(at);
    await prisma.workUnit.create({
      data: { repositoryKey: KEY, repositoryUrl: URL, workUnitId, sourceCreatedAt: startedAt, sourceUpdatedAt: startedAt },
    });
    await prisma.attempt.create({
      data: { attemptId, workUnitId, repositoryKey: KEY, repositoryUrl: URL, slotId: '2', agentId: 2, startedAt },
    });
  }
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('work unit liveness (#557)', () => {
  it('shows a 1.x unit as history, never active, even with its slot row still active', async () => {
    const units = await listFactoryWorkUnits();
    const legacy = units.filter((unit) => unit.workUnitId === '7900' || unit.workUnitId === '7852');
    expect(legacy).toHaveLength(2);
    for (const unit of legacy) expect(unit.slot).toBeNull();
  });

  it('puts the live 2.0 unit on its slot, with its run time and cost', async () => {
    const unit = (await listFactoryWorkUnits()).find((candidate) => candidate.workUnitId === 'GF-1');
    expect(unit?.slot).toMatchObject({ attemptId: 'gf-1', slotId: 1 });
    expect(unit?.totals).toEqual({ durationMs: 120_000, costUsd: 0.615169 });
  });

  it('treats a 2.0 attempt whose slot was launched again as stale', async () => {
    const units = await listFactoryWorkUnits();
    expect(units.find((unit) => unit.workUnitId === 'GF-0')?.slot).toBeNull();
    expect(units.find((unit) => unit.workUnitId === 'GF-2')?.slot).toMatchObject({ attemptId: 'gf-2', slotId: 2 });
  });

  it('counts active slots from live 2.0 attempts, matching the Work list', async () => {
    const units = await listFactoryWorkUnits();
    const totals = await loadLiveSlotTotals();
    expect(totals).toEqual({ slots: 2, repositories: 1 });
    expect(units.filter((unit) => unit.slot).length).toBe(totals.slots);
  });

  it('never marks a 1.x attempt record live from an active slot row', async () => {
    const repo = await prisma.repository.findFirstOrThrow({ where: { path: '/repos/ghostfolio' } });
    const record = await getAttemptRecord(repo.id, 'attempt::old-7900');
    expect(record?.attempt.live).toBe(false);
  });
});

describe('verification pipeline runs are not verifies (BE-3855)', () => {
  it('leaves a pipeline run out of validations and validation bindings, and labels its proof with its policy', async () => {
    const line = await prisma.factoryRun.create({
      data: {
        factoryRunId: 'run-gf-1-security',
        attemptId: 'gf-1',
        workUnitId: 'GF-1',
        repositoryKey: KEY,
        tree: 'abc',
        verdict: 'pass',
        status: 'pass',
        full: false,
        policyId: 'line:security/scan',
        factoryLine: 'security',
        station: 'scan',
        startedAt: new Date('2026-11-30T23:03:00Z'),
        finishedAt: new Date('2026-11-30T23:04:00Z'),
      },
    });
    const unit = await prisma.workUnit.findFirstOrThrow({ where: { workUnitId: 'GF-1' } });

    const view = await getFactoryWorkUnitById(unit.id);

    expect(view?.factoryRuns.map((run) => run.factoryRunId)).toContain('run-gf-1-security');
    expect(view?.validations.map((batch) => batch.validationId)).not.toContain('run-gf-1-security');
    expect(view?.validationBindings.map((run) => run.factoryRunId)).toEqual(['run-gf-1']);
    const [proof] = await factoryProofsOf([line], new Map());
    expect(proof.pipelineName).toBe('line:security/scan');
  });
});
