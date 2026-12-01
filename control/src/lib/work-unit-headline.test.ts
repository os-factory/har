import { describe, expect, it } from 'vitest';
import { workUnitHeadline } from './work-unit-headline';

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
