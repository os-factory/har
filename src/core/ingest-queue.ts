import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  INGEST_V2_EVIDENCE_DIGEST_MISMATCH_STATUSES,
  INGEST_V2_PATHS,
  IngestV2CapabilitiesSchema,
  IngestV2EvidenceMissingResponseSchema,
  ingestUrl,
  ingestV2EvidencePath,
  isIngestV2ExtensionRecordType,
  isIngestV2WriteReply,
  type HarDestination,
  type IngestV2Capabilities,
  type IngestV2ExtensionRecordsBody,
  type IngestV2ProofsBody,
  type IngestV2RecordsBody,
} from '../harness/schema';
import { destinationAcceptsRepository, type RepositoryTarget } from './destination-scopes';
import { loginCommand, loginTargetOfKey } from './portal-login-command';
import { portalLoginNeedsRenewal } from './portal-targets';
import {
  destinationIngestBaseUrl,
  envTokenAppliesTo,
  envTokenElsewhere,
  heldForSavedLogin,
  hqConnectionFor,
  hqConnectionIdentity,
  readDestinations,
  resolveDestinationHeaders,
} from './telemetry-destinations';

/**
 * One durable retry queue per destination for what the CLI sends to ingest v2
 * receivers (ADR 0005 sections 2, 4 and 6): record batches (`POST v2/records`),
 * proofs (`POST v2/proofs`) and evidence (`POST v2/evidence/missing`, then
 * `PUT v2/evidence/<sha256>` for each file the receiver lacks).
 *
 * Layout: `~/.har/queue/<destination>/` (mode 0700), override `HAR_INGEST_QUEUE_DIR`:
 *
 * - `<ms>-<seq>-<key>.json` — one entry per send, in send order (FIFO per
 *   destination: a FactoryRun goes before its StageResults);
 * - `blobs/<sha256>` — the evidence bytes, copied in when the entry is queued,
 *   so a slot work dir deleted by teardown loses nothing;
 * - `dead/` — entries a receiver rejected (HTTP 400/413/422), that expired,
 *   or evidence a receiver without evidence storage refused, kept for inspection;
 * - `state.json` — last success, last error, last capability check.
 *
 * Evidence a receiver cannot store (`501` on the evidence endpoints, or
 * `capabilities.evidence: false`) never holds up the records and proofs queued
 * after it: the entry goes to `dead/` and, for an hour, later evidence for that
 * receiver is not queued or sent. `404`/`405` still mean "no ingest v2 yet" and
 * are retried.
 *
 * Extension records (`FactoryLines`, `LineGateRun`, `CommitGateSkip`) are queued in their own
 * `records` entries, for Kerno only, and sent only once its capabilities list
 * them (`extensionRecordTypes`, checked at most hourly and remembered in
 * `state.json`). Until then they stay queued, up to the maximum age, so what
 * was recorded before Kerno took them reaches it once it does; they never hold
 * up what is queued after them. Any other receiver that does not list them has
 * them dropped unsent.
 *
 * Entries for a receiver keyed by the Kerno login carry a `consent` binding:
 * the connection identity and repository at enqueue time. They are sent only
 * while that login is still the current one and the repository is still
 * listed (a run where `HAR_PORTAL_TOKEN` replaces that login leaves them
 * queued); otherwise they are deleted unsent (see `hq-outbox.ts` for the purge
 * on disconnect, org switch and `har kerno repos remove`).
 *
 * An entry is deleted once the receiver answered 2xx with an ingest reply (or
 * nothing): a web page answered with 200 is not a receipt. A receiver that never
 * took anything must first show an ingest v2 capabilities document. A drain sends
 * an entry exactly once more at most; receivers upsert by natural key, so a resend
 * after a lost reply is a no-op. A failure never throws: queueing and draining
 * are fail-open and bounded by a time budget, so verify, commit and teardown
 * never wait on a receiver.
 */

export const INGEST_QUEUE_DIR_ENV = 'HAR_INGEST_QUEUE_DIR';
/** How long a receiver that refused evidence (501, `capabilities.evidence: false`) is not sent evidence. */
export const EVIDENCE_REFUSED_TTL_MS = 60 * 60_000;
/** How long a receiver's `extensionRecordTypes` answer is trusted before it is asked again. */
export const CAPABILITIES_TTL_MS = 60 * 60_000;
/** Entries older than this are moved to `dead/` without another attempt. */
export const INGEST_QUEUE_MAX_AGE_MS = 14 * 24 * 60 * 60_000;
/** Evidence bytes kept per destination; new evidence is refused beyond it. */
export const INGEST_QUEUE_MAX_BLOB_BYTES = 512 * 1024 * 1024;
const MAX_BACKOFF_MS = 15 * 60_000;
const LOCK_STALE_MS = 2 * 60_000;
const DEFAULT_SEND_TIMEOUT_MS = 5_000;
const ENTRY_SUFFIX = '.json';
const STATE_FILE = 'state.json';
const BLOBS_DIR = 'blobs';
const DEAD_DIR = 'dead';
const LOCK_DIR = '.lock';

export const INGEST_QUEUE_KINDS = ['records', 'proofs', 'evidence'] as const;
export type IngestQueueKind = (typeof INGEST_QUEUE_KINDS)[number];

export interface EvidenceFileRef {
  sha256: string;
  size: number;
  mediaType: string;
}

export interface EvidenceQueueBody {
  files: EvidenceFileRef[];
}

export type IngestQueueBody = IngestV2RecordsBody | IngestV2ExtensionRecordsBody | IngestV2ProofsBody | EvidenceQueueBody;

/**
 * Who an entry for a login-keyed receiver (Kerno) was queued for: the
 * connection identity (`hqConnectionIdentity`, never a token) and the
 * repository it is about. Checked again before every send.
 */
export interface IngestQueueConsent {
  identity: string;
  repoPath?: string;
  repositoryUrl?: string;
}

export interface IngestQueueEntry {
  version: 1;
  kind: IngestQueueKind;
  /** sha256 of the kind and body: the same send queued twice is one entry. */
  key: string;
  createdAt: number;
  attempts: number;
  nextAttemptAt: number;
  lastFailureAt?: number;
  /** `HTTP 503`, `ECONNREFUSED`, … — never a URL, header or response body. */
  lastError?: string;
  consent?: IngestQueueConsent;
  body: IngestQueueBody;
}

export interface IngestQueueState {
  lastSuccessAt?: number;
  lastAttemptAt?: number;
  lastErrorAt?: number;
  lastError?: string;
  /** Last `GET v2/capabilities` (doctor). */
  capabilities?: {
    checkedAt: number;
    ok: boolean;
    detail: string;
    evidence?: boolean;
    /** The receiver's `extensionRecordTypes` (empty: it listed none). Absent: not known. */
    extensionRecordTypes?: string[];
    /** The receiver's `slotlessAttempts` (false when it did not say). Absent: not known. */
    slotlessAttempts?: boolean;
    /** The receiver's `subagentSegments` (false when it did not say). Absent: not known. */
    subagentSegments?: boolean;
  };
  /** The receiver answered 501 on an evidence endpoint: it stores no evidence. */
  evidenceRefused?: { at: number; detail: string };
}

