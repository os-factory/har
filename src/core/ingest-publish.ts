import * as path from 'path';
import { readLineLedger } from '../harness/line-ledger';
import { listLocalLineIds } from '../harness/line-resolve';
import { lineProgramHash, readInstalledLineProgram } from '../harness/lines';
import {
  DsseEnvelopeSchema,
  INGEST_V2_MAX_FACTORY_LINES,
  INGEST_V2_MAX_RECORDS_PER_BATCH,
  IngestV2ExtensionRecordSchema,
  IngestV2RecordSchema,
  type CommitGateSkip,
  type DsseEnvelope,
  type FactoryRunSessionRef,
  type HarDestination,
  type IngestV2ExtensionRecord,
  type IngestV2Record,
  type LineGateRun,
  type SessionContext,
  type SessionSegment,
  type ValidationRecord,
} from '../harness/schema';
import { getArtifactsDir } from '../harness/stages';
import {
  destinationAcceptsRepository,
  destinationRepositoryScope,
  type RepositoryTarget,
} from './destination-scopes';
import { readGitRemote, sanitizeGitRemoteUrl } from './git-remote';
import {
  checkReceiverCapabilities,
  deadLetterIngest,
  drainIngestQueues,
  enqueueIngest,
  getIngestQueueRoot,
  readIngestQueueState,
  receiverAdvertises,
  receiverTakesSlotlessAttempts,
  receiverTakesSubagentSegments,
  resolveQueueReceiver,
  type DrainResult,
  type EvidenceFileRef,
  type IngestQueueBody,
  type IngestQueueConsent,
} from './ingest-queue';
import {
  FACTORY_PROOF_POLICY_ID,
  VERIFY_QUICK_POLICY_ID,
  attestationFilePath,
  lineAttestationFilePath,
  linePolicyId,
  lineRunStages,
  readAttestationEntry,
  readPolicyDigest,
  verificationTraceId,
} from './proof';
import {
  SEGMENT_ATTR,
  listSessionContexts,
  repositoryUrlOf,
  segmentBelongsTo,
  slotRepositoryUrl,
  type SegmentOccupancy,
} from './session-context';
import { slotArtifactsRoot } from './stage-evidence';
import { enabledDestinations, hqConnectionIdentity } from './telemetry-destinations';
import { isControlAvailable } from './telemetry-route';
import { findWorkAttempt, findWorkUnit } from './work-units';

/**
 * The CLI sends records, proofs and evidence directly to every receiver
 * (ADR 0004 section 6, ADR 0005 sections 2-4): after launch, on
 * teardown/complete, on verify and on commit. Each send is mapped to the
 * ingest v2 Zod schemas, validated, queued per destination and drained within
 * a short budget. Nothing here throws or blocks the command that triggered it.
 */

export type IngestCapability = 'records' | 'proofs' | 'evidence';

/** Budget of the drain that follows a send (the rest is retried by later commands). */
export const PUBLISH_DRAIN_BUDGET_MS = 2_500;

export interface PublishOptions {
  env?: NodeJS.ProcessEnv;
  /** Repository the data belongs to; a scoped receiver (every hosted receiver) gets only the repositories it lists. */
  repoPath?: string;
  fetchImpl?: typeof fetch;
  budgetMs?: number;
  /** Destinations to consider (tests); default: the enabled destination list. */
  destinations?: readonly HarDestination[];
  /** Skip the drain after queueing (tests). */
  drain?: boolean;
}

/** Whether a receiver takes data from this repository now. */
function receiverAccepts(destination: HarDestination, capability: IngestCapability, options: PublishOptions): boolean {
  const env = options.env ?? process.env;
  if (destination.preset === 'mission-control') {
    return env.HAR_CONTROL_DISABLED !== 'true' && isControlAvailable(env);
  }
  // A scoped receiver (every hosted receiver) takes only the repositories it lists at a scope above `off`,
  // evidence only at `outline` and `full`; data that names no repository never goes there.
  try {
    return destinationAcceptsRepository(destination, { repoPath: options.repoPath }, capability);
  } catch {
    return false;
  }
}

/** Enabled ingest receivers that take a capability for this repository. */
export function ingestReceiversFor(capability: IngestCapability, options: PublishOptions = {}): HarDestination[] {
  const list = options.destinations ?? enabledDestinations(options.env);
  return list.filter(
    (destination) =>
      destination.enabled &&
      (destination.preset === 'mission-control' || destination.preset === 'hq') &&
      destination[capability] &&
      receiverAccepts(destination, capability, options),
  );
}

/** An `Attempt` with no slot (an automatic attempt): only for a receiver that says it stores them. */
function isSlotlessAttempt(record: IngestV2Record): boolean {
  return record.type === 'Attempt' && (record.slotId === null || record.branch === null || record.baseCommit === null);
}

/** A `SessionSegment` of a subagent: only for a receiver that says it stores them. */
function isSubagentSegment(record: IngestV2Record): boolean {
  return record.type === 'SessionSegment' && record.subagentId !== undefined;
}

/**
 * Whether every receiver that takes this repository's records stores slotless
 * (automatic) attempts (`slotlessAttempts` in its capabilities). The strictest
 * answer: one session context and one stamp serve every destination, so a
 * session is booked on its automatic attempt only when no receiver would be
 * left with records about an attempt it cannot store. No receiver, no queue,
 * or a receiver that cannot be asked: false. Uses the capability answer kept
 * for an hour, asking (briefly) when there is none. Never throws.
 */
export async function receiversTakeSlotlessAttempts(
  options: PublishOptions & { timeoutMs?: number; now?: () => number } = {},
): Promise<boolean> {
  return everyReceiverAdvertises('slotlessAttempts', options);
}

