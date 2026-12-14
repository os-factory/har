import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { canonicalizeControlRepoPath } from './control-repo-path';
import type { DestinationRepository } from '../harness/schema';
import { listRegisteredRepos } from './control-registry';
import { hqDestination, hqRepositoryCheckouts } from './hq-repositories';
import { hqStatusHint } from './hq-upgrade';
import { detectOtelHookFeatures, refreshAgentTelemetryRoute } from './otel-hooks';
import { isPortalApiKey, KERNO_INGEST_PREFIX, kernoApiUrlFor } from './portal-hosts';
import { loginViaBrowser } from './portal-login';
import {
  connectPortal,
  disconnectPortal,
  readPortalConnectionState,
  type ConnectPortalResult,
  type PortalTargetRecord,
} from './portal-targets';
import { getTelemetryLevel, type TelemetryLevel } from './telemetry-config';
import { readDestinations } from './telemetry-destinations';

export interface PortalConnectInput {
  portalUrl: string;
  apiKey?: string;
  /** Repository the login page lists first (nothing is attached or sent by logging in). */
  repoPath?: string;
  /** Org the browser login preselects (`har onboard --kerno <portal>/<orgId>`). */
  org?: string;
}

export interface PortalConnectResult {
  record: PortalTargetRecord;
  /** The different org this connect replaced (nothing is sent to it any more). */
  replaced: PortalTargetRecord | null;
}

function workspaceIdForApiKey(token: string): string {
  return `key:${createHash('sha256').update(token).digest('hex').slice(0, 12)}`;
}

const KEY_CHECK_TIMEOUT_MS = 15_000;

/**
 * Ask the portal which org `apiKey` writes to, so a wrong key fails here and not at
 * the first sync. Null when the portal cannot say (an unknown portal host, or one
 * that predates the check): the key is then stored unchecked, as before.
 */
async function orgForApiKey(
  portalUrl: string,
  apiKey: string,
): Promise<{ organizationId: string; organizationName?: string } | null> {
  const apiUrl = kernoApiUrlFor(portalUrl);
  if (!apiUrl) return null;

  let response: Response;
  try {
    response = await fetch(`${apiUrl}${KERNO_INGEST_PREFIX}/whoami`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not check the key with ${apiUrl}: ${reason}`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      isPortalApiKey(apiKey)
        ? 'The API key was rejected — it was revoked, has expired, or belongs to another environment. Nothing was saved.'
        : 'The ingest token was rejected — run `har kerno connect` without --api-key to log in again. Nothing was saved.',
    );
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Could not check the key with ${apiUrl}: HTTP ${response.status}`);

  const body = (await response.json().catch(() => null)) as {
    organizationId?: unknown;
    organizationName?: unknown;
  } | null;
  if (typeof body?.organizationId !== 'string' || !body.organizationId) return null;
  return {
    organizationId: body.organizationId,
    organizationName: typeof body.organizationName === 'string' ? body.organizationName : undefined,
  };
}

async function connectViaApiKey(portalUrl: string, apiKey: string): Promise<ConnectPortalResult> {
  const org = await orgForApiKey(portalUrl, apiKey);
  return connectPortal({
    portalUrl,
    workspaceId: org?.organizationId ?? workspaceIdForApiKey(apiKey),
    workspaceName: org?.organizationName,
    token: apiKey,
  });
}

/**
 * Log the CLI in to one org. This replaces any existing connection to a
 * different org — the CLI never holds keys for several orgs. Logging in sends
 * nothing: Kerno receives only the repositories chosen afterwards
 * (`hq-repositories.ts`).
 */
export async function runPortalConnect(input: PortalConnectInput): Promise<PortalConnectResult> {
  const connected = input.apiKey
    ? await connectViaApiKey(input.portalUrl, input.apiKey)
    : await connectViaBrowser(input);
  // A new key (or a different org) must reach the hook's direct.env now, not at the next launch.
  refreshAgentTelemetryRoute();
  return { record: connected.record, replaced: connected.replaced };
}

/**
 * `har kerno disconnect`: remove the connection, then re-route agent telemetry so
 * the hook stops sending to Kerno at once — its config drops the `hq`
 * destination and `direct.env` drops the key. Returns the removed connection.
 */
export function disconnectHq(): PortalTargetRecord | null {
  const removed = disconnectPortal();
  if (removed) refreshAgentTelemetryRoute();
  return removed;
}

async function connectViaBrowser(input: PortalConnectInput): Promise<ConnectPortalResult> {
  const creds = await loginViaBrowser(input.portalUrl, {
    repos: listRegisteredReposForConnect(input.repoPath),
    ...(input.org ? { org: input.org } : {}),
  });
  return connectPortal({
    portalUrl: input.portalUrl,
    workspaceId: creds.workspaceId,
    workspace: creds.workspace,
    workspaceSlug: creds.workspaceSlug,
    workspaceName: creds.workspaceName,
    token: creds.token,
    refreshToken: creds.refreshToken,
    expiresAt: creds.expiresAt,
    email: creds.email,
  });
}

function listRegisteredReposForConnect(repoPath?: string): string[] {
  const resolved = repoPath ? path.resolve(repoPath) : null;
  const current = resolved && fs.existsSync(resolved) ? canonicalizeControlRepoPath(resolved) : null;
  return [...new Set([...(current ? [current] : []), ...listRegisteredRepos()])];
}

/** What Kerno receives from this machine, as `har kerno status` reports it. */
export interface HqStatus {
  connection: PortalTargetRecord | null;
  /** `HAR_PORTAL_TOKEN` is set (CI): sends without a stored login. */
  envToken: boolean;
  /**
   * The chosen repositories and their scopes (the `hq` destination's), each
   * with the checkouts on this machine that send at that scope: an entry with a
   * remote covers every checkout of it.
   */
  repositories: (DestinationRepository & { checkouts: string[] })[];
  /** The `hq` destination exists and is enabled. */
  destinationEnabled: boolean;
  /** The local level caps what any destination can get. */
  telemetryLevel: TelemetryLevel;
  /** The installed otel-hook filters by repository; without it Kerno gets no agent telemetry. */
  agentTelemetryScoped: boolean | null;
  /** One informational line (logged out by the upgrade, nothing chosen). */
  hint?: string;
}

export function describeHqStatus(env: NodeJS.ProcessEnv = process.env): HqStatus {
  const { connection } = readPortalConnectionState();
  let destination: ReturnType<typeof hqDestination>;
  try {
    destination = hqDestination(readDestinations(env).destinations);
  } catch {
    destination = undefined;
  }
  const features = detectOtelHookFeatures();
  const hint = hqStatusHint(env);
  const entries = destination?.repositories ?? [];
  const checkouts = hqRepositoryCheckouts(entries);
  return {
    connection,
    envToken: Boolean(env.HAR_PORTAL_TOKEN?.trim()),
    repositories: entries.map((entry, index) => ({ ...entry, checkouts: checkouts[index] })),
    destinationEnabled: destination?.enabled === true,
    telemetryLevel: getTelemetryLevel(),
    agentTelemetryScoped: features ? features.scopes : null,
    ...(hint ? { hint } : {}),
  };
}
