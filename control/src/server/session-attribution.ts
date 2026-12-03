import { Prisma } from '@prisma/client';
import type { AgentSessionUsage as AgentSessionUsageRow } from '@prisma/client';
import {
  SyncSessionBindingsInputSchema,
  SyncUsageObservationsInputSchema,
  USAGE_HARVEST_VERSION,
  type SessionBindingKind,
  type SessionSlotBinding,
  type UsageObservation,
  legacyRowSuperseded,
  UNPRICED_AGENT_TOOLS,
  GENAI_PRICES_LABEL,
  estimateModelCostUsd,
  mergeRepeatedObservation,
  producerFamily,
  runningTotalDelta,
  subtractTotals,
  type TokenTotals,
  observationCoverage,
  occupancyEventsFromContext,
  projectUsage,
  type ObservationFact,
  type OccupancyEvent,
  type SlotUsageBucket,
  type TimelineBinding,
  type UsageBucket,
} from '@har/schemas';
import { prisma } from '@/lib/db';
import { attemptIdFromOccupancyKey } from '@/server/occupancy';
import { repositoryOfPlaceAt } from '@/server/otel-attribution';
import { findTimelinePoints, timelinePointKey } from '@/server/timeline-points';

/**
 * Storage and read model of session → slot attribution (ADR 0003).
 *
 * Bindings and usage observations are stored as facts. Slot usage is never
 * written: every read derives it from the facts through the pure core in
 * `@har/schemas` (`usage-attribution`, shared with har-portal), so late evidence corrects earlier attribution.
 */

// ---------------------------------------------------------------------------
// Bindings

export type BindingOrigin = 'sync' | 'otel';

export interface BindingInput {
  agentTool: string;
  sessionId: string;
  subagentId?: string | null;
  kind: SessionBindingKind;
  slotId: number;
  occupancyKey?: string | null;
  branch?: string | null;
  at: Date;
}

/**
 * A binding that names a slot's branch but no occupancy belongs to the slot's
 * current occupancy when that occupancy is on the same branch — the branch
 * carries a per-occupancy suffix, so this is evidence, not a guess.
 */
async function withOccupancy(repositoryId: string, binding: BindingInput): Promise<BindingInput> {
  if (binding.occupancyKey || !binding.branch) return binding;
  const slot = await prisma.agentSlot.findUnique({
    where: { repositoryId_slotId: { repositoryId, slotId: binding.slotId } },
    select: { branch: true, occupancyKey: true },
  });
  return slot?.occupancyKey && slot.branch === binding.branch
    ? { ...binding, occupancyKey: slot.occupancyKey }
    : binding;
}

/** Idempotent per (agentTool, sessionId, subagentId, kind, slotId, at). Returns how many were new. */
export async function recordBindings(
  repositoryId: string,
  bindings: BindingInput[],
  origin: BindingOrigin,
): Promise<{ synced: number; created: number }> {
  let created = 0;
  for (const raw of bindings) {
    const binding = await withOccupancy(repositoryId, raw);
    const subagentId = binding.subagentId ?? '';
    const segmentKey = timelinePointKey({ repositoryId, ...binding, subagentId });
    const existing = await prisma.sessionSegment.findUnique({
      where: { segmentKey },
      select: { id: true, occupancyKey: true, branch: true },
    });
    if (existing) {
      // A repeat may only add what the first copy lacked.
      if ((!existing.occupancyKey && binding.occupancyKey) || (!existing.branch && binding.branch)) {
        await prisma.sessionSegment.update({
          where: { id: existing.id },
          data: {
            occupancyKey: existing.occupancyKey ?? binding.occupancyKey ?? null,
            branch: existing.branch ?? binding.branch ?? null,
          },
        });
      }
      continue;
    }
    try {
      await prisma.sessionSegment.create({
        data: {
          segmentKey,
          repositoryId,
          agentTool: binding.agentTool,
          sessionId: binding.sessionId,
          subagentId,
          kind: binding.kind,
          slotId: binding.slotId,
          occupancyKey: binding.occupancyKey ?? null,
          branch: binding.branch ?? null,
          from: binding.at,
          origin,
        },
      });
      created += 1;
    } catch (error) {
      // A concurrent delivery of the same binding won the insert.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
    }
  }
  return { synced: bindings.length, created };
}

export function bindingInputFromContract(binding: SessionSlotBinding): BindingInput {
  return {
    agentTool: binding.agentTool,
    sessionId: binding.sessionId,
    subagentId: binding.subagentId ?? null,
    kind: binding.kind,
    slotId: binding.slotId,
    occupancyKey: binding.occupancyKey ?? null,
    branch: binding.branch ?? null,
    at: new Date(binding.at),
  };
}

export async function syncSessionBindings(repositoryId: string, input: unknown) {
  const { bindings } = SyncSessionBindingsInputSchema.parse(input);
  return recordBindings(repositoryId, bindings.map(bindingInputFromContract), 'sync');
}

export interface SessionBindingFilter {
  agentTool?: string;
  sessionId?: string;
}

export async function listSessionBindings(repositoryId: string, filter: SessionBindingFilter = {}) {
  const rows = await findTimelinePoints({ repositoryId, ...filter }, [{ from: 'asc' }, { createdAt: 'asc' }]);
  return rows.map(bindingView);
}

