import type { HarDestination } from '../harness/schema';
import { buildOtelHookScopes, destinationAcceptsRepository, otelScopesAllow } from './destination-scopes';
import { purgeIngestQueueEntries, type IngestQueueEntry } from './ingest-queue';
import { readDestinations } from './telemetry-destinations';
import { purgeTelemetrySpool } from './telemetry-spool';

/**
 * What HAR holds for Kerno but has not sent yet: entries in the ingest queue
 * of every login-keyed destination (records, proofs, evidence) and Kerno
 * copies in the OTLP spool. Queued data was consented to for one login and one
 * repository; when either goes away it is deleted, not sent later.
 *
 * - {@link purgeHqOutbox}: after `har kerno disconnect` or an org switch at login.
 * - {@link pruneHqOutbox}: after `har kerno repos remove` (or any scope change):
 *   drops what the Kerno destination no longer accepts.
 *
 * The drain and the spool flush check the same binding before every send, so
 * this is hygiene, not the only guard.
 */

export interface HqOutboxPurge {
  /** Ingest queue entries deleted. */
  queued: number;
  /** OTLP spool copies deleted. */
  spooled: number;
}

function loginKeyedDestinations(env: NodeJS.ProcessEnv): Map<string, HarDestination> {
  try {
    return new Map(
      readDestinations(env)
        .destinations.filter((destination) => destination.auth?.kind === 'hq-token' || destination.preset === 'hq')
        .map((destination) => [destination.name, destination]),
    );
  } catch {
    return new Map();
  }
}

/** Delete everything queued or spooled for Kerno. Never throws. */
export function purgeHqOutbox(env: NodeJS.ProcessEnv = process.env): HqOutboxPurge {
  const hq = loginKeyedDestinations(env);
  const queued = purgeIngestQueueEntries((name, entry) => entry.consent !== undefined || hq.has(name), env);
  const spooled = purgeTelemetrySpool(
    ({ target, consent }) => consent !== undefined || (target.kind === 'destination' && hq.has(target.name)),
    env,
  );
  return { queued, spooled };
}

function queueEntryAccepted(destination: HarDestination | undefined, entry: IngestQueueEntry): boolean {
  const consent = entry.consent;
  if (!destination || !consent || (!consent.repoPath && !consent.repositoryUrl)) return false;
  try {
    return destinationAcceptsRepository(
      destination,
      {
        ...(consent.repoPath ? { repoPath: consent.repoPath } : {}),
        ...(consent.repositoryUrl ? { repositoryUrl: consent.repositoryUrl } : {}),
      },
      entry.kind,
    );
  } catch {
    return false;
  }
}

/**
 * Delete what Kerno no longer accepts: queued entries whose repository is not
 * listed above `off` any more (evidence: not at `outline` or `full` any more,
 * per `destinationAcceptsRepository`), and spooled copies whose repository no longer
 * gets traces. Never throws.
 */
export function pruneHqOutbox(env: NodeJS.ProcessEnv = process.env): HqOutboxPurge {
  const hq = loginKeyedDestinations(env);
  const queued = purgeIngestQueueEntries((name, entry) => {
    if (!hq.has(name) && entry.consent === undefined) return false;
    return !queueEntryAccepted(hq.get(name), entry);
  }, env);
  const spooled = purgeTelemetrySpool(({ target, consent }) => {
    const destination = target.kind === 'destination' ? hq.get(target.name) : undefined;
    if (!destination && consent === undefined) return false;
    if (!destination || !consent) return true;
    return !otelScopesAllow(buildOtelHookScopes(destination), consent.repositoryUrl, 'traces');
  }, env);
  return { queued, spooled };
}
