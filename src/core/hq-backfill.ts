import * as fs from 'fs';
import * as path from 'path';
import type { ValidationRecord } from '../harness/schema';
import {
  buildAttemptRecord,
  buildCommitBindingRecord,
  buildSegmentRecord,
  buildWorkUnitRecord,
  factoryRunBatch,
  queueCommitGateSkips,
  queueIngest,
  type PublishOptions,
} from './ingest-publish';
import { INGEST_QUEUE_MAX_AGE_MS, getIngestQueueRoot } from './ingest-queue';
import { SEGMENT_ATTR, listSessionContexts, repositoryUrlOf } from './session-context';
import { listGateSkips } from './gate-skips';
import { listValidations } from './validations';
import { listValidationBindings, listWorkAttempts } from './work-units';

/**
 * Records are queued when they are made, and only for a receiver that takes
 * the repository then: what a repository did before it was chosen for Kerno
 * was never queued for it. Choosing it queues that history from the local
 * records — factory runs (with their proofs, the evidence still on disk and
 * the commit bindings), attempts, work units, session segments and commits
 * made past the commit gate — so Kerno
 * does not start empty. Receivers upsert by natural key, so what was already
 * sent is a no-op, and each destination still gets only what its scope takes.
 */

/** How far back a backfill reaches: as long as a queued entry is kept. */
export const HQ_BACKFILL_MAX_AGE_MS = INGEST_QUEUE_MAX_AGE_MS;

export const HQ_BACKFILL_DAYS = Math.round(HQ_BACKFILL_MAX_AGE_MS / (24 * 60 * 60_000));

export interface HqBackfillResult {
  /** Factory runs (verifies) queued. */
  factoryRuns: number;
  /** Agent sessions with a segment queued. */
  sessions: number;
  /** Attempts (slot occupancies) queued. */
  attempts: number;
  /** Commits made past the commit gate queued (BE-3893). */
  gateSkips: number;
  /** Destinations something was queued for: empty when nothing could be (not logged in, no queue). */
  queued: string[];
}

export interface HqBackfillOptions extends PublishOptions {
  now?: number;
  maxAgeMs?: number;
}

const EMPTY: HqBackfillResult = { factoryRuns: 0, sessions: 0, attempts: 0, gateSkips: 0, queued: [] };

function within(iso: string | null | undefined, cutoff: number): boolean {
  if (!iso) return false;
  const at = Date.parse(iso);
  return !Number.isNaN(at) && at >= cutoff;
}

function existingDir(dir: string | undefined): string | undefined {
  return dir && fs.existsSync(dir) ? dir : undefined;
}

/** Where a validation's stage artifacts were written: the slot's harness dir, when it is still there. */
function validationWorkDir(validation: ValidationRecord, harnessRoot: string, repoPath: string): string | undefined {
  const checkout = existingDir(validation.workDir);
  if (!checkout) return undefined;
  const nested = path.relative(repoPath, harnessRoot);
  const candidates = nested && !nested.startsWith('..') && !path.isAbsolute(nested) ? [path.join(checkout, nested), checkout] : [checkout];
  return candidates.find((dir) => fs.existsSync(path.join(dir, '.har'))) ?? checkout;
}

/**
 * Queue the recent local history of one repository's harnesses for every
 * receiver that takes the repository now. Never throws.
 */
