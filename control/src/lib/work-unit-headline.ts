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
    factoryRuns: Array<{ verdict: string | null; status: string | null }>;
    usage: { costUsd: number | null };
  }>;
}): WorkUnitHeadline {
  const { legacy, v2Attempts } = input;
  if (v2Attempts.length === 0) return legacy;
  const verified = v2Attempts.filter((attempt) =>
    attempt.factoryRuns.some((run) => (run.verdict ?? run.status) === 'pass'),
  ).length;
  const costs = v2Attempts.map((attempt) => attempt.usage.costUsd).filter((cost): cost is number => cost != null);
  const costUsd = costs.length > 0 ? Math.round(costs.reduce((sum, cost) => sum + cost, 0) * 1e6) / 1e6 : null;
  return { attempts: v2Attempts.length, verified, costUsd };
}
