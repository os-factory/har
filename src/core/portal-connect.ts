import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { canonicalizeControlRepoPath } from './control-repo-path';
import type { DestinationRepository } from '../harness/schema';
import { listRegisteredRepos } from './control-registry';
import {
  bindUnboundHqDestinations,
  rebindHqDestination,
  hqDestinationOrg,
  hqDestinations,
  hqRepositoryCheckouts,
} from './hq-repositories';
import { purgeHqOutbox } from './hq-outbox';
import { HarUsageError } from './expected-errors';
import { hqStatusHint } from './hq-upgrade';
import { getIngestQueueRoot, isIngestKeyError, newerQueueError, rebindIngestQueue, summarizeIngestQueue } from './ingest-queue';
import { detectOtelHookFeatures, refreshAgentTelemetryRoute } from './otel-hooks';
import { resolvePortalApi, type PortalApi } from './portal-discovery';
import { isPortalApiKey, KERNO_INGEST_PREFIX, loginApiUrl, type LoginAddresses } from './portal-hosts';
import { loginViaBrowser } from './portal-login';
import {
  normalizePortalUrl,
  connectPortal,
  disconnectPortal,
  displayPortalTargetLabel,
  redactPortalTargetRecord,
  getPortalConnection,
  identifyPortalConnection,
  isUnverifiedLogin,
  listPortalConnections,
  markRenewalFailed,
  portalConnectionKey,
  portalLoginNeedsRenewal,
  readPortalConnectionState,
  setPortalConnectionApi,
  setPortalConnectionName,
  UNCHECKED_ORG_PREFIX,
  updatePortalTargetTokens,
  type ConnectPortalResult,
  type PortalTargetRecord,
} from './portal-targets';
import { getTelemetryLevel, type TelemetryLevel } from './telemetry-config';
import { loginCommand } from './portal-login-command';
import { envTokenAppliesTo, envTokenPortal, readDestinations } from './telemetry-destinations';
import { rebindTelemetrySpool } from './telemetry-spool';

export interface PortalConnectInput {
  portalUrl: string;
  apiKey?: string;
  /** Repository the login page lists first (nothing is attached or sent by logging in). */
  repoPath?: string;
  /** Org the browser login preselects (`har onboard --kerno <portal>/<orgId>`). */
  org?: string;
  /** `--api-url`: the portal's API, for this login. */
  apiUrl?: string;
  /** Save an API key the portal could not be asked about (`--allow-unchecked-key`). */
  allowUncheckedKey?: boolean;
}

export interface PortalConnectResult {
  record: PortalTargetRecord;
  /** A login to this org did not exist before (another org's logins are kept either way). */
  added: boolean;
  /** The other orgs still logged in. */
  others: PortalTargetRecord[];
  /** Where the portal's API is, and who said so. */
  api: PortalApi;
  /** Why the API key was saved without being checked; absent when it was, or for a browser login. */
  unchecked?: string;
}

function workspaceIdForApiKey(token: string): string {
  return `${UNCHECKED_ORG_PREFIX}${createHash('sha256').update(token).digest('hex').slice(0, 12)}`;
}

const KEY_CHECK_TIMEOUT_MS = 15_000;

type KeyCheck =
  | { organizationId: string; organizationName?: string }
  /** The portal could not be asked, or did not say: nothing is known about the key. */
  | { unchecked: string };

/**
 * Ask the portal which org `apiKey` writes to, so a wrong key fails here and not
 * at the first upload. Throws when the portal refuses the key.
 */
async function orgForApiKey(
  login: LoginAddresses,
  apiKey: string,
  timeoutMs = KEY_CHECK_TIMEOUT_MS,
): Promise<KeyCheck> {
  const apiUrl = loginApiUrl(login);
  if (!apiUrl) return { unchecked: `${login.portalUrl} does not say where its API is` };

  let response: Response;
  try {
    response = await fetch(`${apiUrl}${KERNO_INGEST_PREFIX}/whoami`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { unchecked: `${apiUrl} could not be reached (${reason})` };
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      isPortalApiKey(apiKey)
        ? 'The API key was rejected — it was revoked, has expired, or belongs to another environment. Nothing was saved.'
        : `The ingest token was rejected — run \`${loginCommand(login)}\` without --api-key to log in again. Nothing was saved.`,
    );
  }
  if (!response.ok) return { unchecked: `${apiUrl} did not check it (HTTP ${response.status})` };

  const body = (await response.json().catch(() => null)) as {
    organizationId?: unknown;
    organizationName?: unknown;
  } | null;
  if (typeof body?.organizationId !== 'string' || !body.organizationId) {
    return { unchecked: `${apiUrl} did not say which org it writes to` };
  }
  return {
    organizationId: body.organizationId,
    organizationName: typeof body.organizationName === 'string' ? body.organizationName : undefined,
  };
}

