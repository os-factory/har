import type { HarDestination } from '../harness/schema';
import {
  checkReceiverCapabilities,
  drainIngestQueues,
  getIngestQueueRoot,
  isIngestKeyError,
  newerQueueError,
  recordIngestFailure,
  resolveQueueReceiver,
  summarizeIngestQueue,
  type CapabilitiesCheck,
} from './ingest-queue';
import { destinationIngestBaseUrl } from './telemetry-destinations';

/**
 * Whether uploads to a Kerno destination go through, asked right after
 * repositories were chosen for it: the moment to find a wrong address.
 */

export interface UploadCheck {
  /** `sending`: accepted, and some uploads did not finish in time. That is no failure. */
  status: 'sent' | 'sending' | 'failing';
  /** Where uploads go. */
  ingestBaseUrl: string;
  /** Uploads sent by this check. */
  sent: number;
  /** Uploads left in the queue. */
  waiting: number;
  /** Why uploads fail; never a key or header value. */
  error?: string;
  /** The key is what is refused: logging in again helps, another address does not. */
  keyRefused?: boolean;
}

const CHECK_TIMEOUT_MS = 3_000;
const SEND_BUDGET_MS = 3_000;

function failureOf(check: CapabilitiesCheck): string {
  if (check.status === null) return check.detail;
  if (check.status >= 200 && check.status < 300) return `HTTP ${check.status} without an ingest v2 reply`;
  return isKeyStatus(check) ? check.detail : `HTTP ${check.status}`;
}

function isKeyStatus(check: CapabilitiesCheck): boolean {
  return check.status === 401 || check.status === 403;
}

/**
 * Ask the receiver of `destination` for its capabilities, then send it what is
 * queued, for a few seconds at most. Undefined when it takes no uploads
 * (disabled). Never throws.
 */
export async function checkUploads(
  destination: HarDestination,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<UploadCheck | undefined> {
  const env = options.env ?? process.env;
  const { name } = destination;
  const root = getIngestQueueRoot(env);
  const ingestBaseUrl = destinationIngestBaseUrl(destination);
  if (!root || !ingestBaseUrl) return undefined;
  const failing = (error: string, sent = 0): UploadCheck => ({
    status: 'failing',
    ingestBaseUrl,
    sent,
    waiting: summarizeIngestQueue(root, name).depth,
    error,
    ...(isIngestKeyError(error) ? { keyRefused: true } : {}),
  });

  const receiver = resolveQueueReceiver(name, env, undefined, options.fetchImpl);
  if (receiver === 'withdrawn') return undefined;
  if ('error' in receiver) return failing(receiver.error);

  const startedAt = Date.now();
  const ask = (headers: Record<string, string>): Promise<CapabilitiesCheck> =>
    checkReceiverCapabilities({ ...receiver, headers }, { env, timeoutMs: CHECK_TIMEOUT_MS, fetchImpl: options.fetchImpl });
  let check = await ask(receiver.headers);
  let failure = check.ok ? undefined : failureOf(check);
  if (isKeyStatus(check) && receiver.renewal) {
    const renewed = await receiver.renewal.renew(CHECK_TIMEOUT_MS);
    if ('error' in renewed) failure = renewed.error;
    else {
      check = await ask(renewed.headers);
      failure = check.ok ? undefined : failureOf(check);
    }
  }
  if (failure) {
    recordIngestFailure(name, failure, env);
    return failing(failure);
  }

  const drained = await drainIngestQueues({
    env,
    destinations: [name],
    budgetMs: SEND_BUDGET_MS,
    ignoreBackoff: true,
    fetchImpl: options.fetchImpl,
  });
  const queue = summarizeIngestQueue(root, name);
  const error = newerQueueError(queue);
  if (error && error.at >= startedAt) return failing(error.error, drained.sent);
  // Records Kerno does not take yet wait for it, by design: not an upload that is late.
  const waiting = Math.max(0, queue.depth - (drained.held[name] ?? 0));
  return { status: waiting > 0 ? 'sending' : 'sent', ingestBaseUrl, sent: drained.sent, waiting };
}
