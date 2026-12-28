import type { HarDestination } from '../harness/schema';
import { buildOtelHookScopes, destinationAcceptsRepository, otelScopesAllow } from './destination-scopes';
import { purgeIngestQueueEntries, type IngestQueueEntry } from './ingest-queue';
import { hqConnectionFor, readDestinations } from './telemetry-destinations';
import { portalConnectionKey } from './portal-targets';
import { purgeTelemetrySpool } from './telemetry-spool';

/**
 * What HAR holds for Kerno but has not sent yet: entries in the ingest queue
 * of every login-keyed destination (records, proofs, evidence) and Kerno
 * copies in the OTLP spool. Queued data was consented to for one login and one
 * repository; when either goes away it is deleted, not sent later.
 *
 * - {@link purgeHqOutbox}: after `har kerno disconnect` (of one org, or all of them).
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

/**
 * Delete what is queued or spooled for Kerno: for every org, or with `org`
 * (`<portal>#<org id>`) for that org only (its destinations, and anything
 * bound to its login). Never throws.
 */
export function purgeHqOutbox(env: NodeJS.ProcessEnv = process.env, options: { org?: string } = {}): HqOutboxPurge {
  const all = loginKeyedDestinations(env);
  const org = options.org;
  const hq =
    org === undefined
      ? all
      : new Map([...all].filter(([, destination]) => destination.org === org || (!destination.org && hqDestinationOrg(destination) === org)));
  const ours = (name: string, identity: string | undefined): boolean =>
    org === undefined ? identity !== undefined || hq.has(name) : identity === org || hq.has(name);
  const queued = purgeIngestQueueEntries((name, entry) => ours(name, entry.consent?.identity), env);
  const spooled = purgeTelemetrySpool(
    ({ target, consent }) => ours(target.kind === 'destination' ? target.name : '', consent?.identity),
    env,
  );
  return { queued, spooled };
}

/** The org an `hq` destination sends to (see `hqDestinationOrg` in hq-repositories). */
function hqDestinationOrg(destination: HarDestination): string | undefined {
  if (destination.org) return destination.org;
  const connection = hqConnectionFor(destination);
  return connection ? portalConnectionKey(connection) : undefined;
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