/** Whether the receiver said, within the last hour, that it stores no evidence. */
export function receiverRefusesEvidence(state: IngestQueueState, now: number): boolean {
  if (state.evidenceRefused && now - state.evidenceRefused.at < EVIDENCE_REFUSED_TTL_MS) return true;
  return state.capabilities?.evidence === false && now - state.capabilities.checkedAt < EVIDENCE_REFUSED_TTL_MS;
}

/** The extension record types a queued `records` entry holds (none for contract records). */
export function extensionRecordTypesOf(kind: IngestQueueKind, body: IngestQueueBody): string[] {
  if (kind !== 'records') return [];
  const records = (body as { records?: unknown }).records;
  if (!Array.isArray(records)) return [];
  const types = new Set<string>();
  for (const record of records) {
    const type = (record as { type?: unknown } | null)?.type;
    if (isIngestV2ExtensionRecordType(type)) types.add(type);
  }
  return [...types];
}

/**
 * Whether the receiver takes every one of these extension record types, from
 * its last capability check: undefined when that check is missing, failed, or
 * older than {@link CAPABILITIES_TTL_MS}.
 */
export function receiverTakesExtensionTypes(
  state: IngestQueueState,
  types: readonly string[],
  now: number,
): boolean | undefined {
  const capabilities = state.capabilities;
  if (!capabilities?.ok || !capabilities.extensionRecordTypes) return undefined;
  if (now - capabilities.checkedAt >= CAPABILITIES_TTL_MS) return undefined;
  return types.every((type) => capabilities.extensionRecordTypes!.includes(type));
}

/**
 * Whether the receiver stores slotless (automatic) attempts, from its last
 * capability check: undefined when that check is missing, failed, or older
 * than {@link CAPABILITIES_TTL_MS}.
 */
export function receiverTakesSlotlessAttempts(state: IngestQueueState, now: number): boolean | undefined {
  return receiverAdvertises(state, 'slotlessAttempts', now);
}

/**
 * Whether the receiver stores a subagent's own session segments (ADR 0004
 * section 2b), from its last capability check: undefined when that check is
 * missing, failed, or older than {@link CAPABILITIES_TTL_MS}.
 */
export function receiverTakesSubagentSegments(state: IngestQueueState, now: number): boolean | undefined {
  return receiverAdvertises(state, 'subagentSegments', now);
}

/** A boolean capability from the receiver's last check, while it is fresh. */
export function receiverAdvertises(
  state: IngestQueueState,
  capability: 'slotlessAttempts' | 'subagentSegments',
  now: number,
): boolean | undefined {
  const capabilities = state.capabilities;
  if (!capabilities?.ok || capabilities[capability] === undefined) return undefined;
  if (now - capabilities.checkedAt >= CAPABILITIES_TTL_MS) return undefined;
  return capabilities[capability];
}

/**
 * The queue root, or undefined when there is none: under a test runner only an
 * explicit `HAR_INGEST_QUEUE_DIR` counts, so unit tests never queue into (or
 * drain) a developer's real queue.
 */
export function getIngestQueueRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env[INGEST_QUEUE_DIR_ENV];
  if (override && override.trim()) return path.resolve(override);
  if ((env.NODE_ENV ?? process.env.NODE_ENV) === 'test') return undefined;
  return path.join(os.homedir(), '.har', 'queue');
}