function bindingView(row: {
  agentTool: string;
  sessionId: string;
  subagentId: string;
  kind: string;
  slotId: number;
  occupancyKey: string | null;
  branch: string | null;
  at: Date;
  origin: string;
}) {
  return {
    agentTool: row.agentTool,
    sessionId: row.sessionId,
    ...(row.subagentId ? { subagentId: row.subagentId } : {}),
    kind: row.kind as SessionBindingKind,
    slotId: row.slotId,
    ...(row.occupancyKey ? { occupancyKey: row.occupancyKey } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    at: row.at.toISOString(),
    origin: row.origin,
  };
}

// ---------------------------------------------------------------------------
// Observations

export interface ObservationInput {
  agentTool: string;
  sessionId: string;
  subagentId?: string | null;
  observationKey: string;
  observedAt: Date;
  granularity: string;
  source: 'otel' | 'harvest';
  producer: string;
  model?: string | null;
  tokensInput?: number;
  tokensOutput?: number;
  tokensCacheRead?: number;
  tokensCacheCreation?: number;
  costUsd?: number | null;
  /** Stamped telemetry attributes (`factory.*`, ADR 0004 section 3), lifted out for the work unit view. */
  workUnitId?: string | null;
  attemptId?: string | null;
  factoryRunId?: string | null;
  /**
   * The session running total the provider reported at this unit (Codex hooks).
   * The unit's own usage is then its difference from the previous unit of the
   * same producer and session, computed when stored; token fields are ignored.
   */
  runningTotal?: TokenTotals;
}

function toBigInt(value: number | undefined): bigint {
  return BigInt(Math.max(0, Math.floor(Number(value ?? 0) || 0)));
}

export { mergeRepeatedObservation };

const STORED_OBSERVATION = {
  id: true,
  producer: true,
  source: true,
  costUsd: true,
  costSource: true,
  model: true,
  granularity: true,
  subagentId: true,
  observedAt: true,
  tokensInput: true,
  tokensOutput: true,
  tokensCacheRead: true,
  tokensCacheCreation: true,
  attemptId: true,
  workUnitId: true,
  factoryRunId: true,
} as const;

type StoredObservation = {
  id: string;
  producer: string;
  source: string;
  costUsd: Prisma.Decimal | number | null;
  costSource: string | null;
  model: string | null;
  granularity: string;
  subagentId: string;
  observedAt: Date;
  tokensInput: bigint | number;
  tokensOutput: bigint | number;
  tokensCacheRead: bigint | number;
  tokensCacheCreation: bigint | number;
  attemptId: string | null;
  workUnitId: string | null;
  factoryRunId: string | null;
};

function observationIdentity(observation: Pick<ObservationInput, 'agentTool' | 'sessionId' | 'observationKey'>): string {
  return `${observation.agentTool}\0${observation.sessionId}\0${observation.observationKey}`;
}

function sameToken(stored: bigint | number, incoming: bigint): boolean {
  return BigInt(stored) === incoming;
}

/**
 * A repeat that already matches, including a cost that was priced on the way
 * in. A running total is never treated as unchanged: its reported total is
 * what the next unit's delta is taken from.
 */
function observationUnchanged(
  existing: StoredObservation,
  data: {
    producer: string;
    source: string;
    model: string | null;
    granularity: string;
    subagentId: string;
    observedAt: Date;
    tokensInput: bigint;
    tokensOutput: bigint;
    tokensCacheRead: bigint;
    tokensCacheCreation: bigint;
  },
  observation: ObservationInput,
  mergeCost: number | null,
): boolean {
  if (existing.costSource !== 'reported' && existing.costSource !== 'estimated') return false;
  const storedCost = existing.costUsd == null ? null : Number(existing.costUsd);
  // A reported cost is part of the fact. An estimate stays only while the
  // repeat still carries no cost of its own — that repeat would otherwise
  // wipe the estimate and price the row again.
  if (existing.costSource === 'reported' ? storedCost !== mergeCost : mergeCost != null) return false;
  if (observation.attemptId && !existing.attemptId) return false;
  if (observation.workUnitId && !existing.workUnitId) return false;
  if (observation.factoryRunId && !existing.factoryRunId) return false;
  return (
    existing.producer === data.producer &&
    existing.source === data.source &&
    existing.model === data.model &&
    existing.granularity === data.granularity &&
    existing.subagentId === data.subagentId &&
    existing.observedAt.getTime() === data.observedAt.getTime() &&
    sameToken(existing.tokensInput, data.tokensInput) &&
    sameToken(existing.tokensOutput, data.tokensOutput) &&
    sameToken(existing.tokensCacheRead, data.tokensCacheRead) &&
    sameToken(existing.tokensCacheCreation, data.tokensCacheCreation)
  );
}

const PREFETCH_CHUNK = 400;

async function prefetchObservations(
  repositoryId: string,
  observations: ObservationInput[],
): Promise<Map<string, StoredObservation>> {
  const found = new Map<string, StoredObservation>();
  if (observations.length === 0) return found;
  const sessions = new Map<string, { agentTool: string; sessionId: string }>();
  for (const row of observations) {
    sessions.set(`${row.agentTool}\0${row.sessionId}`, { agentTool: row.agentTool, sessionId: row.sessionId });
  }
  const keys = [...new Set(observations.map((row) => row.observationKey))];
  for (let offset = 0; offset < keys.length; offset += PREFETCH_CHUNK) {
    const rows = await prisma.usageObservation.findMany({
      where: {
        repositoryId,
        OR: [...sessions.values()],
        observationKey: { in: keys.slice(offset, offset + PREFETCH_CHUNK) },
      },
      select: { ...STORED_OBSERVATION, agentTool: true, sessionId: true, observationKey: true },
    });
    for (const row of rows) found.set(observationIdentity(row), row);
  }
  return found;
}

/**
 * Price a stored observation at ingest (ADR 0005 section 5): a cost the
 * provider reported is kept as reported; otherwise the tokens are priced with
 * genai-prices and the row records which release priced it. Unpriced tools and
 * unknown models keep a null cost.
 */
export function observationPricing(row: {
  agentTool: string;
  model: string | null;
  tokensInput: bigint | number;
  tokensOutput: bigint | number;
  tokensCacheRead: bigint | number;
  tokensCacheCreation: bigint | number;
  costUsd: Prisma.Decimal | number | null;
  costSource: string | null;
}): { costUsd: number | null; costSource: 'reported' | 'estimated' | null; pricedWith: string | null } {
  if (row.costSource === 'reported' && row.costUsd != null) {
    return { costUsd: Number(row.costUsd), costSource: 'reported', pricedWith: null };
  }
  const estimate = row.model
    ? estimateModelCostUsd(
        row.model,
        {
          tokensInput: Number(row.tokensInput),
          tokensOutput: Number(row.tokensOutput),
          tokensCacheRead: Number(row.tokensCacheRead),
          tokensCacheCreation: Number(row.tokensCacheCreation),
        },
        row.agentTool,
      )
    : null;
  return estimate == null
    ? { costUsd: null, costSource: null, pricedWith: null }
    : { costUsd: estimate, costSource: 'estimated', pricedWith: GENAI_PRICES_LABEL };
}

async function priceStoredObservation(id: string): Promise<void> {
  const row = await prisma.usageObservation.findUnique({
    where: { id },
    select: {
      agentTool: true,
      model: true,
      tokensInput: true,
      tokensOutput: true,
      tokensCacheRead: true,
      tokensCacheCreation: true,
      costUsd: true,
      costSource: true,
      pricedWith: true,
    },
  });
  if (!row || row.costSource === 'reported') return;
  const priced = observationPricing(row);
  const sameCost = (row.costUsd == null ? null : Number(row.costUsd)) === priced.costUsd;
  if (sameCost && row.costSource === priced.costSource && row.pricedWith === priced.pricedWith) return;
  await prisma.usageObservation.update({
    where: { id },
    data: {
      costUsd: priced.costUsd == null ? null : new Prisma.Decimal(priced.costUsd),
      costSource: priced.costSource,
      pricedWith: priced.pricedWith,
    },
  });
}

/**
 * One request = one place = one repository (FE-2058): the copy another
 * repository holds. When `repositoryId` is the request's place, that copy —
 * stored before the place was known — moves here, and the session's remaining
 * rows there are touched so its next sync replaces them. Otherwise the first
 * holder keeps it: a repository that only harvested the request never takes it.
 */
async function storedElsewhere(repositoryId: string, observation: ObservationInput, placed: boolean) {
  const session = { agentTool: observation.agentTool, sessionId: observation.sessionId };
  const elsewhere = await prisma.usageObservation.findFirst({
    where: { ...session, observationKey: observation.observationKey, repositoryId: { not: repositoryId } },
    select: { ...STORED_OBSERVATION, repositoryId: true },
  });
  if (!elsewhere) return null;
  const { repositoryId: from, ...stored } = elsewhere;
  if (placed) {
    await prisma.usageObservation.update({ where: { id: stored.id }, data: { repositoryId } });
    await prisma.usageObservation.updateMany({ where: { ...session, repositoryId: from }, data: { updatedAt: new Date() } });
  }
  return stored;
}

/**
 * Idempotent per (agentTool, sessionId, observationKey) across repositories;
 * repeats merge by `mergeRepeatedObservation`. `placed`: `repositoryId` is the
 * repository of the request's place, not only one that posted it.
 */
export async function recordObservations(
  repositoryId: string,
  observations: ObservationInput[],
  { placed = true, signal }: { placed?: boolean; signal?: AbortSignal } = {},
): Promise<{ synced: number; created: number }> {
  const known = await prefetchObservations(repositoryId, observations);
  let created = 0;
  let processed = 0;
  for (const observation of observations) {
    if (signal?.aborted) break;
    processed += 1;
    const incomingCost =
      observation.costUsd == null || !Number.isFinite(observation.costUsd) ? null : observation.costUsd;
    const data = {
      subagentId: observation.subagentId ?? '',
      observedAt: observation.observedAt,
      granularity: observation.granularity,
      source: observation.source,
      producer: observation.producer,
      model: observation.model ?? null,
      tokensInput: toBigInt(observation.tokensInput),
      tokensOutput: toBigInt(observation.tokensOutput),
      tokensCacheRead: toBigInt(observation.tokensCacheRead),
      tokensCacheCreation: toBigInt(observation.tokensCacheCreation),
      costUsd: incomingCost == null ? null : new Prisma.Decimal(incomingCost),
      costSource: incomingCost == null ? null : 'reported',
      pricedWith: null,
      ...(observation.workUnitId ? { workUnitId: observation.workUnitId } : {}),
      ...(observation.attemptId ? { attemptId: observation.attemptId } : {}),
      ...(observation.factoryRunId ? { factoryRunId: observation.factoryRunId } : {}),
      reportedTotals: observation.runningTotal
        ? (observation.runningTotal as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      reportsTotal: Boolean(observation.runningTotal),
    };
    const where = {
      repositoryId_agentTool_sessionId_observationKey: {
        repositoryId,
        agentTool: observation.agentTool,
        sessionId: observation.sessionId,
        observationKey: observation.observationKey,
      },
    };
    const identity = observationIdentity(observation);
    let existing = known.get(identity) ?? null;
    if (!existing) {
      existing =
        ((await prisma.usageObservation.findUnique({ where, select: STORED_OBSERVATION })) as StoredObservation | null) ??
        (await storedElsewhere(repositoryId, observation, placed));
      if (existing) known.set(identity, existing);
    }
    if (existing) {
      // Only a reported cost takes part in the merge; an estimate is recomputed from the merged tokens.
      const reported = existing.costSource === 'reported' && existing.costUsd != null ? Number(existing.costUsd) : null;
      const merge = mergeRepeatedObservation(
        { ...existing, costUsd: reported },
        { producer: observation.producer, source: observation.source, costUsd: incomingCost },
      );
      if (merge) {
        if (merge.replace && observation.runningTotal) {
          Object.assign(data, tokenColumns(await runningTotalUnit(observation, observation.runningTotal)));
        }
        const unchanged =
          merge.replace &&
          !observation.runningTotal &&
          observationUnchanged(existing, data, observation, merge.costUsd);
        if (!unchanged) {
          const cost = {
            costUsd: merge.costUsd == null ? null : new Prisma.Decimal(merge.costUsd),
            costSource: merge.costUsd == null ? null : 'reported',
            pricedWith: null,
          };
          await prisma.usageObservation.update({
            where: { id: existing.id },
            data: merge.replace ? { ...data, ...cost } : cost,
          });
          await priceStoredObservation(existing.id);
        }
      } else if (observation.attemptId || observation.workUnitId || observation.factoryRunId) {
        await prisma.usageObservation.updateMany({
          where: { id: existing.id, attemptId: null },
          data: {
            attemptId: observation.attemptId ?? null,
            workUnitId: observation.workUnitId ?? null,
            factoryRunId: observation.factoryRunId ?? null,
          },
        });
      }
      continue;
    }
    if (observation.runningTotal) {
      Object.assign(data, tokenColumns(await runningTotalUnit(observation, observation.runningTotal)));
    }
    try {
      const createdRow = await prisma.usageObservation.create({
        data: {
          repositoryId,
          agentTool: observation.agentTool,
          sessionId: observation.sessionId,
          observationKey: observation.observationKey,
          ...data,
        },
        select: { id: true },
      });
      created += 1;
      await priceStoredObservation(createdRow.id);
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
    }
    await refreshNextRunningTotalUnit(observation);
  }
  return { synced: signal?.aborted ? processed : observations.length, created };
}

function tokenColumns(totals: TokenTotals) {
  return {
    tokensInput: toBigInt(totals.tokensInput),
    tokensOutput: toBigInt(totals.tokensOutput),
    tokensCacheRead: toBigInt(totals.tokensCacheRead),
    tokensCacheCreation: toBigInt(totals.tokensCacheCreation),
  };
}

function asTokenTotals(value: Prisma.JsonValue | null): TokenTotals | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const n = (key: string) => (typeof record[key] === 'number' ? (record[key] as number) : 0);
  return {
    tokensInput: n('tokensInput'),
    tokensOutput: n('tokensOutput'),
    tokensCacheRead: n('tokensCacheRead'),
    tokensCacheCreation: n('tokensCacheCreation'),
  };
}

interface SeriesUnit {
  agentTool: string;
  sessionId: string;
  producer: string;
  observationKey: string;
  observedAt: Date;
}

/**
 * This unit's own usage from its running total: the difference from the
 * previous unit that reported a total, less the units of the same keyspace
 * stored in between without one (turns only the harvest saw). The first
 * reported total of a session is thus not double-counted against harvested
 * turns before it. The series is the session's, in whichever repositories its
 * units were placed (FE-2058).
 */
async function runningTotalUnit(unit: SeriesUnit, total: TokenTotals): Promise<TokenTotals> {
  const sameSession = { agentTool: unit.agentTool, sessionId: unit.sessionId };
  const previous = await prisma.usageObservation.findFirst({
    where: {
      ...sameSession,
      producer: unit.producer,
      reportsTotal: true,
      observationKey: { not: unit.observationKey },
      observedAt: { lte: unit.observedAt },
    },
    orderBy: [{ observedAt: 'desc' }, { observationKey: 'desc' }],
    select: { reportedTotals: true, observedAt: true },
  });
  const family = producerFamily(unit.agentTool, unit.producer);
  const between = (
    await prisma.usageObservation.findMany({
      where: {
        ...sameSession,
        reportsTotal: false,
        observationKey: { not: unit.observationKey },
        observedAt: { lt: unit.observedAt, ...(previous ? { gt: previous.observedAt } : {}) },
      },
      select: { producer: true, tokensInput: true, tokensOutput: true, tokensCacheRead: true, tokensCacheCreation: true },
    })
  )
    .filter((row) => producerFamily(unit.agentTool, row.producer) === family)
    .map((row) => ({
      tokensInput: Number(row.tokensInput),
      tokensOutput: Number(row.tokensOutput),
      tokensCacheRead: Number(row.tokensCacheRead),
      tokensCacheCreation: Number(row.tokensCacheCreation),
    }));
  return subtractTotals(runningTotalDelta(previous ? asTokenTotals(previous.reportedTotals) : null, total), between);
}

/**
 * A unit stored before a later unit that reported a running total changes what
 * that later unit's own usage is: recompute it, so out-of-order delivery and
 * late harvests never count the same tokens twice.
 */
async function refreshNextRunningTotalUnit(unit: SeriesUnit): Promise<void> {
  const family = producerFamily(unit.agentTool, unit.producer);
  const candidates = await prisma.usageObservation.findMany({
    where: {
      agentTool: unit.agentTool,
      sessionId: unit.sessionId,
      reportsTotal: true,
      observedAt: { gt: unit.observedAt },
    },
    orderBy: [{ observedAt: 'asc' }, { observationKey: 'asc' }],
    take: 20,
    select: { id: true, producer: true, observationKey: true, observedAt: true, reportedTotals: true },
  });
  const next = candidates.find((row) => producerFamily(unit.agentTool, row.producer) === family);
  const nextTotal = next ? asTokenTotals(next.reportedTotals) : null;
  if (!next || !nextTotal) return;
  const own = await runningTotalUnit(
    { agentTool: unit.agentTool, sessionId: unit.sessionId, producer: next.producer, observationKey: next.observationKey, observedAt: next.observedAt },
    nextTotal,
  );
  await prisma.usageObservation.update({ where: { id: next.id }, data: tokenColumns(own) });
  await priceStoredObservation(next.id);
}

export function observationInputFromContract(observation: UsageObservation): ObservationInput {
  return {
    agentTool: observation.agentTool,
    sessionId: observation.sessionId,
    subagentId: observation.subagentId ?? null,
    observationKey: observation.observationKey,
    observedAt: new Date(observation.observedAt),
    granularity: observation.granularity,
    source: observation.source,
    // Posted observations are their own stream. Where they share keys with a
    // live stream (Claude request ids) they merge per key; otherwise the two
    // de-duplicate by time window (see `dedupeProducers`).
    producer: `sync.${observation.source}`,
    model: observation.model ?? null,
    tokensInput: observation.tokensInput,
    tokensOutput: observation.tokensOutput,
    tokensCacheRead: observation.tokensCacheRead,
    tokensCacheCreation: observation.tokensCacheCreation,
    costUsd: observation.costUsd ?? null,
  };
}

/**
 * Observations the CLI harvested for a repository. Each request is stored in
 * the repository of its session's place at its time (FE-2058) — a session may
 * span repositories, and each one harvesting it posts all of its requests —
 * and with no place known then, where it is already held, else in this one.
 */
export async function syncUsageObservations(repositoryId: string, input: unknown) {
  const { observations } = SyncUsageObservationsInputSchema.parse(input);
  let created = 0;
  for (const contract of observations) {
    const observation = observationInputFromContract(contract);
    const place = await repositoryOfPlaceAt(contract, observation.observedAt);
    created += (await recordObservations(place ?? repositoryId, [observation], { placed: place !== null })).created;
  }
  return { synced: observations.length, created };
}

export interface UsageObservationFilter {
  agentTool?: string;
  sessionId?: string;
  since?: Date;
}

export async function listUsageObservations(
  repositoryId: string,
  filter: UsageObservationFilter = {},
  limit = 1000,
) {
  const rows = await prisma.usageObservation.findMany({
    where: {
      repositoryId,
      ...(filter.agentTool ? { agentTool: filter.agentTool } : {}),
      ...(filter.sessionId ? { sessionId: filter.sessionId } : {}),
      ...(filter.since ? { observedAt: { gte: filter.since } } : {}),
    },
    orderBy: [{ observedAt: 'asc' }, { id: 'asc' }],
    take: limit,
  });
  return rows.map(observationView);
}

function observationView(row: {
  agentTool: string;
  sessionId: string;
  subagentId: string;
  observationKey: string;
  observedAt: Date;
  granularity: string;
  source: string;
  producer: string;
  model: string | null;
  tokensInput: bigint;
  tokensOutput: bigint;
  tokensCacheRead: bigint;
  tokensCacheCreation: bigint;
  costUsd: Prisma.Decimal | null;
  reportedTotals: Prisma.JsonValue | null;
}) {
  return {
    agentTool: row.agentTool,
    sessionId: row.sessionId,
    ...(row.subagentId ? { subagentId: row.subagentId } : {}),
    observationKey: row.observationKey,
    observedAt: row.observedAt.toISOString(),
    granularity: row.granularity,
    source: row.source,
    producer: row.producer,
    ...(row.model ? { model: row.model } : {}),
    tokensInput: Number(row.tokensInput),
    tokensOutput: Number(row.tokensOutput),
    tokensCacheRead: Number(row.tokensCacheRead),
    tokensCacheCreation: Number(row.tokensCacheCreation),
    ...(row.costUsd != null ? { costUsd: Number(row.costUsd) } : {}),
    ...(row.reportedTotals ? { reportedTotals: row.reportedTotals } : {}),
  };
}

// ---------------------------------------------------------------------------
// Read model: the projection, merged with legacy session totals

/**
 * A legacy row of an unpriced agent tool keeps its tokens and loses every cost:
 * rows stored before the tool was unpriced still carry an estimate (FE-2058).
 */
function withoutUnpricedCost(row: AgentSessionUsageRow): AgentSessionUsageRow {
  if (!UNPRICED_AGENT_TOOLS.has(row.agentTool)) return row;
  const breakdown = row.modelBreakdown;
  const modelBreakdown =
    breakdown && typeof breakdown === 'object' && !Array.isArray(breakdown)
      ? Object.fromEntries(
          Object.entries(breakdown).map(([model, totals]) => [
            model,
            totals && typeof totals === 'object' && !Array.isArray(totals) ? { ...totals, costUsd: null } : totals,
          ]),
        )
      : breakdown;
  return { ...row, costUsd: null, costSource: null, modelBreakdown };
}

/** Same shape as a stored `AgentSessionUsage` row, so every usage reader takes either. */
export type UsageRowView = Omit<AgentSessionUsageRow, 'sources'> & {
  sources: string[];
  /** `observations`: derived from the timeline; `legacy`: a stored session total. */
  origin: 'observations' | 'legacy';
  /**
   * Last time anything this row is derived from was stored: the latest
   * observation write or binding of its session (a late harvest or launch
   * record changes a session's split without a newer `lastSeenAt`). A mirror
   * re-reads every row of a session whose `changedAt` passed its watermark.
   */
  changedAt: Date;
};

export interface UnassignedUsageView {
  repositoryId: string;
  agentTool: string;
  sessionId: string;
  /** The non-slot git worktree this usage happened in; null for the main checkout or when only its branch is known. */
  workDir: string | null;
  /** That worktree's branch; null for the main checkout. */
  branch: string | null;
  tokensInput: number;
  tokensOutput: number;
  tokensCacheRead: number;
  tokensCacheCreation: number;
  tokensTotal: number;
  costUsd: number | null;
  costSource: string | null;
  observationCount: number;
  modelBreakdown: Record<string, unknown>;
  sources: string[];
  harvestVersion: number;
  /** False when the provider reported only a session total and no unit of it has been observed. */
  itemized: boolean;
  firstSeenAt: Date;
  lastSeenAt: Date;
  /** See `UsageRowView.changedAt`. */
  changedAt: Date;
}

export interface SessionCrossCheck {
  repositoryId: string;
  agentTool: string;
  sessionId: string;
  /** Sum of the session's observations, assigned and unassigned. */
  observedCostUsd: number | null;
  /** What the provider reported as the session total. */
  reportedCostUsd: number | null;
  observationCount: number;
}

export interface UsageView {
  rows: UsageRowView[];
  unassigned: UnassignedUsageView[];
  crossChecks: SessionCrossCheck[];
}

function decimal(value: number | null): Prisma.Decimal | null {
  return value == null ? null : new Prisma.Decimal(value);
}

function bucketCostSource(source: UsageBucket['costSource']): string | null {
  // "mixed" reads high where estimated, like an estimated row (#339).
  return source === 'mixed' ? 'estimated' : source;
}

interface SlotContext {
  slotId: number;
  occupancyKey: string | null;
  workDir: string | null;
  worktreePath: string | null;
  branch: string | null;
  suffix: string | null;
  workUnitId: string | null;
  attemptId: string | null;
  sessionCreatedAt: Date | null;
}

interface AttemptContext {
  attemptId: string;
  agentId: number;
  workDir: string | null;
  worktreePath: string | null;
  branch: string | null;
  workUnitId: string | null;
  sourceCreatedAt: Date;
}

export function slotRowFromBucket(
  repositoryId: string,
  bucket: SlotUsageBucket,
  slots: SlotContext[],
  attempts: AttemptContext[],
  changedAt: Date = bucket.lastSeenAt,
): UsageRowView {
  const slot = slots.find(
    (candidate) =>
      candidate.slotId === bucket.slotId &&
      ((bucket.occupancyKey && candidate.occupancyKey === bucket.occupancyKey) ||
        (!bucket.occupancyKey && bucket.branch && candidate.branch === bucket.branch)),
  );
  const attemptId = attemptIdFromOccupancyKey(bucket.occupancyKey) ?? slot?.attemptId ?? null;
  const attempt = attemptId ? attempts.find((candidate) => candidate.attemptId === attemptId) : undefined;
  return {
    // Unique across repositories: one session's usage can be booked in two, and the usage page lists every repository's rows.
    id: `obs:${repositoryId}:${bucket.agentTool}:${bucket.sessionId}:${bucket.slotId}:${bucket.occupancyKey ?? ''}`,
    repositoryId,
    sessionKey: bucket.sessionId,
    agentId: bucket.slotId,
    agentTool: bucket.agentTool,
    workDir: slot?.workDir ?? slot?.worktreePath ?? attempt?.workDir ?? attempt?.worktreePath ?? null,
    branch: bucket.branch ?? slot?.branch ?? attempt?.branch ?? null,
    suffix: slot?.suffix ?? null,
    occupancyKey: bucket.occupancyKey ?? slot?.occupancyKey ?? null,
    workUnitId: slot?.workUnitId ?? attempt?.workUnitId ?? null,
    attemptId,
    tokensInput: BigInt(bucket.tokensInput),
    tokensOutput: BigInt(bucket.tokensOutput),
    tokensCacheRead: BigInt(bucket.tokensCacheRead),
    tokensCacheCreation: BigInt(bucket.tokensCacheCreation),
    tokensTotal: BigInt(bucket.tokensTotal),
    costUsd: decimal(bucket.costUsd),
    costSource: bucketCostSource(bucket.costSource),
    modelBreakdown: bucket.modelBreakdown as unknown as Prisma.JsonValue,
    sources: bucket.sources,
    harvestVersion: USAGE_HARVEST_VERSION,
    firstSeenAt: bucket.firstSeenAt,
    lastSeenAt: bucket.lastSeenAt,
    updatedAt: bucket.lastSeenAt,
    origin: 'observations',
    changedAt,
  };
}

function toStringArray(value: Prisma.JsonValue | null | undefined): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function factFromRow(row: {
  agentTool: string;
  sessionId: string;
  subagentId: string;
  observationKey: string;
  observedAt: Date;
  granularity: string;
  source: string;
  producer: string;
  model: string | null;
  tokensInput: bigint;
  tokensOutput: bigint;
  tokensCacheRead: bigint;
  tokensCacheCreation: bigint;
  costUsd: Prisma.Decimal | null;
  costSource?: string | null;
}): ObservationFact {
  return {
    agentTool: row.agentTool,
    sessionId: row.sessionId,
    subagentId: row.subagentId || null,
    observationKey: row.observationKey,
    observedAt: row.observedAt,
    granularity: row.granularity,
    source: row.source,
    producer: row.producer,
    model: row.model,
    tokensInput: Number(row.tokensInput),
    tokensOutput: Number(row.tokensOutput),
    tokensCacheRead: Number(row.tokensCacheRead),
    tokensCacheCreation: Number(row.tokensCacheCreation),
    costUsd: row.costUsd == null ? null : Number(row.costUsd),
    costSource: row.costSource === 'estimated' ? 'estimated' : row.costUsd == null ? null : 'reported',
  };
}

export interface UsageViewInputs {
  repositoryId: string;
  bindings: TimelineBinding[];
  observations: ObservationFact[];
  slots: SlotContext[];
  attempts: AttemptContext[];
  legacy: AgentSessionUsageRow[];
  reported: Array<{ agentTool: string; sessionId: string; costUsd: number | null; tokensTotal: number; firstSeenAt: Date; lastSeenAt: Date }>;
  /** Per session (`agentTool\0sessionId`): when its facts last changed; defaults to the row's `lastSeenAt`. */
  sessionChangedAt?: Map<string, Date>;
}

/** Pure assembly of the read model from loaded facts (unit-tested). */
export function buildUsageView(inputs: UsageViewInputs): UsageView {
  const { repositoryId } = inputs;
  const occupancyEvents: OccupancyEvent[] = occupancyEventsFromContext(inputs.slots, inputs.attempts);
  const projection = projectUsage(inputs.bindings, inputs.observations, occupancyEvents);
  const coverage = observationCoverage(inputs.observations);

  const sessionKey = (agentTool: string, sessionId: string) => `${agentTool}\0${sessionId}`;
  const changedAt = (agentTool: string, sessionId: string, lastSeenAt: Date) => {
    const changed = inputs.sessionChangedAt?.get(sessionKey(agentTool, sessionId));
    return changed && changed > lastSeenAt ? changed : lastSeenAt;
  };

  const rows: UsageRowView[] = [
    ...projection.slots.map((bucket) =>
      slotRowFromBucket(
        repositoryId,
        bucket,
        inputs.slots,
        inputs.attempts,
        changedAt(bucket.agentTool, bucket.sessionId, bucket.lastSeenAt),
      ),
    ),
    ...inputs.legacy
      .filter((row) => !legacyRowSuperseded(row, coverage))
      .map((row) => ({
        ...withoutUnpricedCost(row),
        sources: toStringArray(row.sources),
        origin: 'legacy' as const,
        changedAt: row.updatedAt,
      })),
  ].sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime());

  const observed = new Map<string, { cost: number | null; count: number }>();
  for (const bucket of [...projection.slots, ...projection.unassigned]) {
    const key = sessionKey(bucket.agentTool, bucket.sessionId);
    const entry = observed.get(key) ?? { cost: null, count: 0 };
    if (bucket.costUsd != null) entry.cost = (entry.cost ?? 0) + bucket.costUsd;
    entry.count += bucket.observationCount;
    observed.set(key, entry);
  }

  const unassigned: UnassignedUsageView[] = projection.unassigned.map((bucket) => ({
    repositoryId,
    agentTool: bucket.agentTool,
    sessionId: bucket.sessionId,
    workDir: bucket.workDir,
    branch: bucket.branch,
    tokensInput: bucket.tokensInput,
    tokensOutput: bucket.tokensOutput,
    tokensCacheRead: bucket.tokensCacheRead,
    tokensCacheCreation: bucket.tokensCacheCreation,
    tokensTotal: bucket.tokensTotal,
    costUsd: bucket.costUsd,
    costSource: bucketCostSource(bucket.costSource),
    observationCount: bucket.observationCount,
    modelBreakdown: bucket.modelBreakdown,
    sources: bucket.sources,
    harvestVersion: USAGE_HARVEST_VERSION,
    itemized: true,
    firstSeenAt: bucket.firstSeenAt,
    lastSeenAt: bucket.lastSeenAt,
    changedAt: changedAt(bucket.agentTool, bucket.sessionId, bucket.lastSeenAt),
  }));
  // A session the provider reported a total for, with no unit observed: its
  // cost exists but cannot be placed — shown with the unassigned usage.
  for (const total of inputs.reported) {
    if (observed.has(sessionKey(total.agentTool, total.sessionId))) continue;
    unassigned.push({
      repositoryId,
      agentTool: total.agentTool,
      sessionId: total.sessionId,
      workDir: null,
      branch: null,
      tokensInput: 0,
      tokensOutput: 0,
      tokensCacheRead: 0,
      tokensCacheCreation: 0,
      tokensTotal: total.tokensTotal,
      costUsd: total.costUsd,
      costSource: total.costUsd == null ? null : 'reported',
      observationCount: 0,
      modelBreakdown: {},
      sources: [],
      harvestVersion: USAGE_HARVEST_VERSION,
      itemized: false,
      firstSeenAt: total.firstSeenAt,
      lastSeenAt: total.lastSeenAt,
      changedAt: changedAt(total.agentTool, total.sessionId, total.lastSeenAt),
    });
  }
  unassigned.sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime());

  const crossChecks: SessionCrossCheck[] = inputs.reported
    .filter((total) => observed.has(sessionKey(total.agentTool, total.sessionId)))
    .map((total) => {
      const entry = observed.get(sessionKey(total.agentTool, total.sessionId))!;
      return {
        repositoryId,
        agentTool: total.agentTool,
        sessionId: total.sessionId,
        observedCostUsd: entry.cost,
        reportedCostUsd: total.costUsd,
        observationCount: entry.count,
      };
    });

  return { rows, unassigned, crossChecks };
}