/**
 * Ask every receiver of this repository's records whose `subagentSegments`
 * answer is missing or older than an hour, so the queue knows which ones take
 * a subagent's own segments: those that do not get none (ADR 0004 section 2b).
 * Best-effort and brief; never throws.
 */
export async function refreshSubagentSegmentsCapability(
  options: PublishOptions & { timeoutMs?: number; now?: () => number } = {},
): Promise<void> {
  try {
    const env = options.env ?? process.env;
    const root = getIngestQueueRoot(env);
    if (!root) return;
    const now = options.now ?? Date.now;
    for (const destination of ingestReceiversFor('records', options)) {
      if (receiverAdvertises(readIngestQueueState(root, destination.name), 'subagentSegments', now()) !== undefined) continue;
      const receiver = resolveQueueReceiver(destination.name, env, options.destinations);
      if (receiver === 'withdrawn' || 'error' in receiver) continue;
      await checkReceiverCapabilities(receiver, {
        env,
        now,
        timeoutMs: options.timeoutMs ?? 1_500,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    }
  } catch {
    // The queue then leaves the subagent's segments out for that receiver: never wrong, only less.
  }
}

async function everyReceiverAdvertises(
  capability: 'slotlessAttempts',
  options: PublishOptions & { timeoutMs?: number; now?: () => number },
): Promise<boolean> {
  try {
    const env = options.env ?? process.env;
    const root = getIngestQueueRoot(env);
    if (!root) return false;
    const destinations = ingestReceiversFor('records', options);
    if (destinations.length === 0) return false;
    const now = options.now ?? Date.now;
    for (const destination of destinations) {
      let takes = receiverAdvertises(readIngestQueueState(root, destination.name), capability, now());
      if (takes === undefined) {
        const receiver = resolveQueueReceiver(destination.name, env, options.destinations);
        if (receiver === 'withdrawn' || 'error' in receiver) return false;
        const check = await checkReceiverCapabilities(receiver, {
          env,
          now,
          timeoutMs: options.timeoutMs ?? 1_500,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });
        takes = check.capabilities?.[capability] === true;
      }
      if (!takes) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Keep the records that parse with the ingest v2 schemas (parsed: unknown fields stripped). */
export function validIngestRecords(records: readonly unknown[]): IngestV2Record[] {
  const out: IngestV2Record[] = [];
  for (const record of records) {
    const parsed = IngestV2RecordSchema.safeParse(record);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

/**
 * The records that fail the ingest schema, each with why (paths and messages
 * only, never a value).
 */
export function invalidIngestRecords(records: readonly unknown[]): Array<{ record: unknown; problem: string }> {
  const out: Array<{ record: unknown; problem: string }> = [];
  for (const record of records) {
    if (record === undefined || record === null) continue;
    const parsed = IngestV2RecordSchema.safeParse(record);
    if (parsed.success) continue;
    const type = (record as { type?: unknown } | null)?.type;
    const issues = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || '(record)'}: ${issue.message}`)
      .join('; ');
    out.push({ record, problem: `${typeof type === 'string' ? type : 'record'}: ${issues}` });
  }
  return out;
}

/** Keep the extension records (`FactoryLines`, `LineGateRun`, `CommitGateSkip`) that parse with their schemas. */
export function validIngestExtensionRecords(records: readonly unknown[]): IngestV2ExtensionRecord[] {
  const out: IngestV2ExtensionRecord[] = [];
  for (const record of records) {
    const parsed = IngestV2ExtensionRecordSchema.safeParse(record);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

/**
 * A record as one destination gets it, per its scope for the repository:
 * a `FactoryRun` is stamped with that scope (`evidenceScope`), so the receiver
 * knows whether the stage logs were kept back on purpose; a `LineGateRun`
 * loses its stages' failure output (`reason`) where the scope takes no stage
 * logs. Unscoped destinations get records as they are.
 */
function recordForDestination<T extends IngestV2Record | IngestV2ExtensionRecord>(
  record: T,
  destination: HarDestination,
  target: RepositoryTarget,
): T {
  if (record.type === 'FactoryRun') {
    const scope = destinationRepositoryScope(destination, target);
    return scope ? { ...record, evidenceScope: scope } : record;
  }
  if (record.type === 'LineGateRun' && !destinationAcceptsRepository(destination, target, 'evidence')) {
    return { ...record, stages: record.stages.map(({ reason: _reason, ...stage }) => stage) };
  }
  return record;
}

export interface IngestPublishBatch {
  records?: readonly unknown[];
  /**
   * Extension records: queued apart from the contract records, for Kerno only,
   * and sent once it lists their type in `capabilities.extensionRecordTypes`
   * (kept queued until then, up to the queue's maximum age).
   */
  extensionRecords?: readonly unknown[];
  proofs?: readonly DsseEnvelope[];
  evidence?: { files: readonly EvidenceFileRef[]; sources: ReadonlyMap<string, string> };
}

export interface PublishResult {
  /** Destination names something was queued for. */
  queued: string[];
  drain?: DrainResult;
}

/**
 * The binding an entry for a login-keyed receiver (Kerno) is queued with:
 * the current login and the repository. Null when the receiver is not
 * login-keyed (nothing to bind); undefined when HAR is not logged in, so
 * nothing is queued for it — data is never held for a login that may come later.
 */
function consentFor(
  destination: HarDestination,
  env: NodeJS.ProcessEnv,
  repository: () => Omit<IngestQueueConsent, 'identity'>,
): IngestQueueConsent | null | undefined {
  if (destination.auth?.kind !== 'hq-token') return null;
  const identity = hqConnectionIdentity(env, destination);
  return identity ? { identity, ...repository() } : undefined;
}

/**
 * Queue a batch for every receiver that takes it, in order (records, proofs,
 * evidence), without sending. Returns the destinations queued for. Never throws.
 */
export function queueIngest(batch: IngestPublishBatch, options: PublishOptions = {}): string[] {
  const queued = new Set<string>();
  try {
    const env = options.env ?? process.env;
    const queueRoot = getIngestQueueRoot(env);
    if (!queueRoot) return [];
    let repository: Omit<IngestQueueConsent, 'identity'> | undefined;
    const repositoryOnce = (): Omit<IngestQueueConsent, 'identity'> => {
      if (!repository) {
        const repoPath = options.repoPath ? path.resolve(options.repoPath) : undefined;
        let repositoryUrl: string | undefined;
        try {
          repositoryUrl = repoPath ? sanitizeGitRemoteUrl(readGitRemote(repoPath)) : undefined;
        } catch {
          repositoryUrl = undefined;
        }
        repository = { ...(repoPath ? { repoPath } : {}), ...(repositoryUrl ? { repositoryUrl } : {}) };
      }
      return repository;
    };
    /** Enqueue options for a destination, or undefined to skip it (login-keyed, not logged in). */
    const enqueueOptionsFor = (destination: HarDestination) => {
      const consent = consentFor(destination, env, repositoryOnce);
      if (consent === undefined) return undefined;
      return { env, ...(consent ? { consent } : {}) };
    };
    const records = validIngestRecords(batch.records ?? []);
    // Records HAR built that no receiver would accept: kept in dead/ and reported, never silently lost.
    const invalid = invalidIngestRecords(batch.records ?? []);
    const extensionRecords = validIngestExtensionRecords(batch.extensionRecords ?? []);
    const target: RepositoryTarget = options.repoPath ? { repoPath: path.resolve(options.repoPath) } : {};
    const forDestination = <T extends IngestV2Record | IngestV2ExtensionRecord>(
      list: readonly T[],
      destination: HarDestination,
    ): T[] => {
      try {
        return list.map((record) => recordForDestination(record, destination, target));
      } catch {
        return [...list];
      }
    };
    const proofs = (batch.proofs ?? []).filter((envelope) => DsseEnvelopeSchema.safeParse(envelope).success);
    const evidence = batch.evidence?.files ?? [];
    if (records.length > 0) {
      for (const destination of ingestReceiversFor('records', options)) {
        const enqueueOptions = enqueueOptionsFor(destination);
        if (!enqueueOptions) continue;
        let adapted = forDestination(records, destination);
        // A receiver that never said it stores slotless attempts gets none: it would reject the whole batch.
        if (adapted.some(isSlotlessAttempt) && receiverTakesSlotlessAttempts(readIngestQueueState(queueRoot, destination.name), Date.now()) !== true) {
          adapted = adapted.filter((record) => !isSlotlessAttempt(record));
        }
        // Nor a subagent's own segments: a receiver that ignores `subagentId` would store them as
        // its session's (same key), over the session's own segment. Left out, the receiver keeps the
        // session's segments as they are; the subagent's records still carry otel-hook's stamp.
        if (adapted.some(isSubagentSegment) && receiverTakesSubagentSegments(readIngestQueueState(queueRoot, destination.name), Date.now()) !== true) {
          adapted = adapted.filter((record) => !isSubagentSegment(record));
        }
        for (let index = 0; index < adapted.length; index += INGEST_V2_MAX_RECORDS_PER_BATCH) {
          const chunk = adapted.slice(index, index + INGEST_V2_MAX_RECORDS_PER_BATCH);
          if (enqueueIngest(destination.name, 'records', { records: chunk }, enqueueOptions)) queued.add(destination.name);
        }
      }
    }
    if (invalid.length > 0) {
      for (const destination of ingestReceiversFor('records', options)) {
        if (enqueueOptionsFor(destination) === undefined) continue;
        deadLetterIngest(
          destination.name,
          'records',
          { records: invalid.map((entry) => entry.record) } as IngestQueueBody,
          `invalid record, not sent: ${invalid.map((entry) => entry.problem).join(' | ')}`.slice(0, 2000),
          { env },
        );
      }
    }
    if (extensionRecords.length > 0) {
      // Kerno only: Mission Control takes none. Kerno keeps them queued until it lists their type.
      for (const destination of ingestReceiversFor('records', options).filter((entry) => entry.preset === 'hq')) {
        const enqueueOptions = enqueueOptionsFor(destination);
        if (!enqueueOptions) continue;
        const adapted = forDestination(extensionRecords, destination);
        for (let index = 0; index < adapted.length; index += INGEST_V2_MAX_RECORDS_PER_BATCH) {
          const chunk = adapted.slice(index, index + INGEST_V2_MAX_RECORDS_PER_BATCH);
          if (enqueueIngest(destination.name, 'records', { records: chunk }, enqueueOptions)) queued.add(destination.name);
        }
      }
    }
    if (proofs.length > 0) {
      for (const destination of ingestReceiversFor('proofs', options)) {
        const enqueueOptions = enqueueOptionsFor(destination);
        if (!enqueueOptions) continue;
        if (enqueueIngest(destination.name, 'proofs', { envelopes: [...proofs] }, enqueueOptions)) queued.add(destination.name);
      }
    }
    if (evidence.length > 0 && batch.evidence) {
      for (const destination of ingestReceiversFor('evidence', options)) {
        const enqueueOptions = enqueueOptionsFor(destination);
        if (!enqueueOptions) continue;
        if (enqueueIngest(destination.name, 'evidence', { files: [...evidence] }, { ...enqueueOptions, sources: batch.evidence.sources })) {
          queued.add(destination.name);
        }
      }
    }
  } catch {
    // fail-open
  }
  return [...queued];
}

/**
 * Queue a batch for every receiver that takes it, then drain those receivers
 * within the budget (what is left is retried by later commands). Never throws.
 */
export async function publishIngest(batch: IngestPublishBatch, options: PublishOptions = {}): Promise<PublishResult> {
  const queued = queueIngest(batch, options);
  if (queued.length === 0 || options.drain === false) return { queued };
  try {
    const drain = await drainIngestQueues({
      env: options.env ?? process.env,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      budgetMs: options.budgetMs ?? PUBLISH_DRAIN_BUDGET_MS,
      destinations: queued,
    });
    return { queued, drain };
  } catch {
    return { queued };
  }
}

// ---------------------------------------------------------------------------
// Record builders (P0 schemas; invalid records are kept in dead/ by publishIngest, never sent)
// ---------------------------------------------------------------------------

function nullable(value: string | undefined | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function buildWorkUnitRecord(harnessRoot: string, workUnitId: string, repositoryUrl: string | null): unknown {
  const unit = findWorkUnit(harnessRoot, workUnitId);
  if (!unit) return undefined;
  return {
    type: 'WorkUnit',
    workUnitId,
    repositoryUrl,
    source: nullable(unit.source),
    url: nullable(unit.sourceUrl),
    title: nullable(unit.title),
    parentWorkUnitId: nullable(unit.parentWorkUnitId),
    links: (unit.relatedLinks ?? []).map((link) => ({
      source: link.source,
      url: link.url,
      label: nullable((link as { label?: string }).label),
    })),
    // Always sent: `null` tells the receiver the unit is open again (a relaunch clears it).
    outcome: unit.outcome
      ? {
          decision: unit.outcome.decision,
          decidedAt: unit.outcome.decidedAt,
          ...(unit.outcome.attemptId ? { attemptId: unit.outcome.attemptId } : {}),
          ...(unit.outcome.validationId ? { validationId: unit.outcome.validationId } : {}),
          ...(unit.outcome.treeHash ? { treeHash: unit.outcome.treeHash } : {}),
          ...(nullable(unit.outcome.reason) ? { reason: nullable(unit.outcome.reason) } : {}),
        }
      : null,
  };
}

export function buildAttemptRecord(harnessRoot: string, attemptId: string, repositoryUrl: string | null): unknown {
  const attempt = findWorkAttempt(harnessRoot, attemptId);
  if (!attempt) return undefined;
  return {
    type: 'Attempt',
    attemptId,
    workUnitId: attempt.workUnitId ?? null,
    repositoryUrl,
    // An automatic attempt (an orchestrating agent session) has no slot, branch or base commit.
    slotId: attempt.agentId === null ? null : String(attempt.agentId),
    branch: attempt.branch ?? null,
    baseCommit: attempt.baseCommit ?? null,
    startedAt: attempt.createdAt,
    endedAt: attempt.endedAt ?? null,
    ...(attempt.launchedBy !== undefined ? { launchedBy: attempt.launchedBy } : {}),
    ...(attempt.telemetry ? { telemetry: attempt.telemetry } : {}),
  };
}

/** One segment of a session context, as a `SessionSegment` record. */
export function buildSegmentRecord(context: SessionContext, segment: SessionSegment): unknown {
  return {
    type: 'SessionSegment',
    agentTool: context.agentTool,
    sessionId: context.sessionId,
    ...(context.subagentId ? { subagentId: context.subagentId } : {}),
    attemptId: segment.attributes[SEGMENT_ATTR.attemptId] ?? null,
    ...segment,
  };
}

/** Every session segment of an occupancy, from the session context files. */
export function buildSegmentRecords(occupancy: SegmentOccupancy, home?: string): unknown[] {
  const out: unknown[] = [];
  for (const { context } of listSessionContexts(home)) {
    for (const segment of context.segments) {
      if (segmentBelongsTo(segment, occupancy)) out.push(buildSegmentRecord(context, segment));
    }
  }
  return out;
}

/** The factory run (validation record) and its stage results. */
export function buildFactoryRunRecords(validation: ValidationRecord, options: {
  harnessRoot: string;
  /** Where the verified `.har/stages.json` lives (#611); defaults to `harnessRoot`. */
  definitionRoot?: string;
  attemptId?: string;
  /**
   * The run's repository (ADR 0005), as its attempt's: placed by it when the
   * run has no attempt. Defaults to the harness root's `origin`.
   */
  repositoryUrl?: string | null;
}): unknown[] {
  const stages = validation.stageResults ?? [];
  const digest = readPolicyDigest(options.definitionRoot ?? options.harnessRoot);
  const repositoryUrl =
    options.repositoryUrl !== undefined ? options.repositoryUrl : (repositoryUrlOf(options.harnessRoot) ?? null);
  const factoryRun = {
    type: 'FactoryRun',
    factoryRunId: validation.validationId,
    attemptId: options.attemptId ?? null,
    repositoryUrl,
    tree: validation.treeHash,
    verdict: validation.status === 'pass' ? 'pass' : 'fail',
    policy: {
      id: validation.full ? FACTORY_PROOF_POLICY_ID : VERIFY_QUICK_POLICY_ID,
      digest: digest ?? null,
      required: stages.filter((stage) => stage.addedBy === 'policy').map((stage) => stage.stageId),
    },
    factoryLine: validation.factoryLine ?? null,
    station: validation.station ?? null,
    traceId: verificationTraceId(validation.validationId),
    startedAt: validation.startedAt ?? validation.createdAt,
    finishedAt: validation.finishedAt ?? validation.updatedAt,
    sessions: validation.sessions ?? [],
    stages: stages.map((stage) => stage.stageId),
  };
  return [
    factoryRun,
    ...stages.map((stage) => ({
      type: 'StageResult',
      factoryRunId: validation.validationId,
      stageId: stage.stageId,
      status: stage.status,
      addedBy: stage.addedBy,
      kind: stage.kind ?? null,
      durationMs: stage.durationMs,
      logDigest: stage.logDigest,
      artifacts: stage.artifacts,
    })),
  ];
}

// ---------------------------------------------------------------------------
// Lifecycle events
// ---------------------------------------------------------------------------

interface SlotSessionLike {
  agentId: number;
  attemptId?: string;
  workUnitId?: string;
  branch?: string;
  workDir?: string;
}

function occupancyOf(session: SlotSessionLike, harnessRoot: string): SegmentOccupancy {
  return {
    attemptId: session.attemptId,
    slotId: String(session.agentId),
    branch: session.branch,
    repositoryUrl: slotRepositoryUrl(session.workDir, harnessRoot),
  };
}

export interface SlotRecordsInput {
  harnessRoot: string;
  session: SlotSessionLike;
  /** An attempt the slot just left (work-bind): its end and closed segments are sent too. */
  endedAttemptId?: string;
}

/** The work unit, the attempt (with its end once ended) and every session segment of the slot's occupancy. */
export function slotRecordsBatch(input: SlotRecordsInput): IngestPublishBatch {
  try {
    const occupancy = occupancyOf(input.session, input.harnessRoot);
    const repositoryUrl = occupancy.repositoryUrl ?? null;
    const records: unknown[] = [];
    if (input.session.workUnitId) records.push(buildWorkUnitRecord(input.harnessRoot, input.session.workUnitId, repositoryUrl));
    if (input.endedAttemptId && input.endedAttemptId !== input.session.attemptId) {
      records.push(buildAttemptRecord(input.harnessRoot, input.endedAttemptId, repositoryUrl));
      records.push(...buildSegmentRecords({ ...occupancy, attemptId: input.endedAttemptId }));
    }
    if (input.session.attemptId) records.push(buildAttemptRecord(input.harnessRoot, input.session.attemptId, repositoryUrl));
    records.push(...buildSegmentRecords(occupancy));
    return { records: records.filter((record) => record !== undefined) };
  } catch {
    return {};
  }
}

/** Launch, teardown, complete: send the slot's records to every receiver. */
export async function publishSlotRecords(input: SlotRecordsInput, options: PublishOptions = {}): Promise<PublishResult> {
  if (!getIngestQueueRoot(options.env)) return { queued: [] };
  return publishIngest(slotRecordsBatch(input), { repoPath: input.harnessRoot, ...options });
}

/** `work-bind` (synchronous): queue the slot's records; the command's final drain sends them. */
export function queueSlotRecords(input: SlotRecordsInput, options: PublishOptions = {}): string[] {
  if (!getIngestQueueRoot(options.env)) return [];
  return queueIngest(slotRecordsBatch(input), { repoPath: input.harnessRoot, ...options });
}

export interface AutomaticAttemptRecordsInput {
  harnessRoot: string;
  workUnitId: string;
  attemptId: string;
  /** The repository of the launch that created or reused the attempt. */
  repositoryUrl: string | null;
  /** The attempt of the segment the session left: that closed segment is sent too. */
  previousAttemptId?: string;
}

/**
 * An orchestrating session moved to its automatic attempt (ADR 0004 section
 * 2a): the automatic work unit, its attempt, its segments, and the segment the
 * session just closed.
 */
export function automaticAttemptRecordsBatch(input: AutomaticAttemptRecordsInput): IngestPublishBatch {
  try {
    const records: unknown[] = [
      buildWorkUnitRecord(input.harnessRoot, input.workUnitId, input.repositoryUrl),
      buildAttemptRecord(input.harnessRoot, input.attemptId, input.repositoryUrl),
    ];
    if (input.previousAttemptId && input.previousAttemptId !== input.attemptId) {
      records.push(...buildSegmentRecords({ attemptId: input.previousAttemptId, slotId: '' }));
    }
    records.push(...buildSegmentRecords({ attemptId: input.attemptId, slotId: '' }));
    return { records: records.filter((record) => record !== undefined) };
  } catch {
    return {};
  }
}

/** Every session segment of one attempt (a segment a launch just closed), to every receiver (fail-open). */
export async function publishSessionSegmentsOf(
  input: { harnessRoot: string; attemptId: string },
  options: PublishOptions = {},
): Promise<PublishResult> {
  if (!getIngestQueueRoot(options.env)) return { queued: [] };
  let records: unknown[] = [];
  try {
    records = buildSegmentRecords({ attemptId: input.attemptId, slotId: '' });
  } catch {
    records = [];
  }
  if (records.length === 0) return { queued: [] };
  return publishIngest({ records }, { repoPath: input.harnessRoot, ...options });
}

/** Launch: send the automatic attempt's records to every receiver (fail-open). */
export async function publishAutomaticAttemptRecords(
  input: AutomaticAttemptRecordsInput,
  options: PublishOptions = {},
): Promise<PublishResult> {
  if (!getIngestQueueRoot(options.env)) return { queued: [] };
  return publishIngest(automaticAttemptRecordsBatch(input), { repoPath: input.harnessRoot, ...options });
}

/**
 * One work unit's record, to every receiver (fail-open): a unit that changed
 * outside a launch of its own slot (an orchestrating launch gave it a parent).
 */
export async function publishWorkUnit(
  input: { harnessRoot: string; workUnitId: string; repositoryUrl: string | null },
  options: PublishOptions = {},
): Promise<PublishResult> {
  if (!getIngestQueueRoot(options.env)) return { queued: [] };
  let record: unknown;
  try {
    record = buildWorkUnitRecord(input.harnessRoot, input.workUnitId, input.repositoryUrl);
  } catch {
    record = undefined;
  }
  if (record === undefined) return { queued: [] };
  return publishIngest({ records: [record] }, { repoPath: input.harnessRoot, ...options });
}

export interface FactoryRunBatchInput {
  harnessRoot: string;
  /** Where the verified `.har/stages.json` lives (#611); defaults to `harnessRoot`. */
  definitionRoot?: string;
  checkoutDir: string;
  validation: ValidationRecord;
  /** Slot work dir holding `.har/<artifactsDir>/` (default: the checkout). */
  workDir?: string;
  attemptId?: string;
  /**
   * Upload the evidence (ADR 0005 §4: after a full verify, passing or failing; each
   * destination still gets it only at a scope that takes evidence). Default true.
   */
  evidence?: boolean;
  /** Further places the attestation may be read from when the checkout's copy is gone. */
  attestationDirs?: readonly string[];
}

/** The factory run and its stage results, the proof when one was attested, and the evidence it lists. */
export function factoryRunBatch(input: FactoryRunBatchInput): IngestPublishBatch {
  const records = buildFactoryRunRecords(input.validation, {
    harnessRoot: input.harnessRoot,
    definitionRoot: input.definitionRoot,
    attemptId: input.attemptId,
    // As the slot's Attempt record: its work dir's remote, else the harness root's.
    repositoryUrl: slotRepositoryUrl(input.workDir, input.harnessRoot) ?? null,
  });
  const proofs: DsseEnvelope[] = [];
  if (input.validation.attestationDigest) {
    for (const dir of [input.checkoutDir, ...(input.attestationDirs ?? [])]) {
      const entry = readAttestationEntry(attestationFilePath(dir, input.validation.treeHash));
      const envelope = entry && entry.digest === input.validation.attestationDigest
        ? DsseEnvelopeSchema.safeParse(entry.envelope)
        : undefined;
      if (!envelope?.success) continue;
      proofs.push(envelope.data);
      break;
    }
  }
  let artifactsDir = 'artifacts';
  try {
    artifactsDir = getArtifactsDir(input.definitionRoot ?? input.harnessRoot);
  } catch {
    // no readable stage registry: the default directory
  }
  const artifactsRoot = slotArtifactsRoot(input.workDir ?? input.checkoutDir, artifactsDir);
  const files = new Map<string, EvidenceFileRef>();
  const sources = new Map<string, string>();
  for (const stage of input.evidence === false ? [] : (input.validation.stageResults ?? [])) {
    for (const artifact of stage.artifacts) {
      if (files.has(artifact.sha256)) continue;
      files.set(artifact.sha256, { sha256: artifact.sha256, size: artifact.size, mediaType: artifact.mediaType });
      sources.set(artifact.sha256, path.join(artifactsRoot, artifact.name));
    }
  }
  return {
    records,
    proofs,
    ...(files.size > 0 ? { evidence: { files: [...files.values()], sources } } : {}),
  };
}

/**
 * Verify: the factory run and its stage results, then the proof (DSSE) when
 * one was attested, then the evidence it lists. Evidence bytes are copied into
 * each destination's queue now: the slot work dir is deleted on teardown.
 */
export async function publishFactoryRun(
  input: FactoryRunBatchInput,
  options: PublishOptions = {},
): Promise<PublishResult> {
  if (!getIngestQueueRoot(options.env)) return { queued: [] };
  try {
    return await publishIngest(factoryRunBatch(input), { repoPath: input.harnessRoot, ...options });
  } catch {
    return { queued: [] };
  }
}

/** The `CommitBinding` of a commit whose tree has a factory run. */
export function buildCommitBindingRecord(input: {
  commitSha: string;
  treeHash: string;
  validation: Pick<ValidationRecord, 'validationId' | 'attestationDigest'>;
  branch?: string;
}): unknown {
  return {
    type: 'CommitBinding',
    commitSha: input.commitSha,
    tree: input.treeHash,
    factoryRunId: input.validation.validationId,
    proofDigest: input.validation.attestationDigest ?? null,
    branch: nullable(input.branch),
  };
}

/** Commit hook: the commit binding of a commit whose tree has a factory run. */
export async function publishCommitBinding(
  input: {
    harnessRoot: string;
    commitSha: string;
    treeHash: string;
    validation: Pick<ValidationRecord, 'validationId' | 'attestationDigest'>;
    branch?: string;
  },
  options: PublishOptions = {},
): Promise<PublishResult> {
  if (!getIngestQueueRoot(options.env)) return { queued: [] };
  return publishIngest({ records: [buildCommitBindingRecord(input)] }, { repoPath: input.harnessRoot, ...options });
}

// ---------------------------------------------------------------------------
// Factory lines (extension records)
// ---------------------------------------------------------------------------

/** The repository's credential-free `origin` URL, or undefined (no remote: nothing to key lines by). */
function originUrl(repoPath: string): string | undefined {
  try {
    return sanitizeGitRemoteUrl(readGitRemote(repoPath)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** A path on this machine, which never leaves it. */
function isLocalPath(value: string): boolean {
  return /^(?:\/|~|\.{1,2}(?:[\\/]|$)|[A-Za-z]:[\\/]|file:)/.test(value);
}

/** An install spec as it may leave the machine: no local path, no credentials in a URL. */
function shareableSpec(source: string | undefined, spec: string | undefined): string | null {
  if (!spec || source === 'path' || isLocalPath(spec)) return null;
  return spec.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1');
}

/**
 * `FactoryLines`: every installed team line with its program, read from the
 * main checkout. The list is always complete — a line missing from it is
 * removed — so personal lines (gitignored, different on every machine) are
 * never in it. Undefined when the repository has no remote.
 */
export function buildFactoryLinesRecord(repoPath: string): unknown {
  const repositoryUrl = originUrl(repoPath);
  if (!repositoryUrl) return undefined;
  const ledger = readLineLedger(repoPath, 'team');
  const ids = new Set([...(ledger?.lines.map((line) => line.id) ?? []), ...listLocalLineIds(repoPath, 'team')]);
  const lines: unknown[] = [];
  for (const id of [...ids].sort()) {
    const program = readInstalledLineProgram(repoPath, id, 'team');
    if (!program) continue;
    const entry = ledger?.lines.find((line) => line.id === id);
    const programPath = entry?.programPath && !isLocalPath(entry.programPath) && !entry.programPath.split(/[\\/]/).includes('..')
      ? entry.programPath
      : null;
    lines.push({
      id,
      title: program.title,
      source: entry?.source ?? null,
      spec: shareableSpec(entry?.source, entry?.spec),
      version: nullable(entry?.version),
      installedAt: entry?.installedAt && !Number.isNaN(Date.parse(entry.installedAt)) ? new Date(entry.installedAt).toISOString() : null,
      programPath,
      stageIds: entry?.stageIds ?? [],
      programHash: lineProgramHash(program),
      program,
      required: entry?.required ? { station: entry.required.station } : null,
    });
  }
  return { type: 'FactoryLines', repositoryUrl, lines: lines.slice(0, INGEST_V2_MAX_FACTORY_LINES) };
}

const GATE_REASON_MAX = 4096;

/**
 * `LineGateRun` from a gate record (`.har/line-gates/…`), with the repository
 * URL in place of every local path. Undefined for a personal line's gate,
 * which stays local, or a repository without a remote.
 */
export function buildLineGateRunRecord(gate: LineGateRun, repositoryUrl: string | undefined): unknown {
  if (!repositoryUrl || gate.scope === 'personal') return undefined;
  const headSha = gate.headSha && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(gate.headSha) ? gate.headSha : null;
  return {
    type: 'LineGateRun',
    gateRunId: gate.gateRunId,
    repositoryUrl,
    lineId: gate.lineId,
    stationId: gate.stationId,
    agentId: gate.agentId ?? null,
    branch: nullable(gate.branch)?.slice(0, 256) ?? null,
    headSha,
    workUnitId: nullable(gate.workUnitId),
    attemptId: nullable(gate.attemptId),
    stages: gate.stages.map((stage) => ({
      stageId: stage.stageId,
      fromStation: stage.fromStation,
      status: stage.status,
      runId: stage.runId ?? null,
      durationMs: stage.durationMs === undefined ? null : Math.round(stage.durationMs),
      reason: nullable(stage.reason)?.slice(-GATE_REASON_MAX) ?? null,
    })),
    pass: gate.pass,
    skipped: gate.skipped,
    skipReason: nullable(gate.skipReason)?.slice(0, GATE_REASON_MAX) ?? null,
    startedAt: gate.startedAt,
    finishedAt: gate.finishedAt,
  };
}

/**
 * `har line create|add|promote|require`, an `unrequire` that drops a required
 * station, `har kerno connect`, `har kerno repos add`: queue the
 * repository's full team line list for Kerno when it takes records for it
 * (sent once Kerno lists `FactoryLines`, kept queued until then); the command's
 * final drain sends it. Never throws.
 */
export function queueFactoryLines(repoPath: string, options: PublishOptions = {}): string[] {
  try {
    if (!getIngestQueueRoot(options.env)) return [];
    const record = buildFactoryLinesRecord(repoPath);
    if (!record) return [];
    return queueIngest({ extensionRecords: [record] }, { repoPath, ...options });
  } catch {
    return [];
  }
}

/** What a line gate run's factory run needs beyond its gate record (BE-3855). */
export interface LineFactoryRunInput {
  harnessRoot: string;
  /** Where the run's tree result and proof live. */
  checkoutDir: string;
  /** The gated tree; without one there is no factory run. */
  treeHash: string;
  /** Every stage the station's cumulative gate needs: the policy. */
  required: readonly string[];
  kindById?: ReadonlyMap<string, string>;
  /** The line's `lineProgramHash` (its `programHash` in `FactoryLines`). */
  policyDigest?: string;
  /** The run's proof, when one was attested. */
  attestationDigest?: string;
  /** Slot work dir: the repository is its remote's, as on the slot's Attempt. */
  workDir?: string;
  sessions?: readonly FactoryRunSessionRef[];
}

/**
 * A line gate run as a factory run (BE-3855): the `FactoryRun` with its line,
 * station and `line:<line>/<station>` policy, its `StageResult`s, and its
 * proof when one was attested. Line gate stages keep no logs, so there is no
 * evidence. Empty for a personal line, a skipped gate, or one that reuses an
 * earlier pass (nothing ran: the earlier run was sent).
 */
export function lineFactoryRunBatch(gate: LineGateRun, input: LineFactoryRunInput): Required<Pick<IngestPublishBatch, 'records' | 'proofs'>> {
  if (gate.scope === 'personal' || gate.skipped || gate.reusedFrom) return { records: [], proofs: [] };
  const stages = lineRunStages({ stages: gate.stages, required: [...input.required], kindById: input.kindById });
  const factoryRun = {
    type: 'FactoryRun',
    factoryRunId: gate.gateRunId,
    attemptId: gate.attemptId ?? null,
    repositoryUrl: slotRepositoryUrl(input.workDir, input.harnessRoot) ?? null,
    tree: input.treeHash,
    verdict: gate.pass ? 'pass' : 'fail',
    policy: {
      id: linePolicyId(gate.lineId, gate.stationId),
      digest: input.policyDigest ?? null,
      required: [...new Set(input.required)],
    },
    factoryLine: gate.lineId,
    station: gate.stationId,
    traceId: verificationTraceId(gate.gateRunId),
    startedAt: gate.startedAt,
    finishedAt: gate.finishedAt,
    sessions: input.sessions ?? [],
    stages: stages.map((stage) => stage.id),
  };
  const records = [
    factoryRun,
    ...stages.map((stage) => ({
      type: 'StageResult',
      factoryRunId: gate.gateRunId,
      stageId: stage.id,
      status: stage.status,
      addedBy: stage.addedBy,
      kind: stage.kind ?? null,
      durationMs: stage.durationMs ?? null,
      logDigest: null,
      artifacts: [],
    })),
  ];
  const proofs: DsseEnvelope[] = [];
  if (input.attestationDigest) {
    for (const dir of [input.checkoutDir, input.harnessRoot]) {
      const entry = readAttestationEntry(lineAttestationFilePath(dir, input.treeHash, gate.lineId, gate.stationId));
      const envelope = entry && entry.digest === input.attestationDigest
        ? DsseEnvelopeSchema.safeParse(entry.envelope)
        : undefined;
      if (!envelope?.success) continue;
      proofs.push(envelope.data);
      break;
    }
  }
  return { records, proofs };
}

/**
 * `har line gate`: the gate run of a team line, with the full line list ahead
 * of it so a receiver that has not seen the line yet gets it, and, given
 * `factoryRun`, the run as a factory run (BE-3855). Both are sent until the
 * UIs read factory runs only. Never throws.
 */
export async function publishLineGateRun(
  gate: LineGateRun,
  options: PublishOptions = {},
  factoryRun?: LineFactoryRunInput,
): Promise<PublishResult> {
  try {
    if (!getIngestQueueRoot(options.env) || gate.scope === 'personal') return { queued: [] };
    const repoPath = gate.harnessRoot ?? gate.repoPath;
    const run = factoryRun ? lineFactoryRunBatch(gate, factoryRun) : { records: [], proofs: [] };
    const record = buildLineGateRunRecord(gate, originUrl(repoPath));
    const lines = record ? buildFactoryLinesRecord(repoPath) : undefined;
    const extensionRecords = record ? [...(lines ? [lines] : []), record] : [];
    if (extensionRecords.length === 0 && run.records.length === 0) return { queued: [] };
    return await publishIngest({ records: run.records, proofs: run.proofs, extensionRecords }, { repoPath, ...options });
  } catch {
    return { queued: [] };
  }
}

const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * `CommitGateSkip` from a gate skip record (`.har/gate-skips/…`), with the
 * repository URL in place of every local path (BE-3893). Undefined for a
 * repository without a remote, which keeps it local.
 */
export function buildCommitGateSkipRecord(skip: CommitGateSkip, repositoryUrl: string | undefined): unknown {
  if (!repositoryUrl || !GIT_OBJECT_ID.test(skip.commitSha) || !GIT_OBJECT_ID.test(skip.tree)) return undefined;
  const committedAt = Date.parse(skip.committedAt);
  return {
    type: 'CommitGateSkip',
    repositoryUrl,
    commitSha: skip.commitSha,
    tree: skip.tree,
    branch: nullable(skip.branch)?.slice(0, 256) ?? null,
    authorName: nullable(skip.authorName)?.slice(0, 256) ?? null,
    authorEmail: nullable(skip.authorEmail)?.slice(0, 320) ?? null,
    committedAt: new Date(Number.isNaN(committedAt) ? Date.parse(skip.recordedAt) : committedAt).toISOString(),
    via: skip.via,
    reason: skip.via === 'skip-env' ? nullable(skip.reason)?.slice(0, GATE_REASON_MAX) ?? null : null,
    agentId: skip.agentId ?? null,
    workUnitId: nullable(skip.workUnitId),
    attemptId: nullable(skip.attemptId),
  };
}

/** Queue gate skip records for Kerno (sent once it lists `CommitGateSkip`). Never throws. */
export function queueCommitGateSkips(
  harnessRoot: string,
  skips: readonly CommitGateSkip[],
  options: PublishOptions = {},
): string[] {
  try {
    if (!getIngestQueueRoot(options.env) || skips.length === 0) return [];
    const repositoryUrl = originUrl(harnessRoot);
    const records = skips.map((skip) => buildCommitGateSkipRecord(skip, repositoryUrl)).filter((record) => record !== undefined);
    const queued = new Set<string>();
    for (let i = 0; i < records.length; i += INGEST_V2_MAX_RECORDS_PER_BATCH) {
      queueIngest({ extensionRecords: records.slice(i, i + INGEST_V2_MAX_RECORDS_PER_BATCH) }, { repoPath: harnessRoot, ...options })
        .forEach((name) => queued.add(name));
    }
    return [...queued];
  } catch {
    return [];
  }
}

/** Post-commit: send one commit made past the gate (queued for Kerno, bounded, fail-open). Never throws. */
export async function publishCommitGateSkip(skip: CommitGateSkip, options: PublishOptions = {}): Promise<PublishResult> {
  try {
    if (!getIngestQueueRoot(options.env)) return { queued: [] };
    const record = buildCommitGateSkipRecord(skip, originUrl(skip.harnessRoot));
    if (!record) return { queued: [] };
    return await publishIngest({ extensionRecords: [record] }, { repoPath: skip.harnessRoot, ...options });
  } catch {
    return { queued: [] };
  }
}