function destinationDir(root: string, name: string): string {
  return path.join(root, name);
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function entryKey(kind: IngestQueueKind, body: IngestQueueBody): string {
  return sha256Hex(`${kind}\n${JSON.stringify(body)}`);
}

function listEntryNames(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(ENTRY_SUFFIX) && name !== STATE_FILE)
      .sort();
  } catch {
    return [];
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export function readIngestQueueState(root: string, name: string): IngestQueueState {
  return readJson<IngestQueueState>(path.join(destinationDir(root, name), STATE_FILE)) ?? {};
}

function updateState(root: string, name: string, patch: Partial<IngestQueueState>): void {
  try {
    const dir = destinationDir(root, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeJsonAtomic(path.join(dir, STATE_FILE), { ...readIngestQueueState(root, name), ...patch });
  } catch {
    // status only
  }
}

function blobBytes(dir: string): number {
  try {
    return fs
      .readdirSync(path.join(dir, BLOBS_DIR))
      .reduce((sum, name) => sum + fs.statSync(path.join(dir, BLOBS_DIR, name)).size, 0);
  } catch {
    return 0;
  }
}

let sequence = 0;

export interface EnqueueOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** For `evidence`: where each file's bytes are now. Copied into the queue. */
  sources?: ReadonlyMap<string, string>;
  maxBlobBytes?: number;
  /** For a login-keyed receiver (Kerno): who and what the entry is for. */
  consent?: IngestQueueConsent;
}

/**
 * Queue one send for a destination. Evidence bytes are copied into the queue
 * (and checked against their digest) before the entry is written; a file that
 * is gone or changed is left out. Evidence for a receiver that recently said it
 * stores none is not queued. Returns false when nothing was queued.
 */
export function enqueueIngest(
  destination: string,
  kind: IngestQueueKind,
  body: IngestQueueBody,
  options: EnqueueOptions = {},
): boolean {
  try {
    const root = getIngestQueueRoot(options.env);
    if (!root) return false;
    const dir = destinationDir(root, destination);
    const now = (options.now ?? Date.now)();
    if (kind === 'evidence' && receiverRefusesEvidence(readIngestQueueState(root, destination), now)) return false;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let queuedBody = body;
    if (kind === 'evidence') {
      const files = copyEvidenceIntoQueue(dir, (body as EvidenceQueueBody).files, options);
      if (files.length === 0) return false;
      queuedBody = { files };
    }
    const key = entryKey(kind, queuedBody);
    // The same send already waiting for the same login: one entry is enough.
    const identity = options.consent?.identity;
    const waiting = listEntryNames(dir)
      .filter((name) => name.endsWith(`-${key.slice(0, 16)}${ENTRY_SUFFIX}`))
      .some((name) => readJson<IngestQueueEntry>(path.join(dir, name))?.consent?.identity === identity);
    if (waiting) return true;
    const entry: IngestQueueEntry = {
      version: 1,
      kind,
      key,
      createdAt: now,
      attempts: 0,
      nextAttemptAt: now,
      ...(options.consent ? { consent: options.consent } : {}),
      body: queuedBody,
    };
    sequence = (sequence + 1) % 10_000;
    const name = `${String(now).padStart(15, '0')}-${String(process.pid % 100_000).padStart(5, '0')}${String(sequence).padStart(4, '0')}-${key.slice(0, 16)}${ENTRY_SUFFIX}`;
    writeJsonAtomic(path.join(dir, name), entry);
    return true;
  } catch {
    return false;
  }
}

function copyEvidenceIntoQueue(
  dir: string,
  files: readonly EvidenceFileRef[],
  options: EnqueueOptions,
): EvidenceFileRef[] {
  const blobs = path.join(dir, BLOBS_DIR);
  fs.mkdirSync(blobs, { recursive: true, mode: 0o700 });
  const cap = options.maxBlobBytes ?? INGEST_QUEUE_MAX_BLOB_BYTES;
  let used = blobBytes(dir);
  const kept: EvidenceFileRef[] = [];
  for (const file of files) {
    const target = path.join(blobs, file.sha256);
    if (fs.existsSync(target)) {
      kept.push(file);
      continue;
    }
    const source = options.sources?.get(file.sha256);
    if (!source) continue;
    if (used + file.size > cap) continue;
    try {
      const bytes = fs.readFileSync(source);
      // The file changed since it was hashed: its digest is in the proof, these bytes are not.
      if (sha256Hex(bytes) !== file.sha256) continue;
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, bytes, { mode: 0o600 });
      fs.renameSync(tmp, target);
      used += bytes.length;
      kept.push(file);
    } catch {
      // unreadable: left out
    }
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/** A receiver resolved for one send: where, and with which headers (secrets included). */
export interface IngestReceiver {
  name: string;
  baseUrl: string;
  headers: Record<string, string>;
  /**
   * Set for a login-keyed receiver (Kerno): only entries bound to the current
   * identity, about a repository it still accepts, are sent; others are deleted.
   */
  consent?: {
    currentIdentity: () => string | undefined;
    /** Whether an entry queued for this identity waits for a later run (the saved login, while `HAR_PORTAL_TOKEN` replaces it). */
    holds?: (identity: string) => boolean;
    /** Whether it still takes this kind of data for the repository (evidence only at `outline` / `full`). */
    accepts: (target: RepositoryTarget, kind: IngestQueueKind) => boolean;
  };
  /**
   * Kerno: extension records it does not list yet are kept queued (up to the
   * maximum age) until it does. Any other receiver has them dropped unsent.
   */
  holdsExtensionRecords?: boolean;
  /**
   * Set for a Kerno browser login that holds a refresh token: `due` when its
   * saved key has expired; `renew` gets a new key and resolves to the headers
   * that carry it, or to why it could not.
   */
  renewal?: {
    due: () => boolean;
    renew: (timeoutMs: number) => Promise<{ headers: Record<string, string> } | { error: string }>;
  };
}

/** Start of the error a queue records while its receiver refuses the key (HTTP 401 or 403). */
export const INGEST_KEY_REJECTED = 'ingest key rejected';
/** Start of the error a Kerno queue records when its login can no longer be renewed; the login command follows. */
export const INGEST_LOGIN_REFUSED = 'Kerno refused the saved login and its renewal (expired or revoked)';

/** Whether a queue's last error means its receiver refuses the key, so nothing is sent until the login is fixed. */
export function isIngestKeyError(error: string | undefined): boolean {
  return !!error && (error.startsWith(INGEST_KEY_REJECTED) || error.startsWith(INGEST_LOGIN_REFUSED));
}

type SendOutcome =
  | { result: 'ok' }
  | { result: 'retry'; error: string; keyRejected?: boolean }
  | { result: 'reject'; error: string }
  /** Evidence a receiver without evidence storage refused (501): dead-lettered, never blocks the queue. */
  | { result: 'unsupported'; error: string };

const EVIDENCE_UNSUPPORTED = { result: 'unsupported', error: 'receiver stores no evidence (HTTP 501)' } as const satisfies SendOutcome;

/** End of the error recorded when only evidence was refused: records and proofs still go. */
const EVIDENCE_NOT_SENT = ': evidence not sent';

function fetchErrorCode(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'timeout';
    const cause = (err as Error & { cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } }).cause;
    if (cause && typeof cause.code === 'string') return cause.code;
    const nested = cause?.errors?.find((inner) => typeof inner?.code === 'string')?.code;
    if (typeof nested === 'string') return nested;
    const named = /\bE[A-Z]{3,}\b/.exec(err.message);
    return named ? named[0] : err.name;
  }
  return 'error';
}

function isKeyRejection(status: number | null | undefined): boolean {
  return status === 401 || status === 403;
}

/** What a failed capabilities check means for the entry waiting on it: tried again later. */
function capabilitiesFailure(check: CapabilitiesCheck): SendOutcome {
  const refused = check.status === null ? undefined : classifyIngestStatus(check.status);
  return refused?.result === 'retry' ? refused : { result: 'retry', error: `capabilities: ${check.detail}` };
}

/** What an HTTP status means for a queued send. */
export function classifyIngestStatus(status: number): SendOutcome {
  if (status >= 200 && status < 300) return { result: 'ok' };
  if (status === 404 || status === 405 || status === 501) {
    return { result: 'retry', error: `receiver has no ingest v2 (HTTP ${status})` };
  }
  if (isKeyRejection(status)) {
    return { result: 'retry', error: `${INGEST_KEY_REJECTED} (HTTP ${status})`, keyRejected: true };
  }
  if (status === 408 || status === 429 || status >= 500) return { result: 'retry', error: `HTTP ${status}` };
  return { result: 'reject', error: `rejected (HTTP ${status})` };
}

const MAX_REDIRECTS = 3;

/**
 * Where a redirect may be followed to: the same origin only, and for a request
 * with a body only one that keeps it (307, 308). Any other one, such as to a
 * login page, is an answer from something that is not the receiver.
 */
function redirectTarget(response: Response, url: string, method: string): string | undefined {
  const location = response.headers.get('location');
  if (!location || (method !== 'GET' && response.status !== 307 && response.status !== 308)) return undefined;
  try {
    const next = new URL(location, url);
    return next.origin === new URL(url).origin ? next.href : undefined;
  } catch {
    return undefined;
  }
}

async function request(
  fetchImpl: typeof fetch,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string | Buffer },
  timeoutMs: number,
): Promise<{ status?: number; text?: string; error?: string }> {
  try {
    const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
    let target = url;
    for (let hop = 0; ; hop += 1) {
      const response = await fetchImpl(target, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body as unknown as string } : {}),
        redirect: 'manual',
        signal,
      });
      if (response.status >= 300 && response.status < 400) {
        const next = hop < MAX_REDIRECTS ? redirectTarget(response, target, init.method) : undefined;
        if (!next) return { error: `redirected (HTTP ${response.status}), not followed` };
        target = next;
        continue;
      }
      // A body cut short is no answer: it must not read as an empty reply.
      return { status: response.status, text: await response.text() };
    }
  } catch (err) {
    return { error: fetchErrorCode(err) };
  }
}

