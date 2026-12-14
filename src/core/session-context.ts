import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SESSION_CONTEXT_ATTEMPT_ATTR,
  SESSION_CONTEXT_DIR,
  SESSION_CONTEXT_VERSION,
  SessionContextSchema,
  WORK_UNIT_SOURCE_SESSION,
  segmentInForce,
  sessionContextAttributeProblems,
  sessionContextRelativePath,
  type AttemptTelemetry,
  type FactoryRunSessionRef,
  type SessionContext,
  type SessionSegment,
  type SessionSegmentReason,
} from '../harness/schema';
import { FileLockTimeoutError, withFileLock, type FileLockOptions } from '../utils/file-lock';
import { readGitRemote, sanitizeGitRemoteUrl } from './git-remote';
import { currentAgentSession, type InnermostAgentResolver } from './session-bindings';
import {
  addSessionWorkUnitChild,
  createWorkAttempt,
  findWorkAttempt,
  findWorkUnit,
  linkWorkUnitParent,
  listWorkAttempts,
  markWorkAttemptEnded,
  upsertWorkUnit,
  workAttemptEndLookup,
} from './work-units';

/**
 * Session context files (ADR 0004 section 2): the CLI is their only writer.
 *
 * `har env launch` opens a segment for the agent session that ran it (closing
 * that session's open segment first). `teardown` / `complete` close every open
 * segment of the ending attempt, in every session file, whoever runs them. A
 * segment whose attempt has ended counts as closed for every reader even while
 * its `to` is still empty; every write here repairs such segments first.
 *
 * Files live at `~/.har/sessions/<agent-tool>/<session-id>.json`, mode 0600,
 * written atomically (temp file + rename). Every read-modify-write holds
 * `<file>.lock` (see {@link updateSessionContextFile}): HAR processes in other
 * repos may touch the same session at once, and an unlocked write could drop
 * the segment another one just added. A lock that cannot be had in time fails
 * the write loudly; it never writes without it.
 *
 * Boundaries (`from` / `to`) are the moment of the write decision, taken with
 * the lock held, unless a caller passes an explicit instant. Readers judge a
 * record by its event time against them, so a record emitted during the write
 * itself may fall on either side: skew up to the write latency is accepted.
 */

/** Attribute keys a segment carries (telemetry profile + OTel semconv). Never paths. */
export const SEGMENT_ATTR = {
  workUnitId: 'factory.work_unit.id',
  workUnitSource: 'factory.work_unit.source',
  attemptId: SESSION_CONTEXT_ATTEMPT_ATTR,
  slotId: 'factory.slot.id',
  repositoryUrl: 'vcs.repository.url.full',
  branch: 'vcs.ref.head.name',
} as const;

export interface AgentSessionRef {
  agentTool: string;
  sessionId: string;
  /**
   * Set for a subagent of the session (Claude Code's `agent_id`): it has its
   * own context file, `<session-id>/subagents/<subagent-id>.json` (ADR 0004
   * section 2b). Never a slot number: in HAR, `agentId` is the slot.
   */
  subagentId?: string;
}

/** The ref a context file stands for: its session, and its subagent when it is one's own. */
export function contextRef(context: Pick<SessionContext, 'agentTool' | 'sessionId' | 'subagentId'>): AgentSessionRef {
  return {
    agentTool: context.agentTool,
    sessionId: context.sessionId,
    ...(context.subagentId ? { subagentId: context.subagentId } : {}),
  };
}

/** One key per context file: the session, or one of its subagents. */
export function contextKey(agent: AgentSessionRef): string {
  return `${agent.agentTool}\0${agent.sessionId}\0${agent.subagentId ?? ''}`;
}

/** End time of an attempt that has ended, else undefined. */
export type AttemptEndLookup = (attemptId: string) => string | undefined;

const noAttemptEnded: AttemptEndLookup = () => undefined;

/** Overrides the session context directory (tests, sandboxes). Readers must be pointed at the same place. */
export const SESSION_CONTEXT_DIR_ENV = 'HAR_SESSIONS_DIR';

/** `~/.har/sessions`, or `$HAR_SESSIONS_DIR` when set; an explicit `home` wins over both. */
export function sessionContextRoot(home?: string): string {
  if (home) return path.join(home, SESSION_CONTEXT_DIR);
  const override = process.env[SESSION_CONTEXT_DIR_ENV]?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), SESSION_CONTEXT_DIR);
}

/** Path of a session's context file, or undefined when the ids are not safe path segments. */
export function sessionContextFile(agent: AgentSessionRef, home?: string): string | undefined {
  try {
    return path.join(
      sessionContextRoot(home),
      sessionContextRelativePath(agent.agentTool, agent.sessionId, agent.subagentId),
    );
  } catch {
    return undefined;
  }
}

export function readSessionContextFile(file: string): SessionContext | undefined {
  try {
    const parsed = SessionContextSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface SessionContextEntry {
  file: string;
  context: SessionContext;
}

/** Every readable session context file on this machine. Unreadable or invalid files are skipped. */
export function listSessionContexts(home?: string): SessionContextEntry[] {
  const root = sessionContextRoot(home);
  let tools: fs.Dirent[];
  try {
    tools = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: SessionContextEntry[] = [];
  for (const tool of tools) {
    if (!tool.isDirectory()) continue;
    const dir = path.join(root, tool.name);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.endsWith('.json')) {
        const file = path.join(dir, name);
        const context = readSessionContextFile(file);
        if (context && !context.subagentId) out.push({ file, context });
        continue;
      }
      // A session's subagents' own files (ADR 0004 section 2b).
      out.push(...listSubagentContexts(path.join(dir, name, 'subagents'), name));
    }
  }
  return out;
}

function listSubagentContexts(dir: string, sessionId: string): SessionContextEntry[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: SessionContextEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const context = readSessionContextFile(file);
    // A file stands only for the subagent its name says, of the session its directory says.
    if (context?.subagentId === name.slice(0, -'.json'.length) && context.sessionId === sessionId) {
      out.push({ file, context });
    }
  }
  return out;
}