/** Load a repository's facts and derive its usage. */
export async function loadUsageView(repositoryId: string): Promise<UsageView> {
  const [bindings, observations, slots, attempts, legacy, reported] = await Promise.all([
    findTimelinePoints({ repositoryId }),
    prisma.usageObservation.findMany({
      where: { repositoryId },
      select: {
        agentTool: true,
        sessionId: true,
        subagentId: true,
        observationKey: true,
        observedAt: true,
        granularity: true,
        source: true,
        producer: true,
        model: true,
        tokensInput: true,
        tokensOutput: true,
        tokensCacheRead: true,
        tokensCacheCreation: true,
        costUsd: true,
        costSource: true,
        updatedAt: true,
      },
    }),
    prisma.agentSlot.findMany({
      where: { repositoryId },
      select: {
        slotId: true,
        occupancyKey: true,
        workDir: true,
        worktreePath: true,
        branch: true,
        suffix: true,
        workUnitId: true,
        attemptId: true,
        sessionCreatedAt: true,
      },
    }),
    prisma.attempt.findMany({
      where: { repositoryId, agentId: { not: null } },
      select: {
        attemptId: true,
        agentId: true,
        workDir: true,
        worktreePath: true,
        branch: true,
        startedAt: true,
        workUnitId: true,
      },
    }),
    prisma.agentSessionUsage.findMany({ where: { repositoryId } }),
    prisma.sessionReportedUsage.findMany({ where: { repositoryId } }),
  ]);

  const sessionChangedAt = new Map<string, Date>();
  const touch = (agentTool: string, sessionId: string, at: Date) => {
    const key = `${agentTool}\0${sessionId}`;
    const current = sessionChangedAt.get(key);
    if (!current || at > current) sessionChangedAt.set(key, at);
  };
  for (const row of observations) touch(row.agentTool, row.sessionId, row.updatedAt);
  // A release or launch also closes other sessions' bindings to its slot, so it
  // changes every session bound to that slot. (Evidence bindings repeat on
  // every record; they only move their own session.)
  const sessionsBySlot = new Map<number, Map<string, { agentTool: string; sessionId: string }>>();
  for (const row of bindings) {
    const sessions = sessionsBySlot.get(row.slotId) ?? new Map();
    sessions.set(`${row.agentTool}\0${row.sessionId}`, row);
    sessionsBySlot.set(row.slotId, sessions);
  }
  for (const row of bindings) {
    touch(row.agentTool, row.sessionId, row.createdAt);
    if (row.kind !== 'release' && row.kind !== 'launch') continue;
    for (const other of sessionsBySlot.get(row.slotId)?.values() ?? []) {
      touch(other.agentTool, other.sessionId, row.createdAt);
    }
  }
  for (const row of reported) touch(row.agentTool, row.sessionId, row.updatedAt);

  return buildUsageView({
    repositoryId,
    sessionChangedAt,
    bindings: bindings.map((row) => ({
      agentTool: row.agentTool,
      sessionId: row.sessionId,
      subagentId: row.subagentId || null,
      kind: row.kind as SessionBindingKind,
      slotId: row.slotId,
      occupancyKey: row.occupancyKey,
      branch: row.branch,
      at: row.at,
    })),
    observations: observations.map(factFromRow),
    slots,
    attempts: attempts.map(({ startedAt, agentId, ...attempt }) => ({
      ...attempt,
      agentId: agentId as number,
      sourceCreatedAt: startedAt,
    })),
    legacy,
    reported: reported.map((row) => ({
      agentTool: row.agentTool,
      sessionId: row.sessionId,
      costUsd: row.costUsd == null ? null : Number(row.costUsd),
      tokensTotal: Number(row.tokensTotal),
      firstSeenAt: row.firstSeenAt,
      lastSeenAt: row.lastSeenAt,
    })),
  });
}

/** Derived usage of every registered repository. */
export async function loadAllUsageViews(): Promise<Array<{ repository: { id: string; path: string }; view: UsageView }>> {
  const repositories = await prisma.repository.findMany({ select: { id: true, path: true } });
  return Promise.all(
    repositories.map(async (repository) => ({ repository, view: await loadUsageView(repository.id) })),
  );
}