async function postJson(
  fetchImpl: typeof fetch,
  receiver: IngestReceiver,
  relativePath: string,
  body: unknown,
  timeoutMs: number,
): Promise<SendOutcome & { text?: string; status?: number }> {
  const reply = await request(
    fetchImpl,
    ingestUrl(receiver.baseUrl, relativePath),
    { method: 'POST', headers: { ...receiver.headers, 'content-type': 'application/json' }, body: JSON.stringify(body) },
    timeoutMs,
  );
  if (reply.status === undefined) return { result: 'retry', error: reply.error ?? 'error' };
  return { ...classifyIngestStatus(reply.status), text: reply.text, status: reply.status };
}

/** {@link postJson} for records and proofs: a 2xx counts only with an ingest v2 reply. */
async function postWrite(
  fetchImpl: typeof fetch,
  receiver: IngestReceiver,
  relativePath: string,
  body: unknown,
  timeoutMs: number,
): Promise<SendOutcome> {
  const reply = await postJson(fetchImpl, receiver, relativePath, body, timeoutMs);
  if (reply.result === 'ok' && !isIngestV2WriteReply(reply.text ?? '')) {
    return { result: 'retry', error: `answered HTTP ${reply.status} without an ingest v2 reply` };
  }
  return reply;
}

function resolveUploadUrl(baseUrl: string, uploadUrl: string): string {
  return /^https?:\/\//i.test(uploadUrl) ? uploadUrl : ingestUrl(baseUrl, uploadUrl);
}

async function sendEvidence(
  fetchImpl: typeof fetch,
  receiver: IngestReceiver,
  dir: string,
  body: EvidenceQueueBody,
  deadline: number,
): Promise<SendOutcome> {
  const timeout = () => Math.min(DEFAULT_SEND_TIMEOUT_MS, Math.max(1, deadline - Date.now()));
  const asked = await postJson(
    fetchImpl,
    receiver,
    INGEST_V2_PATHS.evidenceMissing,
    { digests: body.files.map((file) => file.sha256) },
    timeout(),
  );
  // ADR 0005: a receiver without evidence storage answers 501 on the evidence endpoints.
  if (asked.status === 501) return EVIDENCE_UNSUPPORTED;
  if (asked.result !== 'ok') return asked;
  let parsed;
  try {
    parsed = IngestV2EvidenceMissingResponseSchema.parse(JSON.parse(asked.text ?? ''));
  } catch {
    return { result: 'retry', error: 'invalid evidence/missing reply' };
  }
  const byDigest = new Map(body.files.map((file) => [file.sha256, file]));
  for (const missing of parsed.missing) {
    const file = byDigest.get(missing.sha256);
    if (!file) continue;
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(path.join(dir, BLOBS_DIR, file.sha256));
    } catch {
      continue; // nothing left to send for this digest
    }
    const reply = await request(
      fetchImpl,
      resolveUploadUrl(receiver.baseUrl, missing.uploadUrl || ingestV2EvidencePath(file.sha256)),
      { method: 'PUT', headers: { ...receiver.headers, 'content-type': file.mediaType }, body: bytes },
      timeout(),
    );
    if (reply.status === undefined) return { result: 'retry', error: reply.error ?? 'error' };
    if (reply.status === 501) return EVIDENCE_UNSUPPORTED;
    if ((INGEST_V2_EVIDENCE_DIGEST_MISMATCH_STATUSES as readonly number[]).includes(reply.status)) {
      return { result: 'reject', error: `evidence rejected (HTTP ${reply.status})` };
    }
    const outcome = classifyIngestStatus(reply.status);
    if (outcome.result !== 'ok') return outcome;
  }
  return { result: 'ok' };
}

async function sendEntry(
  fetchImpl: typeof fetch,
  receiver: IngestReceiver,
  dir: string,
  entry: IngestQueueEntry,
  deadline: number,
): Promise<SendOutcome> {
  const timeoutMs = Math.min(DEFAULT_SEND_TIMEOUT_MS, Math.max(1, deadline - Date.now()));
  if (entry.kind === 'records') return postWrite(fetchImpl, receiver, INGEST_V2_PATHS.records, entry.body, timeoutMs);
  if (entry.kind === 'proofs') return postWrite(fetchImpl, receiver, INGEST_V2_PATHS.proofs, entry.body, timeoutMs);
  return sendEvidence(fetchImpl, receiver, dir, entry.body as EvidenceQueueBody, deadline);
}

