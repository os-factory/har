import { calcPrice } from '@pydantic/genai-prices';

/**
 * Model pricing from the bundled genai-prices catalog. Free of zod and of the
 * HAR domain schema, so the pure attribution core (`usage-attribution`) can
 * price observations with it.
 */

/**
 * The genai-prices release HAR prices with (`@pydantic/genai-prices`). A
 * receiver stores it on every row it prices (ADR 0005 section 5), so a cost
 * can be explained later. Mission Control's tests check it against the
 * installed package.
 */
export const GENAI_PRICES_VERSION = '0.2.5';
export const GENAI_PRICES_LABEL = `genai-prices@${GENAI_PRICES_VERSION}`;

/** Per-model token and cost fields stored on AgentSessionUsage.modelBreakdown. */
export interface ModelUsageTotals {
  tokensInput?: number;
  tokensOutput?: number;
  tokensCacheRead?: number;
  tokensCacheCreation?: number;
  /**
   * Subset of `tokensCacheCreation` written with the 1-hour TTL
   * (Anthropic `ephemeral_1h_input_tokens`). Absent rows price all cache writes
   * at the 5-minute rate.
   */
  tokensCacheCreation1h?: number;
  tokensTotal?: number;
  /** USD cost for this model row (reported by the agent or estimated via genai-prices). */
  costUsd?: number;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function providerHint(agentTool: string): string | undefined {
  if (agentTool === 'claude_code') return 'anthropic';
  if (agentTool === 'codex') return 'openai';
  if (agentTool === 'cursor') return 'cursor';
  return undefined;
}

/**
 * Map HAR token buckets to genai-prices semantics.
 * genai-prices treats `input_tokens` as the inclusive parent; cache read/write are subsets,
 * and `cache_write_1h_tokens` is a subset of `cache_write_tokens`.
 * Every modelBreakdown producer reports disjoint buckets (uncached input vs cache).
 */
export function toGenaiPricesUsage(totals: ModelUsageTotals): {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens?: number;
} {
  const rawInput = num(totals.tokensInput);
  const cacheRead = num(totals.tokensCacheRead);
  const cacheWrite = num(totals.tokensCacheCreation);
  const rawCacheWrite1h = num(totals.tokensCacheCreation1h);
  const cacheWrite1h =
    cacheWrite > 0 && rawCacheWrite1h > 0
      ? Math.min(rawCacheWrite1h, cacheWrite)
      : 0;
  return {
    input_tokens: rawInput + cacheRead + cacheWrite,
    output_tokens: num(totals.tokensOutput),
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    ...(cacheWrite1h > 0 ? { cache_write_1h_tokens: cacheWrite1h } : {}),
  };
}

/** Cursor prefixes opaque slugs — try stripped and tier aliases against the catalog too. */
export function pricingModelCandidates(modelId: string): string[] {
  const out = [modelId];
  let normalized = modelId;
  if (normalized.startsWith('cursor-')) {
    normalized = normalized.slice('cursor-'.length);
    out.push(normalized);
  }
  if (normalized.endsWith('-high-fast')) {
    out.push(normalized.replace(/-high-fast$/, '-fast'));
  } else if (normalized.endsWith('-high')) {
    out.push(normalized.replace(/-high$/, ''));
  }
  return [...new Set(out)];
}

/**
 * Agent tools whose usage HAR does not price (FE-2058): Cursor's model ids
 * (`default`, `claude-opus-5-5-medium`, `grok-*-high-fast`) do not map to a
 * catalog price HAR can trust, so its rows carry tokens and a null cost until
 * they do: no cost is estimated, served or synced for them.
 */
export const UNPRICED_AGENT_TOOLS: ReadonlySet<string> = new Set(['cursor']);

/** Estimate USD for one model row using bundled genai-prices catalog data. */
export function estimateModelCostUsd(
  modelId: string,
  totals: ModelUsageTotals,
  agentTool: string,
): number | null {
  if (UNPRICED_AGENT_TOOLS.has(agentTool)) return null;
  const usage = toGenaiPricesUsage(totals);
  const tokenSum = usage.input_tokens + usage.output_tokens;
  if (tokenSum <= 0) return null;

  const providerId = providerHint(agentTool);
  for (const candidate of pricingModelCandidates(modelId)) {
    try {
      const result = calcPrice(usage, candidate, providerId ? { providerId } : undefined);
      if (result) return result.total_price;
    } catch {
      continue;
    }
  }
  return null;
}