async function connectViaApiKey(
  login: LoginAddresses,
  apiKey: string,
  allowUnchecked: boolean,
): Promise<ConnectPortalResult & { unchecked?: string }> {
  const check = await orgForApiKey(login, apiKey);
  // The same key, saved earlier: the same login, whatever is known of its org now.
  const before = listPortalConnections().find(
    (record) => record.token === apiKey && record.portalUrl === normalizePortalUrl(login.portalUrl),
  );
  if ('unchecked' in check) {
    if (!allowUnchecked) {
      throw new HarUsageError(
        `Could not check the key: ${check.unchecked}. Nothing was saved. To save it unchecked, add --allow-unchecked-key.`,
      );
    }
    const known = before && !isUnverifiedLogin(before) ? before : undefined;
    const connected = connectPortal({
      ...login,
      workspaceId: known?.workspaceId ?? workspaceIdForApiKey(apiKey),
      workspaceName: known?.workspaceName,
      token: apiKey,
      unverified: true,
    });
    return { ...connected, unchecked: check.unchecked };
  }
  if (before) identifyLogin(before, check);
  return connectPortal({ ...login, workspaceId: check.organizationId, workspaceName: check.organizationName, token: apiKey });
}

/** Give a login the org its key turned out to write to, with its repositories and everything queued for it. */
function identifyLogin(record: PortalTargetRecord, org: { organizationId: string; organizationName?: string }): void {
  const from = portalConnectionKey(record);
  const identified = identifyPortalConnection(from, { workspaceId: org.organizationId, workspaceName: org.organizationName });
  if (!identified) return;
  const to = portalConnectionKey(identified);
  if (to === from) return;
  const names = rebindHqDestination(from, to);
  if (!names) return;
  rebindIngestQueue({ destination: names.from, identity: from }, { destination: names.to, identity: to });
  rebindTelemetrySpool({ identity: from }, { destination: names.to, identity: to });
  refreshAgentTelemetryRoute();
}

const RECHECK_TIMEOUT_MS = 3_000;

/**
 * Ask again about the logins whose key was never checked. One the portal now
 * names gets its real org, or joins the login already made to it. The others
 * stay as they are. No request when every login was checked. Never throws.
 */
export async function recheckUnverifiedLogins(): Promise<void> {
  // One at a time: two of them may turn out to be the same org.
  for (const saved of listPortalConnections().filter(isUnverifiedLogin)) {
    try {
      const record = loginApiUrl(saved) ? saved : (await refreshPortalApi(saved, { env: {} })).record;
      const check = await orgForApiKey(record, record.token, RECHECK_TIMEOUT_MS);
      if ('organizationId' in check) identifyLogin(record, check);
    } catch {
      // Refused, or an unsafe address: still unverified.
    }
  }
}

/**
 * Log the CLI in to an org, next to the orgs it is already logged in to: a
 * login to another org adds it, a login to the same org refreshes its key.
 * Logging in sends nothing: Kerno receives only the repositories chosen for
 * that org afterwards (`hq-repositories.ts`).
 */
export async function runPortalConnect(input: PortalConnectInput): Promise<PortalConnectResult> {
  // The Kerno destination of an earlier single login is bound to no org: bind it
  // to that login now, so it keeps sending there rather than to the org added next.
  await recheckUnverifiedLogins();
  const before = listPortalConnections();
  if (before.length === 1) bindUnboundHqDestinations(portalConnectionKey(before[0]));
  const api = await resolvePortalApi(input.portalUrl, { apiUrl: input.apiUrl });
  const login = { portalUrl: input.portalUrl, ...api.store };
  const connected: ConnectPortalResult & { unchecked?: string } = input.apiKey
    ? await connectViaApiKey(login, input.apiKey, input.allowUncheckedKey === true)
    : await connectViaBrowser(input, login);
  // A new key (or a new org) must reach the hook's direct.env now, not at the next launch.
  refreshAgentTelemetryRoute();
  const key = portalConnectionKey(connected.record);
  return {
    record: connected.record,
    added: connected.added,
    others: listPortalConnections().filter((record) => portalConnectionKey(record) !== key),
    api,
    ...(connected.unchecked ? { unchecked: connected.unchecked } : {}),
  };
}