export function ingestBackoffMs(attempts: number): number {
  return Math.min(2000 * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

function acquireLock(dir: string, now: number): (() => void) | undefined {
  const lock = path.join(dir, LOCK_DIR);
  try {
    fs.mkdirSync(lock);
  } catch {
    try {
      if (now - fs.statSync(lock).mtimeMs < LOCK_STALE_MS) return undefined;
      fs.rmSync(lock, { recursive: true, force: true });
      fs.mkdirSync(lock);
    } catch {
      return undefined;
    }
  }
  return () => {
    try {
      fs.rmSync(lock, { recursive: true, force: true });
    } catch {
      // released by staleness
    }
  };
}

function moveToDead(dir: string, name: string, entry: IngestQueueEntry, reason: string): void {
  try {
    const dead = path.join(dir, DEAD_DIR);
    fs.mkdirSync(dead, { recursive: true, mode: 0o700 });
    writeJsonAtomic(path.join(dead, name), { ...entry, lastError: reason });
    fs.rmSync(path.join(dir, name), { force: true });
  } catch {
    // stays queued
  }
}

/**
 * Keep a send that will never be accepted in a destination's `dead/`, without
 * queueing it: records HAR built but that fail the ingest schema. They are
 * counted with the receiver's rejections, so `har env doctor` and `har
 * telemetry status` report them instead of their being dropped silently.
 * Returns false when nothing was written. Never throws.
 */
export function deadLetterIngest(
  destination: string,
  kind: IngestQueueKind,
  body: IngestQueueBody,
  reason: string,
  options: Pick<EnqueueOptions, 'env' | 'now'> = {},
): boolean {
  try {
    const root = getIngestQueueRoot(options.env);
    if (!root) return false;
    const now = (options.now ?? Date.now)();
    const dead = path.join(destinationDir(root, destination), DEAD_DIR);
    fs.mkdirSync(dead, { recursive: true, mode: 0o700 });
    const key = entryKey(kind, body);
    sequence = (sequence + 1) % 10_000;
    const name = `${String(now).padStart(15, '0')}-${String(process.pid % 100_000).padStart(5, '0')}${String(sequence).padStart(4, '0')}-${key.slice(0, 16)}${ENTRY_SUFFIX}`;
    const entry: IngestQueueEntry = {
      version: 1,
      kind,
      key,
      createdAt: now,
      attempts: 0,
      nextAttemptAt: now,
      lastFailureAt: now,
      lastError: reason,
      body,
    };
    writeJsonAtomic(path.join(dead, name), entry);
    return true;
  } catch {
    return false;
  }
}

/** Remove blobs no queued evidence entry refers to any more. */
function collectBlobs(dir: string): void {
  let blobs: string[];
  try {
    blobs = fs.readdirSync(path.join(dir, BLOBS_DIR)).filter((name) => /^[0-9a-f]{64}$/.test(name));
  } catch {
    return;
  }
  if (blobs.length === 0) return;
  const referenced = new Set<string>();
  for (const name of listEntryNames(dir)) {
    const entry = readJson<IngestQueueEntry>(path.join(dir, name));
    if (entry?.kind === 'evidence') for (const file of (entry.body as EvidenceQueueBody).files) referenced.add(file.sha256);
  }
  for (const blob of blobs) {
    if (!referenced.has(blob)) fs.rmSync(path.join(dir, BLOBS_DIR, blob), { force: true });
  }
}

export interface DrainResult {
  sent: number;
  retried: number;
  dead: number;
  /** Entries still queued after the drain. */
  pending: number;
  /**
   * Extension records the receiver does not take (it does not list their type):
   * dropped unsent. Not a rejection.
   */
  skipped: number;
  /**
   * Extension records kept queued for Kerno until it lists their type, by
   * destination. Still queued, but not counted in `pending`.
   */
  held: Record<string, number>;
}

export interface DrainOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Total wall-clock budget across destinations. */
  budgetMs?: number;
  /** Only these destinations (default: every queue on disk). */
  destinations?: readonly string[];
  maxAgeMs?: number;
  /** Resolve a queue's receiver (tests). Default: from the destination list. */
  resolveReceiver?: (name: string) => IngestReceiver | 'withdrawn' | { error: string };
  /**
   * Send entries still waiting for their backoff too (`har proof publish`, the
   * pre-push hook: someone is waiting for them now). A failure still stops the
   * destination and sets the next backoff.
   */
  ignoreBackoff?: boolean;
}

/**
 * The receiver a queue sends to now, from the destination list: withdrawn
 * when the entry was removed, disabled, or is not an ingest receiver; an error
 * when it cannot be sent to yet (no key, Mission Control disabled).
 */
export function resolveQueueReceiver(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  destinations?: readonly HarDestination[],
  fetchImpl?: typeof fetch,
): IngestReceiver | 'withdrawn' | { error: string } {
  let list: readonly HarDestination[];
  try {
    list = destinations ?? readDestinations(env).destinations;
  } catch {
    return { error: 'destination list unreadable' };
  }
  const destination = list.find((entry) => entry.name === name);
  if (!destination || !destination.enabled || !(destination.records || destination.proofs || destination.evidence)) {
    return 'withdrawn';
  }
  if (destination.preset === 'mission-control' && env.HAR_CONTROL_DISABLED === 'true') return 'withdrawn';
  const baseUrl = destinationIngestBaseUrl(destination);
  if (!baseUrl) return 'withdrawn';
  const headers = resolveDestinationHeaders(destination, env);
  if (!headers) {
    const login = destination.org ? loginCommand(loginTargetOfKey(destination.org), env) : 'har kerno connect';
    return { error: envTokenElsewhere(env, destination) ?? `no ingest key (set HAR_PORTAL_TOKEN or run ${login})` };
  }
  const holds = destination.preset === 'hq' ? { holdsExtensionRecords: true } : {};
  if (destination.auth?.kind === 'hq-token') {
    const login = envTokenAppliesTo(env, destination) ? undefined : hqConnectionFor(destination);
    const renewal: IngestReceiver['renewal'] = login?.refreshToken
      ? {
          due: () => {
            const current = hqConnectionFor(destination);
            return !!current && portalLoginNeedsRenewal(current);
          },
          renew: async (timeoutMs) => {
            const current = hqConnectionFor(destination);
            if (!current) return { error: 'logged out' };
            const { renewPortalLogin } = await import('./portal-connect');
            const renewed = await renewPortalLogin(current, fetchImpl, timeoutMs);
            if (renewed.result === 'refused') return { error: `${INGEST_LOGIN_REFUSED}: run ${loginCommand(current, env)}` };
            if (renewed.result === 'failed') return { error: `login not renewed: ${renewed.detail}` };
            const fresh = resolveDestinationHeaders(destination, env);
            return fresh ? { headers: fresh } : { error: 'no ingest key after renewal' };
          },
        }
      : undefined;
    return {
      name,
      baseUrl,
      headers,
      ...holds,
      ...(renewal ? { renewal } : {}),
      consent: {
        currentIdentity: () => hqConnectionIdentity(env, destination),
        holds: (identity) => heldForSavedLogin(identity, env, destination),
        accepts: (target, kind) => {
          try {
            return destinationAcceptsRepository(destination, target, kind);
          } catch {
            return false;
          }
        },
      },
    };
  }
  return { name, baseUrl, headers, ...holds };
}

/**
 * Whether a login-keyed receiver may still be sent this entry: queued for the
 * login that is current now, about a repository it still lists. An entry
 * without a binding (queued before bindings existed) is not sent. `hold`: not
 * for this run's key, but for a login that is still saved.
 */
function consentOf(receiver: IngestReceiver, entry: IngestQueueEntry): 'send' | 'hold' | 'drop' {
  if (!receiver.consent) return 'send';
  const consent = entry.consent;
  if (!consent || (!consent.repoPath && !consent.repositoryUrl)) return 'drop';
  const current = consent.identity === receiver.consent.currentIdentity();
  if (!current && !receiver.consent.holds?.(consent.identity)) return 'drop';
  const accepted = receiver.consent.accepts(
    {
      ...(consent.repoPath ? { repoPath: consent.repoPath } : {}),
      ...(consent.repositoryUrl ? { repositoryUrl: consent.repositoryUrl } : {}),
    },
    entry.kind,
  );
  if (!accepted) return 'drop';
  return current ? 'send' : 'hold';
}

/** Destination names with a queue directory. */
export function listIngestQueues(env: NodeJS.ProcessEnv = process.env): string[] {
  const root = getIngestQueueRoot(env);
  if (!root) return [];
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Send what is due, oldest first, destination by destination, within a time
 * budget. A destination stops at its first failed send (later entries depend
 * on earlier ones) and waits for its backoff — except evidence a receiver
 * cannot store, which is dead-lettered so it never holds records back. Entries
 * a login-keyed receiver no longer has consent for are deleted unsent. Never throws.
 */
export async function drainIngestQueues(options: DrainOptions = {}): Promise<DrainResult> {
  const result: DrainResult = { sent: 0, retried: 0, dead: 0, pending: 0, skipped: 0, held: {} };
  try {
    const root = getIngestQueueRoot(options.env);
    if (!root) return result;
    const env = options.env ?? process.env;
    const now = options.now ?? Date.now;
    const deadline = now() + (options.budgetMs ?? 3_000);
    const fetchImpl = options.fetchImpl ?? fetch;
    const maxAge = options.maxAgeMs ?? INGEST_QUEUE_MAX_AGE_MS;
    const names = options.destinations ?? listIngestQueues(env);
    let destinations: HarDestination[] | undefined;
    const resolve =
      options.resolveReceiver ??
      ((name: string) => {
        if (!destinations) {
          try {
            destinations = readDestinations(env).destinations;
          } catch {
            return { error: 'destination list unreadable' };
          }
        }
        return resolveQueueReceiver(name, env, destinations, fetchImpl);
      });

    // Each on its own: a receiver that is slow or down holds up no other.
    const drainOne = async (name: string): Promise<void> => {
      const dir = destinationDir(root, name);
      const entries = listEntryNames(dir);
      if (entries.length === 0) return;
      const resolved = resolve(name);
      if (resolved === 'withdrawn') {
        // The user removed or disabled it: nothing more goes there.
        for (const entryName of entries) {
          const entry = readJson<IngestQueueEntry>(path.join(dir, entryName));
          if (entry) moveToDead(dir, entryName, entry, 'destination withdrawn');
          result.dead += 1;
        }
        collectBlobs(dir);
        return;
      }
      if ('error' in resolved) {
        updateState(root, name, { lastErrorAt: now(), lastError: resolved.error });
        result.pending += entries.length;
        return;
      }
      const release = acquireLock(dir, now());
      if (!release) {
        result.pending += entries.length;
        return;
      }
      let receiver: IngestReceiver = resolved;
      // Renew an expired login before sending, or once when the receiver refuses the key.
      let renewTried = false;
      let renewError: string | undefined;
      const renewKey = async (): Promise<boolean> => {
        if (renewTried || !receiver.renewal) return false;
        renewTried = true;
        const renewed = await receiver.renewal.renew(Math.max(MIN_RENEW_TIMEOUT_MS, deadline - now()));
        if ('error' in renewed) {
          renewError = renewed.error;
          return false;
        }
        receiver = { ...receiver, headers: renewed.headers };
        return true;
      };
      // Nothing was ever taken there: it must show it is an ingest v2 receiver before it gets anything.
      const isProven = (): boolean => {
        const known = readIngestQueueState(root, name);
        return (
          known.lastSuccessAt !== undefined ||
          (known.capabilities?.ok === true && now() - known.capabilities.checkedAt < CAPABILITIES_TTL_MS)
        );
      };
      const askCapabilities = async (): Promise<CapabilitiesCheck> => {
        const ask = (): Promise<CapabilitiesCheck> =>
          checkReceiverCapabilities(receiver, {
            fetchImpl,
            env,
            now,
            timeoutMs: Math.min(DEFAULT_SEND_TIMEOUT_MS, Math.max(1, deadline - now())),
          });
        const check = await ask();
        return isKeyRejection(check.status) && (await renewKey()) ? ask() : check;
      };
      const send = async (entry: IngestQueueEntry): Promise<SendOutcome> => {
        if (!isProven()) {
          const check = await askCapabilities();
          if (!check.ok) return capabilitiesFailure(check);
        }
        const sent = await sendEntry(fetchImpl, receiver, dir, entry, deadline);
        return sent.result === 'retry' && sent.keyRejected && (await renewKey())
          ? sendEntry(fetchImpl, receiver, dir, entry, deadline)
          : sent;
      };
      try {
        if (receiver.renewal?.due()) await renewKey();
        let stopped = false;
        for (const entryName of listEntryNames(dir)) {
          if (stopped || now() >= deadline) {
            result.pending += 1;
            continue;
          }
          const file = path.join(dir, entryName);
          const entry = readJson<IngestQueueEntry>(file);
          if (!entry || entry.version !== 1) {
            fs.rmSync(file, { force: true });
            result.dead += 1;
            continue;
          }
          if (now() - entry.createdAt > maxAge) {
            moveToDead(dir, entryName, entry, 'expired');
            result.dead += 1;
            continue;
          }
          const consent = consentOf(receiver, entry);
          if (consent === 'hold') {
            result.pending += 1;
            continue;
          }
          if (consent === 'drop') {
            // Logged out, another org, or the repository is no longer sent: never sent, not kept.
            fs.rmSync(file, { force: true });
            result.dead += 1;
            continue;
          }
          if (entry.kind === 'evidence' && receiverRefusesEvidence(readIngestQueueState(root, name), now())) {
            moveToDead(dir, entryName, entry, 'receiver stores no evidence (capabilities.evidence false or a recent HTTP 501)');
            result.dead += 1;
            continue;
          }
          if (!options.ignoreBackoff && entry.nextAttemptAt > now()) {
            stopped = true;
            result.pending += 1;
            continue;
          }
          const extensionTypes = extensionRecordTypesOf(entry.kind, entry.body);
          let outcome: SendOutcome | undefined;
          if (extensionTypes.length > 0) {
            let takes = receiverTakesExtensionTypes(readIngestQueueState(root, name), extensionTypes, now());
            if (takes === undefined) {
              const check = await askCapabilities();
              takes = check.capabilities
                ? extensionTypes.every((type) => check.capabilities!.extensionRecordTypes?.includes(type) ?? false)
                : undefined;
              if (takes === undefined) outcome = capabilitiesFailure(check);
            }
            if (takes === false && receiver.holdsExtensionRecords) {
              // Kerno before it takes them: kept for when it does (up to the maximum age), never in the way.
              result.held[name] = (result.held[name] ?? 0) + 1;
              continue;
            }
            if (takes === false) {
              // A receiver whose contract they are not part of: dropped, never sent.
              fs.rmSync(file, { force: true });
              result.skipped += 1;
              continue;
            }
          }
          outcome ??= await send(entry);
          if (outcome.result === 'retry' && outcome.keyRejected && renewError?.startsWith(INGEST_LOGIN_REFUSED)) {
            outcome = { ...outcome, error: renewError };
          }
          updateState(root, name, { lastAttemptAt: now() });
          if (outcome.result === 'ok') {
            fs.rmSync(file, { force: true });
            updateState(root, name, { lastSuccessAt: now() });
            result.sent += 1;
            continue;
          }
          if (outcome.result === 'unsupported') {
            // Said once, in the status line; later evidence for this receiver is skipped for an hour.
            updateState(root, name, {
              lastErrorAt: now(),
              lastError: `${outcome.error}${EVIDENCE_NOT_SENT}`,
              evidenceRefused: { at: now(), detail: outcome.error },
            });
            moveToDead(dir, entryName, entry, outcome.error);
            result.dead += 1;
            continue;
          }
          // Cut off by the end of this drain's budget: late, not failing.
          const late = outcome.result === 'retry' && now() >= deadline && /\btimeout\b/.test(outcome.error);
          if (!late) updateState(root, name, { lastErrorAt: now(), lastError: outcome.error });
          if (outcome.result === 'reject') {
            moveToDead(dir, entryName, entry, outcome.error);
            result.dead += 1;
            continue;
          }
          const attempts = entry.attempts + 1;
          writeJsonAtomic(file, {
            ...entry,
            attempts,
            nextAttemptAt: now() + ingestBackoffMs(attempts),
            lastFailureAt: now(),
            lastError: outcome.error,
          });
          result.retried += 1;
          stopped = true;
        }
        collectBlobs(dir);
      } finally {
        release();
      }
    };
    await Promise.all(names.map((name) => drainOne(name).catch(() => undefined))); // fail-open
  } catch {
    // fail-open
  }
  return result;
}

/**
 * After a destination's address changed: forget what the receiver at the old one
 * said (last success, capabilities, errors) and let what is queued be sent now.
 * Never throws.
 */
export function resetIngestReceiver(name: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const root = getIngestQueueRoot(env);
    if (!root) return;
    const dir = destinationDir(root, name);
    fs.rmSync(path.join(dir, STATE_FILE), { force: true });
    for (const entryName of listEntryNames(dir)) {
      const entry = readJson<IngestQueueEntry>(path.join(dir, entryName));
      if (entry) writeJsonAtomic(path.join(dir, entryName), { ...entry, attempts: 0, nextAttemptAt: entry.createdAt });
    }
  } catch {
    // status only
  }
}

/** Whether any destination has an entry queued. Reads directory listings only. Never throws. */
export function hasQueuedIngestEntries(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const root = getIngestQueueRoot(env);
    if (!root) return false;
    return listIngestQueues(env).some((name) => listEntryNames(destinationDir(root, name)).length > 0);
  } catch {
    return false;
  }
}

