import {
  enrichUsageWithPricing,
  estimateModelCostUsd,
  pricingModelCandidates,
  toGenaiPricesUsage,
} from '../packages/schemas/src/usage-pricing';
import { generatePricingVectors } from '../packages/schemas/src/pricing-vectors';
import type { AgentSessionUsage } from '../packages/schemas/src/schema';

function usage(overrides: Partial<AgentSessionUsage> = {}): AgentSessionUsage {
  return {
    sessionKey: 'feat/x',
    agentId: 1,
    agentTool: 'claude_code',
    tokensInput: 0,
    tokensOutput: 0,
    tokensCacheRead: 0,
    tokensCacheCreation: 0,
    tokensTotal: 0,
    sources: [],
    harvestVersion: 0,
    firstSeenAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('pricingModelCandidates', () => {
  it('strips cursor- prefix as a fallback candidate', () => {
    expect(pricingModelCandidates('cursor-grok-4.5-high-fast')).toEqual([
      'cursor-grok-4.5-high-fast',
      'grok-4.5-high-fast',
      'grok-4.5-fast',
    ]);
  });

  it('maps -high tier suffixes to genai-prices catalog ids', () => {
    expect(pricingModelCandidates('grok-4.5-high')).toEqual(['grok-4.5-high', 'grok-4.5']);
  });
});

describe('toGenaiPricesUsage', () => {
  it('builds inclusive input_tokens for Claude-style disjoint buckets', () => {
    expect(
      toGenaiPricesUsage({
        tokensInput: 2,
        tokensCacheCreation: 26207,
      }),
    ).toEqual({
      input_tokens: 26209,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 26207,
    });
  });

  it('sums disjoint buckets into the inclusive input parent', () => {
    expect(
      toGenaiPricesUsage({
        tokensInput: 1200,
        tokensCacheRead: 1000,
        tokensCacheCreation: 50,
      }),
    ).toEqual({
      input_tokens: 2250,
      output_tokens: 0,
      cache_read_tokens: 1000,
      cache_write_tokens: 50,
    });
  });

  it('keeps uncached input tokens whole when it exceeds cache reads', () => {
    expect(
      toGenaiPricesUsage({
        tokensInput: 5000,
        tokensCacheRead: 100,
      }),
    ).toEqual({
      input_tokens: 5100,
      output_tokens: 0,
      cache_read_tokens: 100,
      cache_write_tokens: 0,
    });
  });

  it('passes positive tokensCacheCreation1h as cache_write_1h_tokens subset', () => {
    expect(
      toGenaiPricesUsage({
        tokensInput: 100,
        tokensCacheCreation: 1000,
        tokensCacheCreation1h: 400,
      }),
    ).toEqual({
      input_tokens: 1100,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 1000,
      cache_write_1h_tokens: 400,
    });
  });

  it('omits cache_write_1h_tokens when absent, zero, negative, non-finite, or total is zero', () => {
    for (const tokensCacheCreation1h of [undefined, 0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        toGenaiPricesUsage({
          tokensInput: 100,
          tokensCacheCreation: 1000,
          tokensCacheCreation1h,
        }),
      ).not.toHaveProperty('cache_write_1h_tokens');
    }
    expect(
      toGenaiPricesUsage({
        tokensInput: 100,
        tokensCacheCreation: 0,
        tokensCacheCreation1h: 500,
      }),
    ).not.toHaveProperty('cache_write_1h_tokens');
  });

  it('clamps tokensCacheCreation1h to tokensCacheCreation', () => {
    expect(
      toGenaiPricesUsage({
        tokensInput: 100,
        tokensCacheCreation: 500,
        tokensCacheCreation1h: 800,
      }),
    ).toEqual({
      input_tokens: 600,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 500,
      cache_write_1h_tokens: 500,
    });
  });
});

describe('estimateModelCostUsd', () => {
  it('prices anthropic models from per-model token totals', () => {
    const cost = estimateModelCostUsd(
      'claude-opus-4-8',
      {
        tokensInput: 1000,
        tokensOutput: 100,
        tokensCacheRead: 200,
        tokensCacheCreation: 50,
      },
      'claude_code',
    );
    expect(cost).not.toBeNull();
    expect(cost!).toBeGreaterThan(0);
  });

  it('prices Claude cache_creation rows without validation errors', () => {
    const cost = estimateModelCostUsd(
      'claude-opus-4-8',
      {
        tokensInput: 2,
        tokensCacheCreation: 26207,
      },
      'claude_code',
    );
    expect(cost).not.toBeNull();
    expect(cost!).toBeGreaterThan(0);
  });

  it('prices 5-minute and 1-hour cache writes at their respective rates', () => {
    // claude-opus-5-5: input $4, output $20, cache_read $0.20, cache_write $5, cache_write_1h $8 per MTok
    const cost = estimateModelCostUsd(
      'claude-opus-5-5',
      {
        tokensInput: 2_000,
        tokensOutput: 1_000,
        tokensCacheRead: 40_000,
        tokensCacheCreation: 10_000,
        tokensCacheCreation1h: 6_000,
      },
      'claude_code',
    );
    // 2k*4 + 1k*20 + 40k*0.20 + 4k*5 + 6k*8 = 0.008 + 0.02 + 0.008 + 0.02 + 0.048 = 0.104
    expect(cost).toBeCloseTo(0.104, 10);
  });

  it('keeps 5-minute fallback when tokensCacheCreation1h is absent or zero', () => {
    const withoutSplit = estimateModelCostUsd(
      'claude-opus-5-5',
      { tokensInput: 100, tokensCacheCreation: 10_000 },
      'claude_code',
    );
    const withZero = estimateModelCostUsd(
      'claude-opus-5-5',
      { tokensInput: 100, tokensCacheCreation: 10_000, tokensCacheCreation1h: 0 },
      'claude_code',
    );
    expect(withZero).toBe(withoutSplit);
  });

  it('prices malformed tokensCacheCreation1h without returning null', () => {
    const clamped = estimateModelCostUsd(
      'claude-opus-5-5',
      { tokensInput: 100, tokensCacheCreation: 1_000, tokensCacheCreation1h: 2_500 },
      'claude_code',
    );
    const all1h = estimateModelCostUsd(
      'claude-opus-5-5',
      { tokensInput: 100, tokensCacheCreation: 1_000, tokensCacheCreation1h: 1_000 },
      'claude_code',
    );
    expect(clamped).toBe(all1h);
  });

  it('ignores tokensCacheCreation1h for models without a 1-hour rate', () => {
    const base = estimateModelCostUsd(
      'gpt-5',
      { tokensInput: 1_000, tokensOutput: 500, tokensCacheCreation: 1_000 },
      'codex',
    );
    const with1h = estimateModelCostUsd(
      'gpt-5',
      { tokensInput: 1_000, tokensOutput: 500, tokensCacheCreation: 1_000, tokensCacheCreation1h: 500 },
      'codex',
    );
    expect(with1h).toBe(base);
  });

  it('prices tiered >200k 1-hour cache writes on claude-sonnet-4-5', () => {
    // >200k input: input $6, cache_write $7.50, cache_write_1h $12 per MTok
    const cost = estimateModelCostUsd(
      'claude-sonnet-4-5',
      {
        tokensInput: 240_000,
        tokensCacheCreation: 10_000,
        tokensCacheCreation1h: 4_000,
      },
      'claude_code',
    );
    // 240k*6 + 6k*7.5 + 4k*12 = 1.44 + 0.045 + 0.048 = 1.533
    expect(cost).toBeCloseTo(1.533, 10);
  });

  it('returns null when a model is unknown to the catalog', () => {
    expect(
      estimateModelCostUsd(
        'totally-unknown-model-slug',
        { tokensInput: 1000, tokensOutput: 100 },
        'cursor',
      ),
    ).toBeNull();
  });

  // Cursor is unpriced until its model ids map to trusted prices (FE-2058).
  it('does not price cursor-native models', () => {
    expect(estimateModelCostUsd('cursor-grok-4.5-high-fast', { tokensInput: 1000, tokensOutput: 100 }, 'cursor')).toBeNull();
  });

  it('does not price composer models', () => {
    expect(estimateModelCostUsd('composer-2.5', { tokensInput: 10_000, tokensOutput: 1000 }, 'cursor')).toBeNull();
  });
});

describe('enrichUsageWithPricing', () => {
  it('adds per-model and session costUsd from modelBreakdown', () => {
    const enriched = enrichUsageWithPricing(
      usage({
        costUsd: null,
        modelBreakdown: {
          'claude-opus-4-8': {
            tokensInput: 1000,
            tokensOutput: 100,
            tokensTotal: 1100,
          },
        },
      }),
    );
    expect(enriched.costUsd).not.toBeNull();
    expect(enriched.costUsd!).toBeGreaterThan(0);
    const breakdown = enriched.modelBreakdown as Record<string, { costUsd?: number }>;
    expect(breakdown['claude-opus-4-8'].costUsd).toBeGreaterThan(0);
  });

  it('estimates no cost for a Cursor row, keeping its tokens (FE-2058)', () => {
    const row = usage({
      agentTool: 'cursor',
      costUsd: null,
      tokensTotal: 1100,
      modelBreakdown: { 'composer-2.5': { tokensInput: 1000, tokensOutput: 100, tokensTotal: 1100 } },
    });
    expect(enrichUsageWithPricing(row)).toEqual(row);
  });

  it('keeps agent-reported session cost when it exceeds the estimate', () => {
    const enriched = enrichUsageWithPricing(
      usage({
        costUsd: 9.99,
        modelBreakdown: {
          'claude-opus-4-8': { tokensInput: 100, tokensOutput: 10, tokensTotal: 110 },
        },
      }),
    );
    expect(enriched.costUsd).toBe(9.99);
  });

  it('re-prices a breakdown whose tokens grew past its stored per-model cost', () => {
    const first = enrichUsageWithPricing(
      usage({
        modelBreakdown: {
          'claude-opus-5-5': { tokensInput: 1000, tokensOutput: 100, tokensTotal: 1100 },
        },
      }),
    );
    const storedCost = (first.modelBreakdown as Record<string, { costUsd: number }>)['claude-opus-5-5']
      .costUsd;

    // What Mission Control merges on the next sync: more tokens, old cost.
    const resynced = enrichUsageWithPricing(
      usage({
        modelBreakdown: {
          'claude-opus-5-5': {
            tokensInput: 10_000,
            tokensOutput: 1000,
            tokensTotal: 11_000,
            costUsd: storedCost,
          },
        },
      }),
    );
    expect(resynced.costUsd!).toBeGreaterThan(first.costUsd!);
  });

  it('keeps a per-model cost that is higher than the estimate', () => {
    const enriched = enrichUsageWithPricing(
      usage({
        modelBreakdown: {
          'claude-opus-5-5': { tokensInput: 10, tokensOutput: 1, tokensTotal: 11, costUsd: 5 },
        },
      }),
    );
    expect(enriched.costUsd).toBe(5);
  });

  it('passes through rows without modelBreakdown', () => {
    const row = usage({ costUsd: null });
    expect(enrichUsageWithPricing(row)).toBe(row);
  });

  it('prices modelBreakdown rows carrying tokensCacheCreation1h at the 1-hour rate', () => {
    const fiveMin = enrichUsageWithPricing(
      usage({
        costUsd: null,
        modelBreakdown: {
          'claude-opus-5-5': {
            tokensInput: 2_000,
            tokensOutput: 1_000,
            tokensCacheCreation: 10_000,
            tokensTotal: 13_000,
          },
        },
      }),
    );
    const oneHour = enrichUsageWithPricing(
      usage({
        costUsd: null,
        modelBreakdown: {
          'claude-opus-5-5': {
            tokensInput: 2_000,
            tokensOutput: 1_000,
            tokensCacheCreation: 10_000,
            tokensCacheCreation1h: 10_000,
            tokensTotal: 13_000,
          },
        },
      }),
    );
    // 10k * ($8 - $5) / 1M = $0.03 higher
    expect(oneHour.costUsd! - fiveMin.costUsd!).toBeCloseTo(0.03, 10);
  });
});

describe('Claude Opus 5.5 pricing', () => {
  // Real `claude_code.api_request` events: the cost Claude Code reported for
  // each request. genai-prices < 0.2 matched `claude-opus-5-5` by prefix to
  // Opus 5 and estimated about twice these.
  const reported = [
    { tokensInput: 2, tokensCacheRead: 358_381, tokensCacheCreation: 315, tokensOutput: 383, costUsd: 0.0818642 },
    { tokensInput: 2, tokensCacheRead: 172_535, tokensCacheCreation: 634, tokensOutput: 256, costUsd: 0.044707 },
    { tokensInput: 2, tokensCacheRead: 114_228, tokensCacheCreation: 1_102, tokensOutput: 810, costUsd: 0.0478696 },
  ];

  it.each(reported)('estimates within 10% of the reported cost ($costUsd)', ({ costUsd, ...totals }) => {
    const estimate = estimateModelCostUsd('claude-opus-5-5', totals, 'claude_code');
    expect(estimate).not.toBeNull();
    expect(Math.abs(estimate! - costUsd) / costUsd).toBeLessThan(0.1);
  });

  it.each(reported)('matches the reported cost ($costUsd) when cache writes are 1-hour TTL', ({ costUsd, ...totals }) => {
    const estimate = estimateModelCostUsd(
      'claude-opus-5-5',
      { ...totals, tokensCacheCreation1h: totals.tokensCacheCreation },
      'claude_code',
    );
    expect(estimate).toBeCloseTo(costUsd, 10);
  });
});

describe('pricing vectors', () => {
  it('includes 1-hour cache-write vectors priced higher than 5-minute writes', () => {
    const vectors = generatePricingVectors();
    const with1h = vectors.filter((v) => (v.tokensCacheCreation1h ?? 0) > 0);
    expect(with1h.length).toBeGreaterThanOrEqual(2);
    for (const vector of with1h) {
      const as5m = estimateModelCostUsd(
        vector.model,
        {
          tokensInput: vector.tokensInput,
          tokensOutput: vector.tokensOutput,
          tokensCacheRead: vector.tokensCacheRead,
          tokensCacheCreation: vector.tokensCacheCreation,
        },
        vector.provider,
      );
      expect(vector.expectedCostUsd).not.toBeNull();
      expect(vector.expectedCostUsd!).toBeGreaterThan(as5m!);
    }
  });
});
