import { describe, expect, it } from 'vitest';
import { workUnitHeadline, workUnitRunTotals } from './work-unit-headline';

const run = (verdict: string | null, status: string | null = null) => ({ verdict, status });

describe('workUnitHeadline', () => {
  it('reads attempts, verified and cost from v2 factory runs when the 2.0 CLI sent them', () => {
    expect(
      workUnitHeadline({
        legacy: { attempts: 1, verified: 0, costUsd: 0 },
        v2Attempts: [
          { factoryRuns: [run('fail'), run('pass')], usage: { costUsd: 0.62 } },
          { factoryRuns: [run(null, 'fail')], usage: { costUsd: 0.1 } },
        ],
      }),
    ).toEqual({ attempts: 2, verified: 1, costUsd: 0.72 });
  });

  it('does not count an attempt whose only passing run is a verification pipeline run as verified', () => {
    expect(
      workUnitHeadline({
        legacy: { attempts: 0, verified: 0, costUsd: null },
        v2Attempts: [
          { factoryRuns: [{ ...run('pass'), policy: { id: 'line:security/scan' } }, run('fail')], usage: { costUsd: null } },
          { factoryRuns: [{ ...run('pass'), policy: { id: 'har-verify-full' } }], usage: { costUsd: null } },
        ],
      }),
    ).toEqual({ attempts: 2, verified: 1, costUsd: null });
  });

  it('falls back to legacy records when no v2 attempt exists (1.x data)', () => {
    expect(
      workUnitHeadline({ legacy: { attempts: 3, verified: 2, costUsd: 1.5 }, v2Attempts: [] }),
    ).toEqual({ attempts: 3, verified: 2, costUsd: 1.5 });
  });

  it('reports unknown cost when v2 attempts carry no usage', () => {
    expect(
      workUnitHeadline({
        legacy: { attempts: 0, verified: 0, costUsd: null },
        v2Attempts: [{ factoryRuns: [run('pass')], usage: { costUsd: null } }],
      }),
    ).toEqual({ attempts: 1, verified: 1, costUsd: null });
  });
});

describe('workUnitRunTotals (#557)', () => {
  const span = (start: string, end: string | null) => ({ startedAt: new Date(start), finishedAt: end ? new Date(end) : null });

  it('sums the 2.0 attempts\' factory run time and usage cost', () => {
    expect(
      workUnitRunTotals({
        legacy: { durationMs: 999_999, costUsd: 9 },
        v2Attempts: [
          {
            factoryRuns: [span('2026-11-30T23:00:00Z', '2026-11-30T23:01:00Z'), span('2026-11-30T23:05:00Z', null)],
            usage: { costUsd: 0.615169 },
          },
          { factoryRuns: [span('2026-11-30T23:10:00Z', '2026-11-30T23:10:30Z')], usage: { costUsd: null } },
        ],
      }),
    ).toEqual({ durationMs: 90_000, costUsd: 0.615169 });
  });

  it('falls back to the 1.x run records and usage when the unit has no 2.0 attempt', () => {
    expect(workUnitRunTotals({ legacy: { durationMs: 1200, costUsd: 1.5 }, v2Attempts: [] })).toEqual({
      durationMs: 1200,
      costUsd: 1.5,
    });
  });
});