function countMatching(
  root: string,
  name: string,
  select: (destination: string, entry: IngestQueueEntry) => boolean,
): number {
  let count = 0;
  const dir = destinationDir(root, name);
  for (const entryName of listEntryNames(dir)) {
    const entry = readJson<IngestQueueEntry>(path.join(dir, entryName));
    if (entry && select(name, entry)) count += 1;
  }
  return count;
}

export interface FlushResult {
  /** Destinations that had a selected entry queued. */
  destinations: string[];
  /** Entries those destinations sent (selected or queued before them). */
  sent: number;
  /** Selected entries still queued afterwards. */
  pending: number;
  /** The last error of a destination that still holds selected entries. */
  lastError?: string;
}

/**
 * Send the entries the predicate selects now, backoff or not, within the
 * budget: every destination holding one is drained in order (FIFO: what was
 * queued before them goes first, as they may depend on it), under the usual
 * consent rules. Destinations without a selected entry are left alone, so
 * nothing is sent when nothing is selected. Never throws.
 */
export async function flushQueuedIngestEntries(
  select: (destination: string, entry: IngestQueueEntry) => boolean,
  options: Omit<DrainOptions, 'destinations' | 'ignoreBackoff'> = {},
): Promise<FlushResult> {
  const result: FlushResult = { destinations: [], sent: 0, pending: 0 };
  try {
    const env = options.env ?? process.env;
    const root = getIngestQueueRoot(env);
    if (!root) return result;
    result.destinations = listIngestQueues(env).filter((name) => countMatching(root, name, select) > 0);
    if (result.destinations.length === 0) return result;
    const drain = await drainIngestQueues({ ...options, destinations: result.destinations, ignoreBackoff: true });
    result.sent = drain.sent;
    for (const name of result.destinations) {
      const left = countMatching(root, name, select);
      result.pending += left;
      if (left > 0) result.lastError = readIngestQueueState(root, name).lastError ?? result.lastError;
    }
  } catch {
    // fail-open
  }
  return result;
}

