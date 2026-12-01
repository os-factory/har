import { occupancyKeyForAttempt } from '@har/schemas';

/**
 * Which attempts a live slot backs right now (#557).
 *
 * History is the record; slots are live only (#348). A work unit is active only
 * while a live slot backs one of its attempts, and that is judged from 2.0 data:
 * attempts the 2.0 CLI sends (ingest v2) and the current slot occupancy. Records
 * carried over from HAR 1.x are history and never make a unit active — 1.x never
 * sent an end, so an old "active" slot row or an open 1.x attempt says nothing
 * about the slot today.
 */
export interface LiveAttemptFacts {
  attemptId: string;
  repositoryKey: string;
  repositoryId: string | null;
  slotId: string;
  agentId: number | null;
  startedAt: Date;
  endedAt: Date | null;
  /** Local facts only a 1.x sync carried; a v2 record never sets them. */
  sessionKey: string | null;
  workDir: string | null;
  worktreePath: string | null;
}

/** The current occupancy of one slot, as the CLI last synced it. */
export interface SlotOccupancyFacts {
  repositoryId: string;
  slotId: number;
  active: boolean;
  attemptId: string | null;
  occupancyKey: string | null;
  updatedAt: Date;
}

/**
 * An attempt recorded by HAR 1.x (migrated from `WorkAttempt`). Ingest v2 never
 * writes the local facts (`sessionKey`, `workDir`, `worktreePath`) and never keys
 * a record by a registered repository id (`repo:<id>`); a 1.x record always has one
 * of the two.
 */
export function isLegacyAttempt(
  attempt: Pick<LiveAttemptFacts, 'sessionKey' | 'workDir' | 'worktreePath' | 'repositoryKey'>,
): boolean {
  return (
    attempt.sessionKey != null ||
    attempt.workDir != null ||
    attempt.worktreePath != null ||
    attempt.repositoryKey.startsWith('repo:')
  );
}

/** The workstation an attempt ran on: one slot number of one repository. */
function slotKeyOf(attempt: LiveAttemptFacts): string | null {
  const repository = attempt.repositoryKey || (attempt.repositoryId ? `id:${attempt.repositoryId}` : null);
  return repository ? `${repository}\u0000${attempt.slotId}` : null;
}

/** The slot row says, after the attempt started, that the slot holds something else. */
function slotMovedOn(attempt: LiveAttemptFacts, slot: SlotOccupancyFacts | undefined): boolean {
  if (!slot || slot.updatedAt.getTime() < attempt.startedAt.getTime()) return false;
  if (!slot.active) return true;
  if (slot.attemptId) return slot.attemptId !== attempt.attemptId;
  if (slot.occupancyKey?.startsWith('attempt::')) return slot.occupancyKey !== occupancyKeyForAttempt(attempt.attemptId);
  return false;
}

/**
 * The ids of the attempts a live slot backs. An attempt is live when it is a 2.0
 * record, has not ended, is the newest 2.0 attempt on its slot (a later launch on
 * the same slot means this occupancy is over), and the slot's own sync, when newer
 * than the attempt, still names it.
 */
export function liveAttemptIds(attempts: LiveAttemptFacts[], slots: SlotOccupancyFacts[] = []): Set<string> {
  const current = attempts.filter((attempt) => !isLegacyAttempt(attempt));
  const newestOnSlot = new Map<string, LiveAttemptFacts>();
  for (const attempt of current) {
    const key = slotKeyOf(attempt);
    if (!key) continue;
    const seen = newestOnSlot.get(key);
    if (!seen || attempt.startedAt.getTime() > seen.startedAt.getTime()) newestOnSlot.set(key, attempt);
  }
  const slotRows = new Map(slots.map((slot) => [`${slot.repositoryId}\u0000${slot.slotId}`, slot]));
  const live = new Set<string>();
  for (const attempt of current) {
    if (attempt.endedAt) continue;
    const key = slotKeyOf(attempt);
    if (key && newestOnSlot.get(key) !== attempt) continue;
    const slot =
      attempt.repositoryId && attempt.agentId != null
        ? slotRows.get(`${attempt.repositoryId}\u0000${attempt.agentId}`)
        : undefined;
    if (slotMovedOn(attempt, slot)) continue;
    live.add(attempt.attemptId);
  }
  return live;
}

/** The live slot behind a work unit: its newest live attempt, if any. */
export interface LiveSlot {
  attemptId: string;
  /** The slot number, when the slot id is one. */
  slotId: number | null;
  /** The slot id as recorded (`factory.slot.id`). */
  slotLabel: string;
  repositoryId: string | null;
  startedAt: Date;
}

export function liveSlotOf(
  attempts: LiveAttemptFacts[],
  live: Set<string>,
): LiveSlot | null {
  const newest = attempts
    .filter((attempt) => live.has(attempt.attemptId))
    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];
  if (!newest) return null;
  return {
    attemptId: newest.attemptId,
    slotId: newest.agentId,
    slotLabel: newest.slotId,
    repositoryId: newest.repositoryId,
    startedAt: newest.startedAt,
  };
}

/** The Now page counters: live slots, and the repositories they are in (#557). */
export function liveSlotTotals(
  attempts: LiveAttemptFacts[],
  live: Set<string>,
): { slots: number; repositories: number } {
  const backed = attempts.filter((attempt) => live.has(attempt.attemptId));
  const repositories = new Set(backed.map((attempt) => attempt.repositoryKey || attempt.repositoryId || attempt.attemptId));
  return { slots: backed.length, repositories: repositories.size };
}