export function queueHqBackfill(
  repoPath: string,
  harnessRoots: readonly string[],
  options: HqBackfillOptions = {},
): HqBackfillResult {
  try {
    if (!getIngestQueueRoot(options.env)) return { ...EMPTY };
    const cutoff = (options.now ?? Date.now()) - (options.maxAgeMs ?? HQ_BACKFILL_MAX_AGE_MS);
    const now = new Date(options.now ?? Date.now()).toISOString();
    const queued = new Set<string>();
    const sessions = new Set<string>();
    const seenSegments = new Set<string>();
    const contexts = listSessionContexts();
    let factoryRuns = 0;
    let attempts = 0;
    let gateSkips = 0;

    for (const harnessRoot of harnessRoots) {
      const queueOptions: PublishOptions = { ...options, repoPath: harnessRoot };
      const repositoryUrl = repositoryUrlOf(harnessRoot);

      // Slot occupancies first, as they were sent live: before the factory runs that name them.
      const recentAttempts = listWorkAttempts(harnessRoot).filter(
        (attempt) => within(attempt.createdAt, cutoff) || within(attempt.endedAt ?? now, cutoff),
      );
      const attemptIds = new Set(recentAttempts.map((attempt) => attempt.attemptId));
      const records: unknown[] = [];
      const rootSessions = new Set<string>();
      const workUnits = new Set<string>();
      for (const attempt of recentAttempts) {
        if (attempt.workUnitId && !workUnits.has(attempt.workUnitId)) {
          workUnits.add(attempt.workUnitId);
          records.push(buildWorkUnitRecord(harnessRoot, attempt.workUnitId, repositoryUrl ?? null));
        }
        records.push(buildAttemptRecord(harnessRoot, attempt.attemptId, repositoryUrl ?? null));
      }
      for (const { context } of contexts) {
        for (const segment of context.segments) {
          const attemptId = segment.attributes[SEGMENT_ATTR.attemptId];
          const belongs = attemptId
            ? attemptIds.has(attemptId)
            : repositoryUrl !== undefined &&
              segment.attributes[SEGMENT_ATTR.repositoryUrl] === repositoryUrl &&
              within(segment.to ?? now, cutoff);
          if (!belongs) continue;
          const key = `${context.agentTool}\u0000${context.sessionId}\u0000${segment.from}`;
          if (seenSegments.has(key)) continue;
          seenSegments.add(key);
          rootSessions.add(`${context.agentTool}\u0000${context.sessionId}`);
          records.push(buildSegmentRecord(context, segment));
        }
      }
      const sessionRecords = records.filter((record) => record !== undefined);
      if (sessionRecords.length > 0) {
        const names = queueIngest({ records: sessionRecords }, queueOptions);
        names.forEach((name) => queued.add(name));
        if (names.length > 0) {
          attempts += recentAttempts.length;
          rootSessions.forEach((session) => sessions.add(session));
        }
      }

      const attemptOf = new Map(listValidationBindings(harnessRoot).map((binding) => [binding.validationId, binding.attemptId]));
      const validations = listValidations(harnessRoot)
        .filter((validation) => within(validation.finishedAt ?? validation.updatedAt, cutoff))
        .reverse();
      for (const validation of validations) {
        const batch = factoryRunBatch({
          harnessRoot,
          checkoutDir: existingDir(validation.workDir) ?? harnessRoot,
          validation,
          workDir: validationWorkDir(validation, harnessRoot, repoPath),
          // Recorded on the validation since it carries one; older records only through a binding.
          attemptId: validation.attemptId ?? attemptOf.get(validation.validationId),
          evidence: validation.full,
          attestationDirs: [harnessRoot],
        });
        const names = queueIngest(batch, queueOptions);
        // A later failing verify of the tree keeps the commit; never bind it to that run (#605).
        if (validation.commitSha && validation.status === 'pass') {
          queueIngest(
            {
              records: [
                buildCommitBindingRecord({
                  commitSha: validation.commitSha,
                  treeHash: validation.treeHash,
                  validation,
                  branch: validation.branch,
                }),
              ],
            },
            queueOptions,
          ).forEach((name) => queued.add(name));
        }
        names.forEach((name) => queued.add(name));
        if (names.length > 0) factoryRuns += 1;
      }

      const skips = listGateSkips(harnessRoot).filter((skip) => within(skip.committedAt, cutoff)).reverse();
      const skipNames = queueCommitGateSkips(harnessRoot, skips, queueOptions);
      skipNames.forEach((name) => queued.add(name));
      if (skipNames.length > 0) gateSkips += skips.length;
    }
    return { factoryRuns, sessions: sessions.size, attempts, gateSkips, queued: [...queued] };
  } catch {
    return { ...EMPTY };
  }
}