/**
 * Delete queued entries the predicate selects, unsent (not moved to `dead/`),
 * and the evidence bytes only they referred to. Returns how many were deleted.
 * Never throws.
 */
export function purgeIngestQueueEntries(
  select: (destination: string, entry: IngestQueueEntry) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): number {
  let removed = 0;
  try {
    const root = getIngestQueueRoot(env);
    if (!root) return 0;
    for (const name of listIngestQueues(env)) {
      const dir = destinationDir(root, name);
      let changed = false;
      for (const entryName of listEntryNames(dir)) {
        const file = path.join(dir, entryName);
        const entry = readJson<IngestQueueEntry>(file);
        if (!entry || !select(name, entry)) continue;
        try {
          fs.rmSync(file, { force: true });
          removed += 1;
          changed = true;
        } catch {
          // left for the drain, which checks consent again
        }
      }
      if (changed) collectBlobs(dir);
    }
  } catch {
    // fail-open
  }
  return removed;
}

/**
 * What was queued for the login `from.identity` now belongs to `to.identity`
 * (its org became known): bind it to that, in the queue of `to.destination`.
 * Returns how many entries were rebound. Never throws.
 */
export function rebindIngestQueue(
  from: { destination: string; identity: string },
  to: { destination: string; identity: string },
  env: NodeJS.ProcessEnv = process.env,
): number {
  let rebound = 0;
  try {
    const root = getIngestQueueRoot(env);
    if (!root) return 0;
    const source = destinationDir(root, from.destination);
    const target = destinationDir(root, to.destination);
    for (const name of listEntryNames(source)) {
      const file = path.join(source, name);
      const entry = readJson<IngestQueueEntry>(file);
      if (entry?.consent?.identity !== from.identity) continue;
      if (source !== target) {
        fs.mkdirSync(path.join(target, BLOBS_DIR), { recursive: true, mode: 0o700 });
        const files = entry.kind === 'evidence' ? (entry.body as EvidenceQueueBody).files : [];
        for (const { sha256 } of files) {
          const blob = path.join(source, BLOBS_DIR, sha256);
          if (fs.existsSync(blob)) fs.copyFileSync(blob, path.join(target, BLOBS_DIR, sha256));
        }
      }
      writeJsonAtomic(path.join(target, name), { ...entry, consent: { ...entry.consent, identity: to.identity } });
      if (source !== target) fs.rmSync(file, { force: true });
      rebound += 1;
    }
    if (source !== target) {
      collectBlobs(source);
      const left = listEntryNames(source).length + listEntryNames(path.join(source, DEAD_DIR)).length;
      if (left === 0) fs.rmSync(source, { recursive: true, force: true });
    }
  } catch {
    // fail-open: the drain checks each binding again
  }
  return rebound;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export interface IngestQueueSummary {
  destination: string;
  /** Entries queued, by kind. */
  queued: Record<IngestQueueKind, number>;
  depth: number;
  bytes: number;
  dead: number;
  oldestCreatedAt?: number;
  nextAttemptAt?: number;
  lastSuccessAt?: number;
  lastErrorAt?: number;
  lastError?: string;
  capabilities?: IngestQueueState['capabilities'];
}

/** The last error of a queue when nothing was sent since, except a receiver that only refuses evidence. */
export function newerQueueError(queue: IngestQueueSummary): { at: number; error: string } | undefined {
  const { lastErrorAt: at, lastError: error, lastSuccessAt = 0 } = queue;
  if (at === undefined || !error || error.endsWith(EVIDENCE_NOT_SENT)) return undefined;
  return at > lastSuccessAt || (at === lastSuccessAt && queue.depth > 0) ? { at, error } : undefined;
}

/** Record why uploads to a destination fail, found by a check and not by a send. Never throws. */
export function recordIngestFailure(name: string, error: string, env: NodeJS.ProcessEnv = process.env): void {
  const root = getIngestQueueRoot(env);
  if (root) updateState(root, name, { lastErrorAt: Date.now(), lastError: error });
}

/** Per-destination queue depth and last outcome, for `har telemetry status` and `har env doctor`. Never sends. */
export function summarizeIngestQueues(env: NodeJS.ProcessEnv = process.env): IngestQueueSummary[] {
  const root = getIngestQueueRoot(env);
  if (!root) return [];
  return listIngestQueues(env).map((name) => summarizeIngestQueue(root, name));
}

export function summarizeIngestQueue(root: string, name: string): IngestQueueSummary {
  const dir = destinationDir(root, name);
  const state = readIngestQueueState(root, name);
  const summary: IngestQueueSummary = {
    destination: name,
    queued: { records: 0, proofs: 0, evidence: 0 },
    depth: 0,
    bytes: blobBytes(dir),
    dead: listEntryNames(path.join(dir, DEAD_DIR)).length,
    ...(state.lastSuccessAt ? { lastSuccessAt: state.lastSuccessAt } : {}),
    ...(state.lastErrorAt ? { lastErrorAt: state.lastErrorAt } : {}),
    ...(state.lastError ? { lastError: state.lastError } : {}),
    ...(state.capabilities ? { capabilities: state.capabilities } : {}),
  };
  for (const entryName of listEntryNames(dir)) {
    const file = path.join(dir, entryName);
    const entry = readJson<IngestQueueEntry>(file);
    summary.depth += 1;
    try {
      summary.bytes += fs.statSync(file).size;
    } catch {
      // gone meanwhile
    }
    if (!entry) continue;
    if ((INGEST_QUEUE_KINDS as readonly string[]).includes(entry.kind)) summary.queued[entry.kind] += 1;
    summary.oldestCreatedAt = Math.min(summary.oldestCreatedAt ?? entry.createdAt, entry.createdAt);
    if (summary.nextAttemptAt === undefined) summary.nextAttemptAt = entry.nextAttemptAt;
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Capabilities (doctor)
// ---------------------------------------------------------------------------

export interface CapabilitiesCheck {
  destination: string;
  ok: boolean;
  /** The receiver answered with an ingest v2 capabilities document. */
  v2: boolean;
  status: number | null;
  capabilities?: IngestV2Capabilities;
  /** One line, never a header value. */
  detail: string;
}

/** `GET v2/capabilities` of a receiver, remembered in its queue state. Never throws. */
export async function checkReceiverCapabilities(
  receiver: IngestReceiver,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; env?: NodeJS.ProcessEnv; now?: () => number } = {},
): Promise<CapabilitiesCheck> {
  const reply = await request(
    options.fetchImpl ?? fetch,
    ingestUrl(receiver.baseUrl, INGEST_V2_PATHS.capabilities),
    { method: 'GET', headers: { ...receiver.headers, accept: 'application/json' } },
    options.timeoutMs ?? 3_000,
  );
  let check: CapabilitiesCheck;
  if (reply.status === undefined) {
    check = { destination: receiver.name, ok: false, v2: false, status: null, detail: `not reachable (${reply.error})` };
  } else if (reply.status === 404 || reply.status === 405 || reply.status === 501) {
    check = {
      destination: receiver.name,
      ok: false,
      v2: false,
      status: reply.status,
      detail: `does not support ingest v2 (GET v2/capabilities: HTTP ${reply.status}) — upgrade the receiver`,
    };
  } else if (reply.status < 200 || reply.status >= 300) {
    const outcome = classifyIngestStatus(reply.status);
    check = {
      destination: receiver.name,
      ok: false,
      v2: false,
      status: reply.status,
      detail: 'error' in outcome ? outcome.error : `HTTP ${reply.status}`,
    };
  } else {
    let parsed: IngestV2Capabilities | undefined;
    try {
      parsed = IngestV2CapabilitiesSchema.parse(JSON.parse(reply.text ?? ''));
    } catch {
      parsed = undefined;
    }
    check = parsed
      ? {
          destination: receiver.name,
          ok: true,
          v2: true,
          status: reply.status,
          capabilities: parsed,
          detail: `ingest v2 (records: ${parsed.recordTypes.length}, proofs: ${parsed.proofs ? 'yes' : 'no'}, evidence: ${parsed.evidence ? 'yes' : 'no'}, signals: ${parsed.signals.join(', ') || 'none'}${parsed.extensionRecordTypes?.length ? `, extensions: ${parsed.extensionRecordTypes.join(', ')}` : ''})`,
        }
      : {
          destination: receiver.name,
          ok: false,
          v2: false,
          status: reply.status,
          detail: 'answered GET v2/capabilities without an ingest v2 capabilities document — upgrade the receiver',
        };
  }
  const root = getIngestQueueRoot(options.env);
  if (root) {
    updateState(root, receiver.name, {
      capabilities: {
        checkedAt: (options.now ?? Date.now)(),
        ok: check.ok,
        detail: check.detail,
        ...(check.capabilities
          ? {
              evidence: check.capabilities.evidence,
              extensionRecordTypes: check.capabilities.extensionRecordTypes ?? [],
              slotlessAttempts: check.capabilities.slotlessAttempts === true,
              subagentSegments: check.capabilities.subagentSegments === true,
            }
          : {}),
      },
      // A receiver that now says it stores evidence gets it again right away.
      ...(check.capabilities?.evidence ? { evidenceRefused: undefined } : {}),
    });
  }
  return check;
}

/** A renewal gets at least this long, whatever is left of the drain's budget. */
const MIN_RENEW_TIMEOUT_MS = 3_000;

/** Budget of the drain every `har` command runs before it exits. */
export const OPPORTUNISTIC_DRAIN_BUDGET_MS = 1_500;

/**
 * The drain each `har` command runs on its way out: whatever is due, within a
 * short budget; entries waiting for their backoff cost nothing. Renews expired
 * Kerno logins first, also with nothing to send. Never throws.
 */
export async function drainDueIngestQueues(options: DrainOptions = {}): Promise<DrainResult | undefined> {
  try {
    const env = options.env ?? process.env;
    const { renewExpiredLogins } = await import('./portal-connect');
    await renewExpiredLogins({ env, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
    if (!getIngestQueueRoot(env)) return undefined;
    const now = (options.now ?? Date.now)();
    const due = listIngestQueues(env).filter((name) => {
      const summary = summarizeIngestQueue(getIngestQueueRoot(env) as string, name);
      return summary.depth > 0 && (summary.nextAttemptAt ?? 0) <= now;
    });
    if (due.length === 0) return undefined;
    return await drainIngestQueues({ budgetMs: OPPORTUNISTIC_DRAIN_BUDGET_MS, ...options, destinations: due });
  } catch {
    return undefined;
  }
}