/** Every context file of one session: its own, then each of its subagents'. */
export function listContextsOfSession(agent: AgentSessionRef, home?: string): SessionContextEntry[] {
  const own = sessionContextFile({ agentTool: agent.agentTool, sessionId: agent.sessionId }, home);
  if (!own) return [];
  const out: SessionContextEntry[] = [];
  const context = readSessionContextFile(own);
  if (context && !context.subagentId) out.push({ file: own, context });
  out.push(...listSubagentContexts(path.join(own.slice(0, -'.json'.length), 'subagents'), agent.sessionId));
  return out;
}

/** Atomic write (temp file + rename), file mode 0600, directories 0700. */
export function writeSessionContextFile(file: string, context: SessionContext): void {
  const parsed = SessionContextSchema.parse(context);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

function laterOf(a: string, b: string): string {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

// ---------------------------------------------------------------------------
// Locked read-modify-write
// ---------------------------------------------------------------------------

/**
 * A session file could not be locked in time. Nothing was written to it: a
 * write without the lock could drop a segment another HAR process just added.
 */
export class SessionContextLockError extends Error {
  readonly failures: readonly FileLockTimeoutError[];
  constructor(failures: readonly FileLockTimeoutError[]) {
    super(
      failures.length === 1
        ? `Session context not updated: ${failures[0].message}`
        : `Session context not updated for ${failures.length} sessions:\n${failures.map((f) => `  ${f.message}`).join('\n')}`,
    );
    this.name = 'SessionContextLockError';
    this.failures = [...failures];
  }
}

/** Lock timing for session files; tests shorten it. */
let sessionLockOptions: FileLockOptions = {};

export function setSessionContextLockOptions(options: FileLockOptions): void {
  sessionLockOptions = { ...options };
}

/**
 * The only way a session file changes: under `<file>.lock`, re-read the file,
 * let `mutate` decide from what is on disk now, write the result atomically.
 * `mutate` returning undefined writes nothing. Boundary timestamps that are not
 * given explicitly are taken inside `mutate`, i.e. at the write decision, once
 * the lock is held: a segment boundary is then off from the true moment by at
 * most the write latency (lock wait is excluded).
 */
export function updateSessionContextFile(
  file: string,
  mutate: (current: SessionContext | undefined) => SessionContext | undefined,
  lockOptions: FileLockOptions = {},
): SessionContext | undefined {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    return withFileLock(
      file,
      () => {
        const next = mutate(readSessionContextFile(file));
        if (next) writeSessionContextFile(file, next);
        return next;
      },
      { ...sessionLockOptions, ...lockOptions },
    );
  } catch (err) {
    if (err instanceof FileLockTimeoutError) throw new SessionContextLockError([err]);
    throw err;
  }
}

function boundary(at: string | undefined): string {
  return new Date(at ?? Date.now()).toISOString();
}

/**
 * Set `to` on open segments whose attempt has ended: the attempt's end time
 * (never before the segment's `from`). Returns a new context when anything
 * changed, else undefined.
 */
export function repairEndedSegments(
  context: SessionContext,
  attemptEndedAt: AttemptEndLookup,
): SessionContext | undefined {
  let changed = false;
  const segments = context.segments.map((segment) => {
    if (segment.to !== null) return segment;
    const attemptId = segment.attributes[SEGMENT_ATTR.attemptId];
    const endedAt = attemptId ? attemptEndedAt(attemptId) : undefined;
    if (!endedAt || Number.isNaN(Date.parse(endedAt))) return segment;
    changed = true;
    return { ...segment, to: laterOf(segment.from, new Date(endedAt).toISOString()) };
  });
  return changed ? { ...context, segments } : undefined;
}

const REPAIR_LOCK_TIMEOUT_MS = 500;

/** Repair every session file on this machine (see {@link repairEndedSegments}). */
export function repairAllSessionContexts(attemptEndedAt: AttemptEndLookup, home?: string): number {
  let repaired = 0;
  for (const entry of listSessionContexts(home)) {
    if (!repairEndedSegments(entry.context, attemptEndedAt)) continue;
    try {
      const written = updateSessionContextFile(
        entry.file,
        (current) => (current ? repairEndedSegments(current, attemptEndedAt) : undefined),
        // A repair is optional: never hold up the write that triggered it on a busy file.
        { timeoutMs: Math.min(sessionLockOptions.timeoutMs ?? REPAIR_LOCK_TIMEOUT_MS, REPAIR_LOCK_TIMEOUT_MS) },
      );
      if (written) repaired += 1;
    } catch {
      // Best effort (a busy lock included): readers already treat these segments as closed.
    }
  }
  return repaired;
}

/**
 * Which slot occupancy a segment belongs to. With an attempt, the attempt id
 * decides alone. A slot launched without a work unit has no attempt; its
 * segments are matched by slot id, branch and repository, and only segments
 * that carry no attempt id match.
 */
export interface SegmentOccupancy {
  attemptId?: string;
  slotId: string;
  branch?: string;
  repositoryUrl?: string;
}

export function segmentBelongsTo(segment: SessionSegment, occupancy: SegmentOccupancy): boolean {
  const attemptId = segment.attributes[SEGMENT_ATTR.attemptId];
  if (occupancy.attemptId) return attemptId === occupancy.attemptId;
  if (attemptId) return false;
  return (
    segment.attributes[SEGMENT_ATTR.slotId] === occupancy.slotId &&
    (segment.attributes[SEGMENT_ATTR.branch] ?? undefined) === occupancy.branch &&
    (segment.attributes[SEGMENT_ATTR.repositoryUrl] ?? undefined) === occupancy.repositoryUrl
  );
}

/**
 * The attribute map of a new segment: only telemetry-profile and semconv keys,
 * empty values dropped, and anything a session context must not hold (paths)
 * removed rather than written.
 */
export function buildSegmentAttributes(input: {
  workUnitId?: string;
  workUnitSource?: string;
  attemptId?: string;
  /** Absent for an automatic attempt, which runs in no slot. */
  slotId?: number | string;
  repositoryUrl?: string;
  branch?: string;
}): Record<string, string> {
  const candidates: Array<[string, string | undefined]> = [
    [SEGMENT_ATTR.workUnitId, input.workUnitId],
    [SEGMENT_ATTR.workUnitSource, input.workUnitSource],
    [SEGMENT_ATTR.attemptId, input.attemptId],
    [SEGMENT_ATTR.slotId, input.slotId === undefined ? undefined : String(input.slotId)],
    [SEGMENT_ATTR.repositoryUrl, input.repositoryUrl],
    [SEGMENT_ATTR.branch, input.branch],
  ];
  const attributes: Record<string, string> = {};
  for (const [key, value] of candidates) {
    const trimmed = value?.trim();
    if (!trimmed) continue;
    if (sessionContextAttributeProblems({ [key]: trimmed }).length > 0) continue;
    attributes[key] = trimmed;
  }
  return attributes;
}

/**
 * Append an open segment to what is on disk (already repaired), closing the
 * session's open segment at the same instant. The instant never goes back
 * before the last boundary, so segments stay ordered and non-overlapping even
 * with a skewed clock.
 */
function appendSegment(
  agent: AgentSessionRef,
  current: SessionContext | undefined,
  segment: { at: string; reason: string; attributes: Record<string, string> },
): SessionContext {
  let at = segment.at;
  const segments: SessionSegment[] = (current?.segments ?? []).map((s) => ({ ...s }));
  const last = segments[segments.length - 1];
  if (last) {
    const floor = last.to ?? last.from;
    if (Date.parse(at) < Date.parse(floor)) at = new Date(floor).toISOString();
    if (last.to === null) last.to = at;
  }
  segments.push({ from: at, to: null, reason: segment.reason, attributes: { ...segment.attributes } });
  return {
    version: SESSION_CONTEXT_VERSION,
    agentTool: agent.agentTool,
    sessionId: agent.sessionId,
    ...(agent.subagentId ? { subagentId: agent.subagentId } : {}),
    segments,
  };
}

export interface OpenSegmentInput {
  agent: AgentSessionRef;
  attributes: Record<string, string>;
  /** ISO timestamp; defaults to the write decision (lock held). */
  at?: string;
  attemptEndedAt?: AttemptEndLookup;
  home?: string;
  /** Why the segment opens (default `launch`). */
  reason?: SessionSegmentReason;
}

/**
 * Open a segment for one agent session (`har env launch`). The session's open
 * segment, if any, is closed at the same instant. Returns the written context,
 * or undefined when the session ids cannot name a file. Throws
 * {@link SessionContextLockError} when the file stays locked.
 */
export function openSessionSegment(input: OpenSegmentInput): SessionContext | undefined {
  const file = sessionContextFile(input.agent, input.home);
  if (!file) return undefined;
  const ended = input.attemptEndedAt ?? noAttemptEnded;
  repairAllSessionContexts(ended, input.home);
  return updateSessionContextFile(file, (current) =>
    appendSegment(input.agent, current ? (repairEndedSegments(current, ended) ?? current) : undefined, {
      at: boundary(input.at),
      reason: input.reason ?? 'launch',
      attributes: input.attributes,
    }),
  );
}

/**
 * Close one session's open segment, if it has one, at the write decision (or
 * `at`), opening nothing. Throws {@link SessionContextLockError} when the file
 * stays locked.
 */
export function closeOpenSessionSegment(input: {
  agent: AgentSessionRef;
  at?: string;
  attemptEndedAt?: AttemptEndLookup;
  home?: string;
}): SessionContext | undefined {
  const file = sessionContextFile(input.agent, input.home);
  if (!file) return undefined;
  const ended = input.attemptEndedAt ?? noAttemptEnded;
  return updateSessionContextFile(file, (current) => {
    if (!current) return undefined;
    const fresh = repairEndedSegments(current, ended) ?? current;
    const last = fresh.segments[fresh.segments.length - 1];
    if (!last || last.to !== null) return fresh === current ? undefined : fresh;
    const to = laterOf(last.from, boundary(input.at));
    return { ...fresh, segments: fresh.segments.map((s) => (s === last ? { ...s, to } : s)) };
  });
}

export interface ClosedSegment extends AgentSessionRef {
  from: string;
  to: string;
  attributes: Record<string, string>;
}

/**
 * Run `update` for every session file whose listed copy passes `relevant`.
 * Lock timeouts do not stop the others; they are thrown together at the end.
 */
function updateEachSessionFile(
  home: string | undefined,
  relevant: (context: SessionContext) => boolean,
  update: (file: string) => void,
): void {
  const failures: FileLockTimeoutError[] = [];
  for (const entry of listSessionContexts(home)) {
    if (!relevant(entry.context)) continue;
    try {
      update(entry.file);
    } catch (err) {
      if (err instanceof SessionContextLockError) {
        failures.push(...err.failures);
        continue;
      }
      throw err;
    }
  }
  if (failures.length > 0) throw new SessionContextLockError(failures);
}

function lastOpenBelonging(context: SessionContext, occupancy: SegmentOccupancy): SessionSegment | undefined {
  const last = context.segments[context.segments.length - 1];
  return last && last.to === null && segmentBelongsTo(last, occupancy) ? last : undefined;
}

/**
 * Close every open segment of an occupancy, in every session file
 * (`teardown`, `complete`, `work-bind`). Keyed by the attempt, not by the
 * caller: a terminal with no agent session closes the agent's segments too.
 * Each file is decided under its lock; a file that stays locked is skipped and
 * reported by a {@link SessionContextLockError} after the others are written.
 */
export function closeSegmentsForOccupancy(input: {
  occupancy: SegmentOccupancy;
  at?: string;
  attemptEndedAt?: AttemptEndLookup;
  home?: string;
}): ClosedSegment[] {
  const ended = input.attemptEndedAt ?? noAttemptEnded;
  repairAllSessionContexts(ended, input.home);
  const closed: ClosedSegment[] = [];
  updateEachSessionFile(
    input.home,
    (context) => lastOpenBelonging(context, input.occupancy) !== undefined,
    (file) => {
      updateSessionContextFile(file, (current) => {
        if (!current) return undefined;
        const fresh = repairEndedSegments(current, ended) ?? current;
        const open = lastOpenBelonging(fresh, input.occupancy);
        if (!open) return fresh === current ? undefined : fresh;
        const to = laterOf(open.from, boundary(input.at));
        closed.push({ ...contextRef(fresh), from: open.from, to, attributes: open.attributes });
        return { ...fresh, segments: fresh.segments.map((s) => (s === open ? { ...s, to } : s)) };
      });
    },
  );
  return closed;
}

/**
 * `har env work-bind` gives a running slot a new attempt. Sessions working in
 * the slot under the old occupancy keep working there: in one locked write per
 * session file, its open segment is closed and a new one with the new
 * attributes opened at the same instant. The session running the bind gets a
 * new segment too.
 */
export function rebindSessionSegments(input: {
  before: SegmentOccupancy;
  attributes: Record<string, string>;
  caller?: AgentSessionRef | null;
  at?: string;
  attemptEndedAt?: AttemptEndLookup;
  home?: string;
}): AgentSessionRef[] {
  const ended = input.attemptEndedAt ?? noAttemptEnded;
  repairAllSessionContexts(ended, input.home);
  const opened: AgentSessionRef[] = [];
  const key = contextKey;
  const done = new Set<string>();
  let failure: SessionContextLockError | undefined;
  try {
    updateEachSessionFile(
      input.home,
      (context) => lastOpenBelonging(context, input.before) !== undefined,
      (file) => {
        updateSessionContextFile(file, (current) => {
          if (!current) return undefined;
          const fresh = repairEndedSegments(current, ended) ?? current;
          if (!lastOpenBelonging(fresh, input.before)) return fresh === current ? undefined : fresh;
          const agent = contextRef(fresh);
          done.add(key(agent));
          opened.push(agent);
          return appendSegment(agent, fresh, { at: boundary(input.at), reason: 'launch', attributes: input.attributes });
        });
      },
    );
  } catch (err) {
    if (!(err instanceof SessionContextLockError)) throw err;
    failure = err;
  }
  if (input.caller && !done.has(key(input.caller))) {
    try {
      const caller = contextRef(input.caller);
      const context = openSessionSegment({
        agent: caller,
        attributes: input.attributes,
        at: input.at,
        attemptEndedAt: ended,
        home: input.home,
      });
      if (context) opened.push(caller);
    } catch (err) {
      if (!(err instanceof SessionContextLockError)) throw err;
      failure = failure ? mergeLockErrors(failure, err) : err;
    }
  }
  if (failure) throw failure;
  return opened;
}

function mergeLockErrors(a: SessionContextLockError, b: SessionContextLockError): SessionContextLockError {
  return new SessionContextLockError([...a.failures, ...b.failures]);
}

/** The segment of a session in force now (ended attempts count as closed). */
export function openSegmentOf(
  agent: AgentSessionRef,
  options: { attemptEndedAt?: AttemptEndLookup; home?: string; at?: string } = {},
): SessionSegment | undefined {
  const file = sessionContextFile(agent, options.home);
  const context = file ? readSessionContextFile(file) : undefined;
  if (!context) return undefined;
  const ended = options.attemptEndedAt ?? noAttemptEnded;
  return segmentInForce(context, options.at ?? Date.now(), { isAttemptEnded: (id) => ended(id) !== undefined });
}

/**
 * Sessions whose segments for an occupancy overlap the run window
 * `[windowStart, windowEnd]` (ADR 0004 section 4). One ref per session: the
 * earliest overlap start and the latest overlap end (`null` while a segment
 * is still open). The session that ran the verify is flagged `ranVerify`; when
 * it has no overlapping segment (it verified without launching), it is listed
 * with the verify's own interval.
 */
export function computeSessionRefs(input: {
  occupancy: SegmentOccupancy;
  windowStart?: string;
  windowEnd: string;
  ranVerify?: AgentSessionRef | null;
  verifyStartedAt?: string;
  attemptEndedAt?: AttemptEndLookup;
  home?: string;
}): FactoryRunSessionRef[] {
  const ended = input.attemptEndedAt ?? noAttemptEnded;
  const windowEnd = Date.parse(input.windowEnd);
  const windowStart = input.windowStart ? Date.parse(input.windowStart) : Number.NEGATIVE_INFINITY;
  const refs = new Map<string, FactoryRunSessionRef>();
  const key = (agent: AgentSessionRef) => `${agent.agentTool}\0${agent.sessionId}`;

  for (const { context } of listSessionContexts(input.home)) {
    for (const segment of context.segments) {
      if (!segmentBelongsTo(segment, input.occupancy)) continue;
      const attemptId = segment.attributes[SEGMENT_ATTR.attemptId];
      const effectiveTo = segment.to ?? (attemptId ? ended(attemptId) : undefined) ?? null;
      const from = Date.parse(segment.from);
      const to = effectiveTo === null ? Number.POSITIVE_INFINITY : Date.parse(effectiveTo);
      if (from > windowEnd || to < windowStart) continue;
      const overlapFrom = new Date(Math.max(from, windowStart)).toISOString();
      const overlapTo = effectiveTo === null ? null : new Date(Math.min(to, windowEnd)).toISOString();
      const ref: FactoryRunSessionRef = {
        agentTool: context.agentTool,
        sessionId: context.sessionId,
        from: overlapFrom,
        to: overlapTo,
        ranVerify: false,
      };
      const previous = refs.get(key(ref));
      refs.set(key(ref), previous ? mergeSessionRef(previous, ref) : ref);
    }
  }

  if (input.ranVerify) {
    const existing = refs.get(key(input.ranVerify));
    if (existing) {
      existing.ranVerify = true;
    } else {
      const from = new Date(input.verifyStartedAt ?? input.windowEnd).toISOString();
      refs.set(key(input.ranVerify), {
        agentTool: input.ranVerify.agentTool,
        sessionId: input.ranVerify.sessionId,
        from,
        to: new Date(input.windowEnd).toISOString(),
        ranVerify: true,
      });
    }
  }
  return sortSessionRefs([...refs.values()]);
}

function mergeSessionRef(a: FactoryRunSessionRef, b: FactoryRunSessionRef): FactoryRunSessionRef {
  const from = Date.parse(a.from) <= Date.parse(b.from) ? a.from : b.from;
  const to = a.to === null || b.to === null ? null : laterOf(a.to, b.to);
  return { agentTool: a.agentTool, sessionId: a.sessionId, from, to, ranVerify: a.ranVerify || b.ranVerify };
}

function sortSessionRefs(refs: FactoryRunSessionRef[]): FactoryRunSessionRef[] {
  return refs.sort(
    (a, b) =>
      a.from.localeCompare(b.from) || a.agentTool.localeCompare(b.agentTool) || a.sessionId.localeCompare(b.sessionId),
  );
}

/**
 * Merge the session refs of a re-verify of the same tree into the stored list
 * (ADR 0004 section 4: merged, never replaced). Per session: the earliest
 * `from`; `to` from the newer computation when it says the session is still
 * open, else the later of both; `ranVerify` if either says so. Sessions only
 * in the stored list are kept.
 */
export function mergeSessionRefs(
  stored: readonly FactoryRunSessionRef[] | undefined,
  fresh: readonly FactoryRunSessionRef[],
): FactoryRunSessionRef[] {
  const out = new Map<string, FactoryRunSessionRef>();
  const key = (ref: FactoryRunSessionRef) => `${ref.agentTool}\0${ref.sessionId}`;
  for (const ref of stored ?? []) out.set(key(ref), { ...ref });
  for (const ref of fresh) {
    const old = out.get(key(ref));
    if (!old) {
      out.set(key(ref), { ...ref });
      continue;
    }
    out.set(key(ref), {
      agentTool: ref.agentTool,
      sessionId: ref.sessionId,
      from: Date.parse(old.from) <= Date.parse(ref.from) ? old.from : ref.from,
      to: ref.to === null ? null : old.to === null ? ref.to : laterOf(old.to, ref.to),
      ranVerify: old.ranVerify || ref.ranVerify,
    });
  }
  return sortSessionRefs([...out.values()]);
}

// ---------------------------------------------------------------------------
// Slot lifecycle glue (launch, teardown/complete, work-bind, verify)
// ---------------------------------------------------------------------------

type Env = Readonly<Record<string, string | undefined>>;

interface SlotOccupancySource {
  agentId: number;
  attemptId?: string;
  workUnitId?: string;
  branch?: string;
  workDir?: string;
}

/** Credential-free `origin` URL of a checkout, or undefined (no remote, local path). */
export function repositoryUrlOf(dir: string | undefined): string | undefined {
  return dir ? sanitizeGitRemoteUrl(readGitRemote(dir)) : undefined;
}

/**
 * The repository URL of a slot: its work dir's remote, else the harness root's.
 * Teardown and complete send their records after the slot's worktree is
 * removed; the main checkout has the same remote.
 */
export function slotRepositoryUrl(workDir: string | undefined, harnessRoot: string): string | undefined {
  return repositoryUrlOf(workDir) ?? repositoryUrlOf(harnessRoot);
}

export function slotSegmentOccupancy(
  session: SlotOccupancySource,
  harnessRoot: string,
): SegmentOccupancy {
  return {
    attemptId: session.attemptId,
    slotId: String(session.agentId),
    branch: session.branch,
    repositoryUrl: slotRepositoryUrl(session.workDir, harnessRoot),
  };
}

export function slotSegmentAttributes(session: SlotOccupancySource, harnessRoot: string): Record<string, string> {
  const source = session.workUnitId ? findWorkUnit(harnessRoot, session.workUnitId)?.source : undefined;
  return buildSegmentAttributes({
    workUnitId: session.workUnitId,
    workUnitSource: source,
    attemptId: session.attemptId,
    slotId: session.agentId,
    repositoryUrl: slotRepositoryUrl(session.workDir, harnessRoot),
    branch: session.branch,
  });
}

/** `session-` + the first 16 hex chars of sha256(`<agentTool>:<sessionId>`). */
export function automaticWorkUnitId(agent: AgentSessionRef): string {
  const digest = crypto.createHash('sha256').update(`${agent.agentTool}:${agent.sessionId}`).digest('hex');
  return `session-${digest.slice(0, 16)}`;
}

const AGENT_TOOL_NAMES: Readonly<Record<string, string>> = {
  claude_code: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
};
const TITLE_MAX_LENGTH = 256;
const TITLE_LISTED_UNITS = 3;

/**
 * The title of a session's automatic work unit: the agent, then the units it
 * launched, in link order (`Claude Code session · ENG-1, ENG-2, ENG-3 +2`).
 */
export function automaticWorkUnitTitle(agentTool: string, childWorkUnitIds: readonly string[] = []): string {
  const session = `${AGENT_TOOL_NAMES[agentTool] ?? agentTool} session`;
  for (let listed = Math.min(TITLE_LISTED_UNITS, childWorkUnitIds.length); listed > 0; listed--) {
    const rest = childWorkUnitIds.length - listed;
    const title = `${session} · ${childWorkUnitIds.slice(0, listed).join(', ')}${rest > 0 ? ` +${rest}` : ''}`;
    if (title.length <= TITLE_MAX_LENGTH) return title;
  }
  return childWorkUnitIds.length > 0 ? `${session} +${childWorkUnitIds.length}` : session;
}

/**
 * Give a work unit the session's automatic unit as parent (see
 * {@link linkWorkUnitParent}); a unit linked is named in the automatic unit's title.
 */
export function linkUnderAutomaticUnit(
  harnessRoot: string,
  agent: AgentSessionRef,
  workUnitId: string,
): ReturnType<typeof linkWorkUnitParent> {
  const automaticId = automaticWorkUnitId(agent);
  const result = linkWorkUnitParent(harnessRoot, workUnitId, automaticId);
  if (result === 'linked') {
    addSessionWorkUnitChild(harnessRoot, automaticId, workUnitId, (children) =>
      automaticWorkUnitTitle(agent.agentTool, children),
    );
  }
  return result;
}

export interface AutomaticAttempt {
  workUnitId: string;
  attemptId: string;
  /** True when this call created the attempt (and the work unit, the first time). */
  created: boolean;
}

/**
 * The automatic work unit of an agent session that orchestrates slots, and its
 * live attempt in this harness: created on first need, reused after. The
 * attempt has no slot. HAR never ends it: the session is the only thing it
 * stands for, and HAR does not see a session end. Its segments are closed by
 * the session's next segment, like any other.
 */
export function ensureAutomaticAttempt(options: {
  harnessRoot: string;
  agent: AgentSessionRef;
  at?: string;
  telemetry?: AttemptTelemetry;
}): AutomaticAttempt {
  const workUnitId = automaticWorkUnitId(options.agent);
  if (!findWorkUnit(options.harnessRoot, workUnitId)) {
    upsertWorkUnit(options.harnessRoot, {
      workUnitId,
      source: WORK_UNIT_SOURCE_SESSION,
      title: automaticWorkUnitTitle(options.agent.agentTool),
    });
  }
  const live = listWorkAttempts(options.harnessRoot).find(
    (attempt) => attempt.workUnitId === workUnitId && !attempt.endedAt,
  );
  if (live) return { workUnitId, attemptId: live.attemptId, created: false };
  const attempt = createWorkAttempt(options.harnessRoot, {
    attemptId: crypto.randomUUID(),
    workUnitId,
    agentId: null,
    launchedBy: { agentTool: options.agent.agentTool, sessionId: options.agent.sessionId },
    ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    ...(options.at ? { createdAt: new Date(options.at).toISOString() } : {}),
  });
  return { workUnitId, attemptId: attempt.attemptId, created: true };
}

/** True when a segment is on the session's own automatic work unit. */
export function isAutomaticSegment(segment: SessionSegment, agent: AgentSessionRef): boolean {
  return (
    segment.attributes[SEGMENT_ATTR.workUnitSource] === WORK_UNIT_SOURCE_SESSION &&
    segment.attributes[SEGMENT_ATTR.workUnitId] === automaticWorkUnitId(agent)
  );
}

/**
 * What a launch did to the launching context's file (ADR 0004 sections 2a, 2b):
 *
 * - `none`: no agent session detected, a slot without a work unit, or the
 *   context already works under this occupancy (a resumed launch);
 * - `launch`: the context had no live segment, and now works in the slot;
 * - `orchestrator`: the context held a live segment elsewhere (another slot's
 *   attempt), or it is a session whose subagents launched other slots: it
 *   orchestrates, so it moved to its session's automatic attempt instead of to
 *   the new slot;
 * - `automatic`: the context was already on its session's automatic attempt and stays;
 * - `released`: the context held a live segment elsewhere but the orchestrator
 *   rule is off (a receiver or the installed otel-hook cannot handle automatic
 *   attempts yet): that segment is closed and none opened, so its own usage
 *   stays unattributed instead of landing on the wrong slot.
 *
 * The launching context is a session, or one of its subagents (`agent.subagentId`).
 */
export type LaunchSegmentAction =
  | { action: 'none'; agent: AgentSessionRef | null }
  | { action: 'launch'; agent: AgentSessionRef; context: SessionContext | undefined }
  | {
      action: 'orchestrator';
      agent: AgentSessionRef;
      context: SessionContext | undefined;
      automatic: AutomaticAttempt;
      /** The attempt of the segment the context left, when it had one. */
      previousAttemptId?: string;
      /** The work unit of the segment the context left (the slot it already held), when it had one. */
      previousWorkUnitId?: string;
      /** The repository of the segment the context left, when it said. */
      previousRepositoryUrl?: string;
    }
  | { action: 'automatic'; agent: AgentSessionRef; attemptId?: string }
  | { action: 'released'; agent: AgentSessionRef; previousAttemptId?: string };

/** A slot launched earlier in the same session, by the session or any of its subagents. */
export interface SessionLaunch {
  attemptId: string;
  workUnitId?: string;
  repositoryUrl?: string;
}

export type LaunchSegmentResult = LaunchSegmentAction & {
  /**
   * A subagent launched: what that did to its session's own file (section 2b).
   * Absent when the launcher is the session itself, or nothing changed there.
   */
  parent?: Exclude<LaunchSegmentAction, { action: 'none' | 'launch' }>;
  /**
   * Other slots launched in the same session (by it or by any of its
   * subagents), when the session now orchestrates: their units go under its
   * automatic unit too.
   */
  sessionLaunches?: SessionLaunch[];
};

/**
 * The slots a session launched that are still live, by the session or any of
 * its subagents: the attempts of its `launch` segments, oldest first. A launch
 * is live while its segment is open, or while its attempt is known here and
 * has not ended (the launcher may have moved on since). A slot completed
 * before the next launch does not count: launching one slot after another is
 * not orchestrating.
 */
export function liveLaunchesOfSession(
  agent: AgentSessionRef,
  options: { harnessRoot: string; attemptEndedAt: AttemptEndLookup; home?: string },
): SessionLaunch[] {
  const byAttempt = new Map<string, SessionLaunch & { from: string }>();
  const live = (segment: SessionSegment, attemptId: string): boolean => {
    if (options.attemptEndedAt(attemptId) !== undefined) return false;
    if (segment.to === null) return true;
    const attempt = findWorkAttempt(options.harnessRoot, attemptId);
    return attempt !== undefined && !attempt.endedAt;
  };
  for (const { context } of listContextsOfSession(agent, options.home)) {
    for (const segment of context.segments) {
      if (segment.reason !== 'launch') continue;
      const attemptId = segment.attributes[SEGMENT_ATTR.attemptId];
      if (!attemptId || segment.attributes[SEGMENT_ATTR.workUnitSource] === WORK_UNIT_SOURCE_SESSION) continue;
      if (!live(segment, attemptId)) continue;
      const seen = byAttempt.get(attemptId);
      if (seen && Date.parse(seen.from) <= Date.parse(segment.from)) continue;
      const workUnitId = segment.attributes[SEGMENT_ATTR.workUnitId];
      const repositoryUrl = segment.attributes[SEGMENT_ATTR.repositoryUrl];
      byAttempt.set(attemptId, {
        attemptId,
        from: segment.from,
        ...(workUnitId ? { workUnitId } : {}),
        ...(repositoryUrl ? { repositoryUrl } : {}),
      });
    }
  }
  return [...byAttempt.values()]
    .sort((a, b) => Date.parse(a.from) - Date.parse(b.from))
    .map(({ from: _from, ...launch }) => launch);
}

interface LaunchRuleInput {
  harnessRoot: string;
  session: SlotOccupancySource;
  agent: AgentSessionRef;
  at?: string;
  home?: string;
  telemetry?: AttemptTelemetry;
  orchestrator: boolean;
  attemptEndedAt: AttemptEndLookup;
}

/** Move a context to its session's automatic attempt (it orchestrates). */
function moveToAutomatic(
  input: LaunchRuleInput,
  current: SessionSegment | undefined,
): Extract<LaunchSegmentAction, { action: 'orchestrator' }> {
  const session = { agentTool: input.agent.agentTool, sessionId: input.agent.sessionId };
  const automatic = ensureAutomaticAttempt({
    harnessRoot: input.harnessRoot,
    agent: session,
    at: input.at,
    telemetry: input.telemetry,
  });
  const context = openSessionSegment({
    agent: input.agent,
    attributes: buildSegmentAttributes({
      workUnitId: automatic.workUnitId,
      workUnitSource: WORK_UNIT_SOURCE_SESSION,
      attemptId: automatic.attemptId,
      repositoryUrl: slotRepositoryUrl(input.session.workDir, input.harnessRoot),
    }),
    at: input.at,
    attemptEndedAt: input.attemptEndedAt,
    home: input.home,
    reason: 'orchestrator',
  });
  const previousAttemptId = current?.attributes[SEGMENT_ATTR.attemptId];
  const previousWorkUnitId = current?.attributes[SEGMENT_ATTR.workUnitId];
  const previousRepositoryUrl = current?.attributes[SEGMENT_ATTR.repositoryUrl];
  return {
    action: 'orchestrator',
    agent: input.agent,
    context,
    automatic,
    ...(previousAttemptId ? { previousAttemptId } : {}),
    ...(previousWorkUnitId ? { previousWorkUnitId } : {}),
    ...(previousRepositoryUrl ? { previousRepositoryUrl } : {}),
  };
}

/**
 * The launch rule for one context file. `orchestrates` says the context's
 * session's subagents hold other live slots (section 2b): a session that has
 * them, and holds no live segment itself, orchestrates too instead of moving
 * into the slot.
 */
function applyLaunchRule(input: LaunchRuleInput, orchestrates: boolean): LaunchSegmentAction {
  const { agent } = input;
  const current = openSegmentOf(agent, { attemptEndedAt: input.attemptEndedAt, home: input.home, at: input.at });
  if (!current) {
    if (orchestrates && input.orchestrator) return moveToAutomatic(input, undefined);
    const context = openSessionSegment({
      agent,
      attributes: slotSegmentAttributes(input.session, input.harnessRoot),
      at: input.at,
      attemptEndedAt: input.attemptEndedAt,
      home: input.home,
    });
    return { action: 'launch', agent, context };
  }
  if (segmentBelongsTo(current, slotSegmentOccupancy(input.session, input.harnessRoot))) {
    return { action: 'none', agent };
  }
  const previousAttemptId = current.attributes[SEGMENT_ATTR.attemptId];
  if (!input.orchestrator) {
    closeOpenSessionSegment({ agent, at: input.at, attemptEndedAt: input.attemptEndedAt, home: input.home });
    return { action: 'released', agent, ...(previousAttemptId ? { previousAttemptId } : {}) };
  }
  if (isAutomaticSegment(current, agent)) {
    return { action: 'automatic', agent, attemptId: previousAttemptId };
  }
  return moveToAutomatic(input, current);
}

/**
 * A subagent launched a slot (section 2b): its session's own file. Once two or
 * more slots launched in the session, by it or any of its subagents, are live
 * at once, the session's own turns go to its automatic attempt, never to a
 * slot. Before that, it is left alone: a subagent's launch never binds its
 * session.
 */
function applySessionRule(
  input: LaunchRuleInput,
  launches: number,
): Exclude<LaunchSegmentAction, { action: 'none' | 'launch' }> | undefined {
  if (launches < 2) return undefined;
  const session: AgentSessionRef = { agentTool: input.agent.agentTool, sessionId: input.agent.sessionId };
  const current = openSegmentOf(session, { attemptEndedAt: input.attemptEndedAt, home: input.home, at: input.at });
  const previousAttemptId = current?.attributes[SEGMENT_ATTR.attemptId];
  if (!input.orchestrator) {
    // Slotless attempts cannot be sent: a session still in a slot is released from it.
    if (!current) return undefined;
    closeOpenSessionSegment({ agent: session, at: input.at, attemptEndedAt: input.attemptEndedAt, home: input.home });
    return { action: 'released', agent: session, ...(previousAttemptId ? { previousAttemptId } : {}) };
  }
  if (current && isAutomaticSegment(current, session)) {
    return { action: 'automatic', agent: session, attemptId: previousAttemptId };
  }
  return moveToAutomatic({ ...input, agent: session }, current);
}

/**
 * `har env launch` succeeded: apply the launch rule to the agent context that
 * ran it. No agent session (or an ambiguous one) → nothing written.
 *
 * With `subagents` on (section 2b), `agent` may be a subagent of its session:
 * the rule applies to the subagent's own file, and its session's file follows
 * the session rule ({@link applySessionRule}). A session launching after its
 * subagents launched other slots orchestrates. With it off, every launch is
 * the session's, as before.
 */
export function recordLaunchSegment(options: {
  harnessRoot: string;
  session: SlotOccupancySource;
  env?: Env;
  at?: string;
  home?: string;
  resolveInnermost?: InnermostAgentResolver;
  /** Recorded on an automatic attempt this launch creates. */
  telemetry?: AttemptTelemetry;
  /**
   * Whether an orchestrating session may be booked on its automatic attempt:
   * every receiver stores slotless attempts and the installed otel-hook reads
   * worktree work contexts. Off (the default): such a session is released.
   */
  orchestrator?: boolean;
  /**
   * The launching context, when the caller found it (a subagent included);
   * `null` for none. Absent: the session from `env`.
   */
  agent?: AgentSessionRef | null;
  /**
   * Whether subagents are attributed on their own (section 2b): every receiver
   * stores subagent segments and the installed otel-hook reads their files.
   * Off (the default): a subagent's launch is its session's, as before.
   */
  subagents?: boolean;
}): LaunchSegmentResult {
  const found: AgentSessionRef | null =
    options.agent !== undefined ? options.agent : currentAgentSession(options.env ?? process.env, options.resolveInnermost);
  if (!found) return { action: 'none', agent: null };
  const agent: AgentSessionRef =
    options.subagents && found.subagentId
      ? { agentTool: found.agentTool, sessionId: found.sessionId, subagentId: found.subagentId }
      : { agentTool: found.agentTool, sessionId: found.sessionId };
  // A slot without a work unit has no attempt to put the session under.
  if (!options.session.attemptId) return { action: 'none', agent };
  const input: LaunchRuleInput = {
    harnessRoot: options.harnessRoot,
    session: options.session,
    agent,
    at: options.at,
    home: options.home,
    telemetry: options.telemetry,
    orchestrator: options.orchestrator ?? false,
    attemptEndedAt: workAttemptEndLookup(options.harnessRoot),
  };
  const newAttemptId = options.session.attemptId;
  const others = options.subagents
    ? liveLaunchesOfSession(agent, {
        harnessRoot: options.harnessRoot,
        attemptEndedAt: input.attemptEndedAt,
        home: options.home,
      }).filter((launch) => launch.attemptId !== newAttemptId)
    : [];
  // A session whose subagents hold other live slots orchestrates.
  const own = applyLaunchRule(input, !agent.subagentId && others.length > 0);
  const parent = agent.subagentId ? applySessionRule(input, others.length + 1) : undefined;
  const orchestrating =
    own.action === 'orchestrator' ||
    own.action === 'automatic' ||
    parent?.action === 'orchestrator' ||
    parent?.action === 'automatic';
  return {
    ...own,
    ...(parent ? { parent } : {}),
    ...(orchestrating && others.length > 0 ? { sessionLaunches: others } : {}),
  };
}

/**
 * `har env work-bind` with the slot's own work unit, from an agent session that
 * does not work under the slot's attempt yet (a second agent, a resumed
 * session with a new id): open a segment for it, as launch does for the
 * session that launched. A session already working under the attempt keeps its
 * segment. Returns the joined session, or undefined when nothing changed.
 */
export function joinSlotSegment(options: {
  harnessRoot: string;
  session: SlotOccupancySource;
  env?: Env;
  at?: string;
  home?: string;
  resolveInnermost?: InnermostAgentResolver;
}): AgentSessionRef | undefined {
  const agent = currentAgentSession(options.env ?? process.env, options.resolveInnermost);
  if (!agent) return undefined;
  const occupancy = slotSegmentOccupancy(options.session, options.harnessRoot);
  const attemptEndedAt = workAttemptEndLookup(options.harnessRoot);
  const current = openSegmentOf(agent, { attemptEndedAt, home: options.home, at: options.at });
  if (current && segmentBelongsTo(current, occupancy)) return undefined;
  const context = openSessionSegment({
    agent,
    attributes: slotSegmentAttributes(options.session, options.harnessRoot),
    at: options.at,
    attemptEndedAt,
    home: options.home,
    reason: 'join',
  });
  return context ? agent : undefined;
}

/**
 * The slot occupancy ends (`teardown`, `complete`): close every open segment of
 * its attempt in every session file, THEN mark the attempt ended. A crash in
 * between leaves the segments closed and the attempt live, which readers see
 * correctly; the reverse order would leave open segments of an ended attempt
 * (still read as closed, and repaired on the next write).
 */
export function endSlotOccupancySegments(options: {
  harnessRoot: string;
  session: SlotOccupancySource;
  at?: string;
  home?: string;
}): ClosedSegment[] {
  let closed: ClosedSegment[] = [];
  try {
    closed = closeSegmentsForOccupancy({
      occupancy: slotSegmentOccupancy(options.session, options.harnessRoot),
      at: options.at,
      attemptEndedAt: workAttemptEndLookup(options.harnessRoot),
      home: options.home,
    });
  } finally {
    // Even when a session file stayed locked: its open segment then reads as
    // closed because the attempt ended, and the next write repairs it.
    // Without an explicit instant the attempt ends after every close (>= each `to`).
    if (options.session.attemptId) {
      markWorkAttemptEnded(options.harnessRoot, options.session.attemptId, boundary(options.at));
    }
  }
  return closed;
}

/**
 * `har env work-bind` gave the slot a new attempt: move the sessions working in
 * it to the new attempt, then mark the old attempt ended (also when a session
 * file stayed locked; the error is rethrown after).
 */
export function rebindSlotSegments(options: {
  harnessRoot: string;
  before: SlotOccupancySource;
  after: SlotOccupancySource;
  env?: Env;
  at?: string;
  home?: string;
  resolveInnermost?: InnermostAgentResolver;
}): AgentSessionRef[] {
  try {
    return rebindSessionSegments({
      before: slotSegmentOccupancy(options.before, options.harnessRoot),
      attributes: slotSegmentAttributes(options.after, options.harnessRoot),
      caller: currentAgentSession(options.env ?? process.env, options.resolveInnermost),
      at: options.at,
      attemptEndedAt: workAttemptEndLookup(options.harnessRoot),
      home: options.home,
    });
  } finally {
    if (options.before.attemptId && options.before.attemptId !== options.after.attemptId) {
      markWorkAttemptEnded(options.harnessRoot, options.before.attemptId, boundary(options.at));
    }
  }
}

/**
 * Session refs of a verify (ADR 0004 section 4): the sessions whose segments
 * for the slot's attempt overlap `[attempt start, run finish]`, the caller
 * flagged `ranVerify`.
 */
export function verifySessionRefs(options: {
  harnessRoot: string;
  session: SlotOccupancySource & { createdAt?: string };
  runStartedAt?: string;
  runFinishedAt: string;
  env?: Env;
  home?: string;
  resolveInnermost?: InnermostAgentResolver;
}): FactoryRunSessionRef[] {
  const attempt = options.session.attemptId
    ? findWorkAttempt(options.harnessRoot, options.session.attemptId)
    : undefined;
  return computeSessionRefs({
    occupancy: slotSegmentOccupancy(options.session, options.harnessRoot),
    windowStart: attempt?.createdAt ?? options.session.createdAt,
    windowEnd: options.runFinishedAt,
    ranVerify: currentAgentSession(options.env ?? process.env, options.resolveInnermost),
    verifyStartedAt: options.runStartedAt,
    attemptEndedAt: workAttemptEndLookup(options.harnessRoot),
    home: options.home,
  });
}