/** Look up again where the API of a saved login's portal is, and save the answer on the login. */
export async function refreshPortalApi(
  record: PortalTargetRecord,
  options: { apiUrl?: string; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<{ record: PortalTargetRecord; api: PortalApi }> {
  const api = await resolvePortalApi(record.portalUrl, options);
  return { record: setPortalConnectionApi(portalConnectionKey(record), api.store) ?? record, api };
}

/**
 * `har kerno disconnect`: log out of one org (`org`, its `<portal>#<org id>`)
 * or of every org, delete what was queued for it, then re-route agent
 * telemetry so the hook stops sending to it at once (its destination drops out
 * of the hook config and its key out of `direct.env`). The other orgs keep
 * sending. The repositories chosen for it are kept for its next login.
 * Returns the logins removed.
 */
export function disconnectHq(org?: string): PortalTargetRecord[] {
  const removed = disconnectPortal(org);
  for (const record of removed) purgeHqOutbox(process.env, { org: portalConnectionKey(record) });
  if (removed.length > 0) refreshAgentTelemetryRoute();
  return removed;
}

const NAME_LOOKUP_TIMEOUT_MS = 3_000;

/** The org's display name, per the portal's whoami for this login's key; undefined when it cannot say (never throws). */
async function orgNameFromWhoami(record: PortalTargetRecord): Promise<string | undefined> {
  const apiUrl = loginApiUrl(record);
  if (!apiUrl) return undefined;
  try {
    const response = await fetch(`${apiUrl}${KERNO_INGEST_PREFIX}/whoami`, {
      headers: { Authorization: `Bearer ${record.token}` },
      signal: AbortSignal.timeout(NAME_LOOKUP_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const body = (await response.json().catch(() => null)) as { organizationId?: unknown; organizationName?: unknown } | null;
    // Only this org's name: a key that now answers for another org changes nothing here.
    if (body?.organizationId !== undefined && body.organizationId !== record.workspaceId) return undefined;
    const name = typeof body?.organizationName === 'string' ? body.organizationName.trim() : '';
    return name || undefined;
  } catch {
    return undefined;
  }
}

const RENEW_TIMEOUT_MS = 10_000;
export type PortalLoginRenewal =
  /** A new key is saved, and the agents' telemetry route uses it. */
  | { result: 'renewed'; record: PortalTargetRecord }
  /** The portal refused the refresh token (expired or revoked), or renews no login: only a new login helps. */
  | { result: 'refused'; detail: string }
  /** Not renewed this time (no refresh token, network, server error); tried again on the next send. */
  | { result: 'failed'; detail: string };

/**
 * Renew a browser login's ingest key with its refresh token (its own portal's
 * `POST /api/har/ingest/cli/refresh`), save the new key and point the agents'
 * telemetry at it. The old key stops working once renewed. A portal whose API is
 * not known is asked for it once. Never throws.
 */
export async function renewPortalLogin(
  record: PortalTargetRecord,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = RENEW_TIMEOUT_MS,
): Promise<PortalLoginRenewal> {
  const saved = getPortalConnection(portalConnectionKey(record));
  if (!saved) return { result: 'failed', detail: 'logged out meanwhile' };
  // Another har command renewed it, or the user logged in again, since `record` was read.
  if (saved.token !== record.token) return { result: 'renewed', record: saved };
  if (!record.refreshToken) return { result: 'failed', detail: 'no refresh token' };
  let apiUrl = loginApiUrl(record);
  if (!apiUrl) {
    try {
      apiUrl = loginApiUrl((await refreshPortalApi(record, { env: {}, fetchImpl })).record);
    } catch (err) {
      return { result: 'failed', detail: (err as Error).message };
    }
  }
  if (!apiUrl) return { result: 'failed', detail: `${record.portalUrl} does not say where its API is` };
  let response: Response;
  try {
    response = await fetchImpl(`${apiUrl}${KERNO_INGEST_PREFIX}/cli/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${record.refreshToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { result: 'failed', detail: (err as Error).message };
  }
  if ([401, 403, 404, 405, 501].includes(response.status)) {
    return { result: 'refused', detail: `HTTP ${response.status}` };
  }
  if (!response.ok) return { result: 'failed', detail: `HTTP ${response.status}` };
  const body = (await response.json().catch(() => null)) as { token?: unknown; expiresAt?: unknown } | null;
  if (typeof body?.token !== 'string' || !body.token) return { result: 'failed', detail: 'no token in the reply' };
  const renewed = updatePortalTargetTokens(portalConnectionKey(record), {
    token: body.token,
    ...(typeof body.expiresAt === 'string' ? { expiresAt: body.expiresAt } : {}),
  });
  if (!renewed) return { result: 'failed', detail: 'logged out meanwhile' };
  refreshAgentTelemetryRoute();
  return { result: 'renewed', record: renewed };
}

/** After a renewal that did not work, how long {@link renewExpiredLogins} leaves the login alone. */
const RENEW_AGAIN_AFTER_MS = 10 * 60_000;

/**
 * Renew every expired login that receives repositories, with nothing to upload
 * too: agents send their telemetry with that key on their own. All at once, so a
 * portal that does not answer holds up no other. No request when none expired.
 * Never throws.
 */
export async function renewExpiredLogins(
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<void> {
  const env = options.env ?? process.env;
  try {
    const now = Date.now();
    const due = listPortalConnections().filter(
      (record) => portalLoginNeedsRenewal(record, now) && !(now - Date.parse(record.renewalFailedAt ?? '') < RENEW_AGAIN_AFTER_MS),
    );
    if (due.length === 0) return;
    const receiving = hqDestinations(readDestinations(env).destinations).filter(
      (destination) => destination.enabled && (destination.repositories ?? []).length > 0 && !envTokenAppliesTo(env, destination),
    );
    await Promise.all(
      due
        .filter((record) => receiving.some((destination) => hqDestinationOrg(destination) === portalConnectionKey(record)))
        .map(async (record) => {
          const renewal = await renewPortalLogin(record, options.fetchImpl, options.timeoutMs ?? 3_000);
          if (renewal.result !== 'renewed') markRenewalFailed(portalConnectionKey(record), new Date(now).toISOString());
        }),
    );
  } catch {
    // fail-open: tried again by a later command
  }
}

/** The browser login callback names the org by its slug only: its display name is missing. */
function lacksOrgName(record: PortalTargetRecord): boolean {
  return !record.workspaceName || record.workspaceName === record.workspaceSlug || record.workspaceName === record.alias;
}

/**
 * Fill in the display name ("Antoine org", not its slug) of the logins that
 * lack it, from the portal's whoami, and save it. Best effort, in parallel,
 * a few seconds at most: a login the portal cannot name keeps its slug.
 */
export async function refreshPortalOrgNames(records: readonly PortalTargetRecord[]): Promise<PortalTargetRecord[]> {
  return Promise.all(
    records.map(async (record) => {
      if (!lacksOrgName(record)) return record;
      const name = await orgNameFromWhoami(record);
      return (name && setPortalConnectionName(portalConnectionKey(record), name)) || record;
    }),
  );
}

async function connectViaBrowser(input: PortalConnectInput, login: LoginAddresses): Promise<ConnectPortalResult> {
  const creds = await loginViaBrowser(input.portalUrl, {
    repos: listRegisteredReposForConnect(input.repoPath),
    ...(input.org ? { org: input.org } : {}),
  });
  const connected = connectPortal({
    ...login,
    workspaceId: creds.workspaceId,
    workspace: creds.workspace,
    workspaceSlug: creds.workspaceSlug,
    workspaceName: creds.workspaceName,
    token: creds.token,
    refreshToken: creds.refreshToken,
    expiresAt: creds.expiresAt,
    email: creds.email,
  });
  const [named] = await refreshPortalOrgNames([connected.record]);
  return { ...connected, record: named };
}

function listRegisteredReposForConnect(repoPath?: string): string[] {
  const resolved = repoPath ? path.resolve(repoPath) : null;
  const current = resolved && fs.existsSync(resolved) ? canonicalizeControlRepoPath(resolved) : null;
  return [...new Set([...(current ? [current] : []), ...listRegisteredRepos()])];
}

/** One org's part of `har kerno status`: its login and the repositories it receives. */
export interface HqOrgStatus {
  /** `<portal>#<org id>`; undefined for a destination bound to no org while several (or no) orgs are logged in. */
  key?: string;
  /** The login; null when logged out of it (its choice kept for the next login) or bound to no org. */
  connection: PortalTargetRecord | null;
  /** Name of its `hq` destination; undefined when no repository was chosen for it yet. */
  destination?: string;
  /** Its destination exists and is enabled. */
  destinationEnabled: boolean;
  repositories: (DestinationRepository & { checkouts: string[] })[];
  /** Kerno refuses this org's key: what is waiting is not sent until the login is renewed or redone. */
  uploadsRefused?: UploadsRefused;
  /** What its queue holds and how the last sends went; undefined when nothing was ever queued. */
  uploads?: OrgUploads;
}

/** The upload queue of an org's destination, as saved: reading it sends nothing. */
export interface OrgUploads {
  /** Entries waiting to be sent. */
  waiting: number;
  /** When a send last went through (ms since epoch). */
  lastSuccessAt?: number;
  /** The last error, when nothing was sent since and something waits. */
  failing?: { at: number; error: string };
}

function orgUploads(
  destination: string | undefined,
  login: Pick<PortalTargetRecord, 'createdAt' | 'updatedAt'>,
  env: NodeJS.ProcessEnv,
): OrgUploads | undefined {
  const root = getIngestQueueRoot(env);
  if (!destination || !root) return undefined;
  const queue = summarizeIngestQueue(root, destination);
  const error = queue.depth > 0 ? newerQueueError(queue) : undefined;
  // A key refused before this login was saved says nothing about it.
  const stale = error !== undefined && isIngestKeyError(error.error) && !uploadsRefused(destination, login, env);
  if (queue.depth === 0 && !queue.lastSuccessAt) return undefined;
  return {
    waiting: queue.depth,
    ...(queue.lastSuccessAt ? { lastSuccessAt: queue.lastSuccessAt } : {}),
    ...(error && !stale ? { failing: error } : {}),
  };
}

export interface UploadsRefused {
  /** When the last send was refused (ms since epoch). */
  at: number;
  /** When a send last went through (ms since epoch); undefined when none ever did. */
  lastSuccessAt?: number;
  /** Entries waiting to be sent. */
  waiting: number;
  error: string;
}

/**
 * Whether the queue of `destination` is held up by a refused key (never sends).
 * A refusal from before `login` was saved (a new login or a renewed key) no longer counts.
 */
export function uploadsRefused(
  destination: string | undefined,
  login: Pick<PortalTargetRecord, 'createdAt' | 'updatedAt'> | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): UploadsRefused | undefined {
  if (!destination) return undefined;
  try {
    const root = getIngestQueueRoot(env);
    if (!root) return undefined;
    const queue = summarizeIngestQueue(root, destination);
    const refusedAt = queue.lastErrorAt ?? 0;
    const savedAt = login ? Date.parse(login.updatedAt ?? login.createdAt) : NaN;
    if (queue.depth === 0 || !isIngestKeyError(queue.lastError) || refusedAt <= (queue.lastSuccessAt ?? 0)) return undefined;
    if (Number.isFinite(savedAt) && savedAt >= refusedAt) return undefined;
    return {
      at: queue.lastErrorAt ?? 0,
      ...(queue.lastSuccessAt ? { lastSuccessAt: queue.lastSuccessAt } : {}),
      waiting: queue.depth,
      error: queue.lastError!,
    };
  } catch {
    return undefined;
  }
}

/** What Kerno receives from this machine, as `har kerno status` reports it. */
export interface HqStatus {
  /** The most recent login (see {@link orgs} for every org). */
  connection: PortalTargetRecord | null;
  /** Every org: each login, then each destination of an org not logged in. */
  orgs: HqOrgStatus[];
  /** `HAR_PORTAL_TOKEN` is set (CI): sends without a stored login. */
  envToken: boolean;
  /** The portal that token is a key of; other portals keep their saved login. */
  envTokenPortal?: string;
  /**
   * The chosen repositories of every org and their scopes, each with the
   * checkouts on this machine that send at that scope: an entry with a remote
   * covers every checkout of it.
   */
  repositories: (DestinationRepository & { checkouts: string[]; org?: string })[];
  /** Some `hq` destination exists and is enabled. */
  destinationEnabled: boolean;
  /** The local level caps what any destination can get. */
  telemetryLevel: TelemetryLevel;
  /** The installed otel-hook filters by repository; without it Kerno gets no agent telemetry. */
  agentTelemetryScoped: boolean | null;
  /** One informational line (logged out by the upgrade, nothing chosen). */
  hint?: string;
}

export function describeHqStatus(env: NodeJS.ProcessEnv = process.env): HqStatus {
  const { connection, connections } = readPortalConnectionState();
  let destinations: ReturnType<typeof hqDestinations>;
  try {
    destinations = hqDestinations(readDestinations(env).destinations);
  } catch {
    destinations = [];
  }
  const withCheckouts = (entries: readonly DestinationRepository[]) => {
    const checkouts = hqRepositoryCheckouts(entries);
    return entries.map((entry, index) => ({ ...entry, checkouts: checkouts[index] }));
  };
  const claimed = new Set<string>();
  const orgs: HqOrgStatus[] = connections.map((record) => {
    const key = portalConnectionKey(record);
    const destination =
      destinations.find((entry) => entry.org === key) ??
      destinations.find((entry) => !entry.org && hqDestinationOrg(entry) === key);
    if (destination) claimed.add(destination.name);
    const refused = uploadsRefused(destination?.name, record, env);
    const uploads = orgUploads(destination?.name, record, env);
    return {
      key,
      connection: record,
      ...(destination ? { destination: destination.name } : {}),
      destinationEnabled: destination?.enabled === true,
      repositories: withCheckouts(destination?.repositories ?? []),
      ...(refused ? { uploadsRefused: refused } : {}),
      ...(uploads ? { uploads } : {}),
    };
  });
  for (const destination of destinations) {
    if (claimed.has(destination.name)) continue;
    const key = destination.org;
    orgs.push({
      ...(key ? { key } : {}),
      connection: key ? getPortalConnection(key) : null,
      destination: destination.name,
      destinationEnabled: destination.enabled,
      repositories: withCheckouts(destination.repositories ?? []),
    });
  }
  const features = detectOtelHookFeatures();
  const hint = hqStatusHint(env);
  const tokenPortal = envTokenPortal(env);
  return {
    connection,
    orgs,
    envToken: tokenPortal !== undefined,
    ...(tokenPortal ? { envTokenPortal: tokenPortal } : {}),
    repositories: orgs.flatMap((org) => org.repositories.map((entry) => ({ ...entry, ...(org.key ? { org: org.key } : {}) }))),
    destinationEnabled: destinations.some((destination) => destination.enabled),
    telemetryLevel: getTelemetryLevel(),
    agentTelemetryScoped: features ? features.scopes : null,
    ...(hint ? { hint } : {}),
  };
}

/** The JSON of one login: its redacted record and label. */
function connectionJson(record: PortalTargetRecord): Record<string, unknown> {
  return { ...redactPortalTargetRecord(record), label: displayPortalTargetLabel(record) };
}

/** `har kerno status --json` and `har_kerno_status`: every org, plus the 2.x fields (most recent login, every repository). */
export function hqStatusJson(status: HqStatus): Record<string, unknown> {
  return {
    connection: status.connection ? connectionJson(status.connection) : null,
    orgs: status.orgs.map((org) => ({
      key: org.key ?? null,
      connection: org.connection ? connectionJson(org.connection) : null,
      loggedIn: org.connection !== null,
      destination: org.destination ?? null,
      destinationEnabled: org.destinationEnabled,
      repositories: org.repositories,
      uploadsRefused: org.uploadsRefused ?? null,
      uploads: {
        waiting: org.uploads?.waiting ?? 0,
        lastSuccessAt: org.uploads?.lastSuccessAt ?? null,
        lastErrorAt: org.uploads?.failing?.at ?? null,
        lastError: org.uploads?.failing?.error ?? null,
      },
    })),
    envToken: status.envToken,
    envTokenPortal: status.envTokenPortal ?? null,
    repositories: status.repositories,
    destinationEnabled: status.destinationEnabled,
    telemetryLevel: status.telemetryLevel,
    agentTelemetryScoped: status.agentTelemetryScoped,
    hint: status.hint ?? null,
  };
}
