import { isLineRunPolicy } from '@/lib/run-policy';

/**
 * The three numbers at the top of a work unit: attempts, how many are verified, agent cost.
 *
 * The 2.0 CLI sends only v2 records (attempts, factory runs, usage); the legacy per-repo
 * records it no longer sends stay empty for new work. Read v2 when it exists, and fall back
 * to the legacy numbers for work recorded by 1.x.
 */
export interface WorkUnitHeadline {
  attempts: number;
  verified: number;
  costUsd: number | null;
}

export function workUnitHeadline(input: {
  legacy: WorkUnitHeadline;
  v2Attempts: Array<{
    factoryRuns: Array<{ verdict: string | null; status: string | null; policy?: { id: string | null } }>;
    usage: { costUsd: number | null };
  }>;
}): WorkUnitHeadline {
  const { legacy, v2Attempts } = input;
  if (v2Attempts.length === 0) return legacy;
  const verified = v2Attempts.filter((attempt) =>
    // A verification pipeline's run (BE-3855) is not a verify: it does not make an attempt verified.
    attempt.factoryRuns.some((run) => !isLineRunPolicy(run.policy?.id) && (run.verdict ?? run.status) === 'pass'),
  ).length;
  const costs = v2Attempts.map((attempt) => attempt.usage.costUsd).filter((cost): cost is number => cost != null);
  const costUsd = costs.length > 0 ? Math.round(costs.reduce((sum, cost) => sum + cost, 0) * 1e6) / 1e6 : null;
  return { attempts: v2Attempts.length, verified, costUsd };
}

/** Run time and agent cost of a work unit for the Work list. */
export interface WorkUnitRunTotals {
  durationMs: number;
  costUsd: number | null;
}

/**
 * Same rule as the headline: the 2.0 attempts' factory runs and usage when the unit has
 * 2.0 attempts, else the legacy 1.x run records and session usage (#557).
 */
export function workUnitRunTotals(input: {
  legacy: WorkUnitRunTotals;
  v2Attempts: Array<{
    factoryRuns: Array<{ startedAt: Date; finishedAt: Date | null }>;
    usage: { costUsd: number | null };
  }>;
}): WorkUnitRunTotals {
  const { legacy, v2Attempts } = input;
  if (v2Attempts.length === 0) return legacy;
  const durationMs = v2Attempts
    .flatMap((attempt) => attempt.factoryRuns)
    .reduce((sum, run) => sum + (run.finishedAt ? Math.max(0, run.finishedAt.getTime() - run.startedAt.getTime()) : 0), 0);
  const costs = v2Attempts.map((attempt) => attempt.usage.costUsd).filter((cost): cost is number => cost != null);
  const costUsd = costs.length > 0 ? Math.round(costs.reduce((sum, cost) => sum + cost, 0) * 1e6) / 1e6 : null;
  return { durationMs, costUsd };
}
