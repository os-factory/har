import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseBoolean } from '../utils/parse-boolean';
import { canonicalizeControlRepoPath } from './control-repo-path';
import { listRegisteredRepos, setRepoPortalSync } from './control-registry';
import { readTelemetryPreference } from './telemetry-config';
import { markAllRegisteredDirty } from './sync-context';
import { includeInSyncSelection } from './control-sync-selection';
import { loginApiUrl, loginIngestBaseUrl, type LoginAddresses } from './portal-hosts';

/**
 * The CLI's Kerno logins: one per org, as many orgs as the user logs in to
 * (FE-2274). Logging in to another org adds it; it never replaces or touches
 * the others. Each repository goes to at most one org: the `hq` destination
 * bound to that org (`destination.org`, see `hq-repositories.ts`) lists it, and
 * that org's key sends it.
 *
 * Stored in `~/.har/kerno-orgs.json` (mode 0600). The one-login store of
 * earlier CLIs, `~/.har/portal-targets.json` (and the 1.x `credentials.json`
 * before it), is migrated once and then left with no login. An older CLI
 * reading it sees no login and sends nothing to Kerno; it never sees, collapses
 * or deletes the logins kept here.
 */
export interface PortalTargetRecord extends LoginAddresses {
  alias: string;
  /** Stable workspace/org id from the portal login callback. */
  workspaceId: string;
  workspaceName?: string;
  workspaceSlug?: string;
  token: string;
  refreshToken?: string;
  expiresAt?: string;
  /** When a renewal of the expired key last did not work (ISO). */
  renewalFailedAt?: string;
  /** Saved with `--allow-unchecked-key`: nobody confirmed the key, and the org id is made from it. */
  unverified?: true;
  email?: string;
  trajectoryForwarding?: boolean;
  /** Canonical repo paths a 1.x CLI synced to this org (read by the 2.0 logout migration only). */
  attachedRepos?: string[];
  createdAt: string;
  updatedAt?: string;
  lastUsedAt?: string;
}

/** The most recent login and its 1.x attachments, plus every login. */
export interface PortalConnectionState {
  /** The most recently used login (null when logged out of every org). */
  connection: PortalTargetRecord | null;
  /** Canonical repo paths attached to {@link connection} by 1.x. Empty when disconnected. */
  attachedRepos: string[];
  /** Every login, in the order they were made. */
  connections: PortalTargetRecord[];
}

/** On-disk shape of `~/.har/kerno-orgs.json`. */
interface KernoOrgsFile {
  version: 2;
  orgs: PortalTargetRecord[];
}

/** On-disk shape of the earlier one-login `~/.har/portal-targets.json`. */
interface PortalTargetsFile {
  version: 1;
  defaultTarget?: string;
  targets: PortalTargetRecord[];
  repoTargets?: Record<string, string[]>;
}

export interface PortalTargetResolution {
  url: string;
  token: string;
  refreshToken?: string;
  alias?: string;
  workspaceId?: string;
  identityKey: string;
  email?: string;
}

const ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function normalizePortalUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

export function portalTargetIdentityKey(portalUrl: string, workspaceId: string): string {
  return `${normalizePortalUrl(portalUrl)}#${workspaceId}`;
}

/** The stable, non-secret key of a login: `<portal>#<org id>`. */
export function portalConnectionKey(record: Pick<PortalTargetRecord, 'portalUrl' | 'workspaceId'>): string {
  return portalTargetIdentityKey(record.portalUrl, record.workspaceId);
}

/** Prefix of an org id made from an API key the portal never confirmed. */
export const UNCHECKED_ORG_PREFIX = 'key:';

/** A login whose key was never confirmed, so its org is not known (earlier CLIs did not mark it). */
export function isUnverifiedLogin(record: Pick<PortalTargetRecord, 'unverified' | 'workspaceId'>): boolean {
  return record.unverified === true || record.workspaceId.startsWith(UNCHECKED_ORG_PREFIX);
}

/** The earlier one-login store, migrated once, then left empty. */
export function portalTargetsPath(): string {
  if (process.env.HAR_PORTAL_TARGETS_PATH) {
    return path.resolve(process.env.HAR_PORTAL_TARGETS_PATH);
  }
  return path.join(os.homedir(), '.har', 'portal-targets.json');
}

/** The login store: next to {@link portalTargetsPath} unless `HAR_KERNO_ORGS_PATH` says otherwise. */
export function kernoOrgsPath(): string {
  if (process.env.HAR_KERNO_ORGS_PATH) return path.resolve(process.env.HAR_KERNO_ORGS_PATH);
  return path.join(path.dirname(portalTargetsPath()), 'kerno-orgs.json');
}

function isRecord(entry: unknown): entry is PortalTargetRecord {
  const value = entry as Partial<PortalTargetRecord> | null | undefined;
  return (
    typeof value?.alias === 'string' &&
    typeof value?.portalUrl === 'string' &&
    typeof value?.workspaceId === 'string' &&
    typeof value?.token === 'string' &&
    typeof value?.createdAt === 'string'
  );
}

function recencyOf(record: PortalTargetRecord): number {
  const parsed = Date.parse(record.lastUsedAt ?? record.updatedAt ?? record.createdAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Repos whose saved destination list names `alias` (older stores could list several). */
function reposAttachedTo(raw: unknown, alias: string): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const repos: string[] = [];
  for (const [repoPath, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!repoPath) continue;
    const aliases = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
    if (aliases.some((entry) => typeof entry === 'string' && entry.trim().toLowerCase() === alias)) {
      repos.push(repoPath);
    }
  }
  return [...new Set(repos)];
}

/**
 * The login an earlier `portal-targets.json` held: `defaultTarget` when it
 * still exists, else the most recently used one (a 1.x store could hold
 * several; 2.x always wrote one), with its 1.x repo attachments.
 */
export function collapsePortalTargetsFile(raw: unknown): PortalTargetRecord | null {
  const file = (raw ?? {}) as Partial<PortalTargetsFile>;
  const targets = Array.isArray(file.targets) ? file.targets.filter(isRecord) : [];
  if (targets.length === 0) return null;
  const byDefault =
    typeof file.defaultTarget === 'string'
      ? targets.find((entry) => entry.alias === file.defaultTarget)
      : undefined;
  const connection = byDefault ?? [...targets].sort((a, b) => recencyOf(b) - recencyOf(a))[0];
  const attached = reposAttachedTo(file.repoTargets, connection.alias);
  return { ...connection, ...(attached.length > 0 ? { attachedRepos: attached } : {}) };
}

function writeJson0600(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function writeOrgs(orgs: readonly PortalTargetRecord[]): void {
  const file: KernoOrgsFile = { version: 2, orgs: [...orgs] };
  writeJson0600(kernoOrgsPath(), file);
}

/** One record per org: a later duplicate of the same `<portal>#<org>` is dropped. */
function dedupe(records: readonly PortalTargetRecord[]): PortalTargetRecord[] {
  const seen = new Set<string>();
  return records.filter((record) => {
    const key = portalConnectionKey(record);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Move the earlier one-login store into `kerno-orgs.json`, once. Afterwards
 * `portal-targets.json` holds no login and `credentials.json` is gone, so an
 * older CLI sees itself logged out (and sends nothing) instead of reading,
 * collapsing or migrating back a login this store holds.
 */
function migrateToKernoOrgsIfNeeded(): void {
  if (fs.existsSync(kernoOrgsPath())) return;
  const targetsFile = portalTargetsPath();
  const legacyFile = legacyCredentialsPath();
  const hasTargets = fs.existsSync(targetsFile);
  const hasLegacy = fs.existsSync(legacyFile);
  if (!hasTargets && !hasLegacy) return;

  let record: PortalTargetRecord | null = null;
  if (hasTargets) {
    try {
      record = collapsePortalTargetsFile(JSON.parse(fs.readFileSync(targetsFile, 'utf8')));
    } catch {
      record = null;
    }
  } else {
    record = recordFromLegacyCredentials(legacyFile);
  }
  try {
    writeOrgs(record ? [record] : []);
    writeJson0600(targetsFile, { version: 1, targets: [] } satisfies PortalTargetsFile);
    removeLegacyCredentialsFile();
  } catch {
    // Unwritable home: the next run tries again.
  }
}

function readOrgs(): PortalTargetRecord[] {
  migrateToKernoOrgsIfNeeded();
  try {
    const file = kernoOrgsPath();
    if (!fs.existsSync(file)) return [];
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<KernoOrgsFile>;
    return dedupe(Array.isArray(raw.orgs) ? raw.orgs.filter(isRecord) : []);
  } catch {
    return [];
  }
}

/** The most recently used login; on a tie (same millisecond), the one saved last. */
function mostRecent(records: readonly PortalTargetRecord[]): PortalTargetRecord | null {
  let best: PortalTargetRecord | null = null;
  for (const record of records) if (!best || recencyOf(record) >= recencyOf(best)) best = record;
  return best;
}

/** Every Kerno login, in the order they were made. */
export function listPortalConnections(): PortalTargetRecord[] {
  return readOrgs();
}

/** The most recent login, its 1.x attachments, and every login. */
export function readPortalConnectionState(): PortalConnectionState {
  const connections = readOrgs();
  const connection = mostRecent(connections);
  return { connection, attachedRepos: connection?.attachedRepos ?? [], connections };
}

/**
 * The most recently used login, or null. Nothing that sends to Kerno uses this
 * to pick the org: it uses the org its `hq` destination is bound to.
 */
export function getActivePortalConnection(): PortalTargetRecord | null {
  return mostRecent(readOrgs());
}

/** The login whose `<portal>#<org id>` is `key`. */
export function getPortalConnection(key: string): PortalTargetRecord | null {
  return readOrgs().find((record) => portalConnectionKey(record) === key) ?? null;
}

/** The portal's host, as `--org <org>@<host>` names it. */
function portalHostOf(record: PortalTargetRecord): string {
  try {
    return new URL(record.portalUrl).host.toLowerCase();
  } catch {
    return record.portalUrl.toLowerCase();
  }
}

/** What `--org` is compared with, most exact first. The first level that matches decides. */
const ORG_REF_LEVELS: ReadonlyArray<(record: PortalTargetRecord) => Array<string | undefined>> = [
  (record) => [portalConnectionKey(record)],
  (record) => [record.workspaceId],
  (record) => [record.alias],
  (record) => [record.workspaceSlug, record.workspaceName],
];

function matchLogins(ref: string, logins: readonly PortalTargetRecord[]): PortalTargetRecord[] {
  const wanted = ref.trim().toLowerCase();
  if (!wanted) return [];
  for (const level of ORG_REF_LEVELS) {
    const matches = logins.filter((record) => level(record).some((value) => value?.trim().toLowerCase() === wanted));
    if (matches.length > 0) return matches;
  }
  // `<org>@<portal host>`: tried last, as a name may hold an @ itself.
  const at = wanted.lastIndexOf('@');
  if (at <= 0) return [];
  const host = wanted.slice(at + 1);
  return matchLogins(wanted.slice(0, at), logins.filter((record) => portalHostOf(record) === host));
}

/** The `--org` value that names exactly this login: its alias, or its key when another login's org id is that alias. */
export function orgRefOf(record: PortalTargetRecord, logins: readonly PortalTargetRecord[] = readOrgs()): string {
  const key = portalConnectionKey(record);
  const matches = matchLogins(record.alias, logins);
  return matches.length === 1 && portalConnectionKey(matches[0]) === key ? record.alias : key;
}

/**
 * The login `ref` names: its key (`<portal>#<org id>`), else org id, else alias,
 * else slug or name, case ignored, each also as `<ref>@<portal host>`. Null when
 * none does. Throws when the deciding level names several, listing the value that
 * names each.
 */
export function findPortalConnection(ref: string): PortalTargetRecord | null {
  const logins = readOrgs();
  const matches = matchLogins(ref, logins);
  if (matches.length > 1) {
    const choices = matches.map((record) => `--org ${orgRefOf(record, logins)} (${displayPortalTargetLabel(record)})`);
    throw new Error(`"${ref}" names ${matches.length} Kerno orgs. Use one of: ${choices.join(', ')}`);
  }
  return matches[0] ?? null;
}

export function listAttachedRepos(): string[] {
  return readPortalConnectionState().attachedRepos;
}

export function resolveWorkspaceId(input: {
  workspaceId?: string;
  workspace?: string;
  workspaceSlug?: string;
  alias?: string;
}): string {
  if (input.workspaceId?.trim()) return input.workspaceId.trim();
  if (input.workspaceSlug?.trim()) return `slug:${input.workspaceSlug.trim()}`;
  if (input.workspace?.trim()) return `slug:${input.workspace.trim()}`;
  if (input.alias?.trim()) return `manual:${input.alias.trim()}`;
  return 'legacy:default';
}

/** Short name of a login, unique among the logins (`--org` accepts it). */
function deriveTargetAlias(
  input: {
    portalUrl: string;
    workspace?: string;
    workspaceSlug?: string;
    workspaceName?: string;
  },
  taken: ReadonlySet<string>,
): string {
  const base =
    sanitizeAlias(input.workspaceSlug ?? input.workspace ?? '') ||
    sanitizeAlias(input.workspaceName ?? '') ||
    sanitizeAlias(new URL(input.portalUrl).hostname.replace(/\./g, '-')) ||
    'default';
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base.slice(0, 60)}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function sanitizeAlias(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!normalized || !ALIAS_PATTERN.test(normalized)) return '';
  return normalized;
}

export function recordToPortalTarget(record: PortalTargetRecord): PortalTargetResolution {
  return {
    url: normalizePortalUrl(record.portalUrl),
    token: record.token,
    refreshToken: record.refreshToken,
    alias: record.alias,
    workspaceId: record.workspaceId,
    identityKey: portalConnectionKey(record),
    email: record.email,
  };
}

export function redactPortalTargetRecord(record: PortalTargetRecord): Record<string, unknown> {
  return {
    alias: record.alias,
    key: portalConnectionKey(record),
    portalUrl: normalizePortalUrl(record.portalUrl),
    apiBaseUrl: loginApiUrl(record) ?? null,
    ingestBaseUrl: loginIngestBaseUrl(record),
    workspaceId: record.workspaceId,
    workspaceName: record.workspaceName,
    workspaceSlug: record.workspaceSlug,
    email: record.email,
    trajectoryForwarding: record.trajectoryForwarding === true,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastUsedAt: record.lastUsedAt,
    hasRefreshToken: Boolean(record.refreshToken),
    expiresAt: record.expiresAt,
    verified: !isUnverifiedLogin(record),
  };
}

export interface ConnectPortalResult {
  record: PortalTargetRecord;
  /** No login to this org existed before (false: a same-org login, tokens refreshed). */
  added: boolean;
}

/**
 * Save a login. Logging in to an org already saved refreshes its tokens and
 * keeps the rest; logging in to another org adds it next to the others.
 */
export function connectPortal(input: LoginAddresses & {
  workspaceId?: string;
  workspace?: string;
  workspaceSlug?: string;
  workspaceName?: string;
  token: string;
  refreshToken?: string;
  expiresAt?: string;
  email?: string;
  trajectoryForwarding?: boolean;
  unverified?: boolean;
}): ConnectPortalResult {
  const orgs = readOrgs();
  const workspaceId = resolveWorkspaceId(input);
  const portalUrl = normalizePortalUrl(input.portalUrl);
  const key = portalTargetIdentityKey(portalUrl, workspaceId);
  // The same key on the same portal is the same org, whatever id it was saved
  // under: a key connected before the CLI asked the portal for its org is stored as `key:<hash>`.
  const index = orgs.findIndex(
    (record) =>
      portalConnectionKey(record) === key || (record.token === input.token && record.portalUrl === portalUrl),
  );
  const previous = index >= 0 ? orgs[index] : null;

  const now = new Date().toISOString();
  const taken = new Set(orgs.filter((_, at) => at !== index).map((record) => record.alias));
  const record: PortalTargetRecord = {
    alias: previous?.alias ?? deriveTargetAlias(input, taken),
    portalUrl,
    ...(input.apiBaseUrl ? { apiBaseUrl: input.apiBaseUrl, apiBaseSource: input.apiBaseSource } : {}),
    ...(input.ingestBaseUrl ? { ingestBaseUrl: input.ingestBaseUrl } : {}),
    workspaceId,
    workspaceName: input.workspaceName ?? input.workspace,
    workspaceSlug: input.workspaceSlug ?? input.workspace,
    token: input.token,
    refreshToken: input.refreshToken,
    expiresAt: input.expiresAt,
    ...(input.unverified ? { unverified: true as const } : {}),
    email: input.email,
    trajectoryForwarding: input.trajectoryForwarding ?? previous?.trajectoryForwarding ?? false,
    ...(previous?.attachedRepos?.length ? { attachedRepos: previous.attachedRepos } : {}),
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    lastUsedAt: now,
  };

  const next = [...orgs];
  if (index >= 0) next[index] = record;
  else next.push(record);
  writeOrgs(next);
  markAllRegisteredDirty();
  return { record, added: index < 0 };
}

/** Mark a login as just used, so it is the most recent one (what a command with no org acts on). */
export function touchPortalConnection(identityKey: string): void {
  const orgs = readOrgs();
  const index = orgs.findIndex((record) => portalConnectionKey(record) === identityKey);
  if (index < 0) return;
  orgs[index] = { ...orgs[index], lastUsedAt: new Date().toISOString() };
  writeOrgs(orgs);
}

/** Save the org's display name (as the portal's whoami gives it) on the login `identityKey` names. */
export function setPortalConnectionName(identityKey: string, workspaceName: string): PortalTargetRecord | null {
  const orgs = readOrgs();
  const index = orgs.findIndex((record) => portalConnectionKey(record) === identityKey);
  if (index < 0) return null;
  if (orgs[index].workspaceName === workspaceName) return orgs[index];
  orgs[index] = { ...orgs[index], workspaceName, updatedAt: new Date().toISOString() };
  writeOrgs(orgs);
  return orgs[index];
}

/**
 * Give the login `identityKey` names the org its portal says it has. When that
 * org is logged in already, the two become one: the login already there stays,
 * and takes this key only when its own has expired with no way to renew it.
 */
export function identifyPortalConnection(
  identityKey: string,
  org: { workspaceId: string; workspaceName?: string },
): PortalTargetRecord | null {
  const orgs = readOrgs();
  const current = orgs.find((record) => portalConnectionKey(record) === identityKey);
  if (!current) return null;
  const newKey = portalTargetIdentityKey(current.portalUrl, org.workspaceId);
  const same = orgs.find((record) => record !== current && portalConnectionKey(record) === newKey);
  const updatedAt = new Date().toISOString();
  let next: PortalTargetRecord;
  if (same) {
    const expired = !same.refreshToken && same.expiresAt !== undefined && Date.parse(same.expiresAt) <= Date.now();
    const attachedRepos = [...new Set([...(same.attachedRepos ?? []), ...(current.attachedRepos ?? [])])];
    next = {
      ...same,
      ...(expired ? { token: current.token, expiresAt: undefined, updatedAt } : {}),
      ...(attachedRepos.length > 0 ? { attachedRepos } : {}),
    };
  } else {
    next = { ...current, workspaceId: org.workspaceId, workspaceName: org.workspaceName ?? current.workspaceName, unverified: undefined, updatedAt };
  }
  writeOrgs(orgs.filter((record) => record !== (same ? current : undefined)).map((record) => (record === (same ?? current) ? next : record)));
  return next;
}

/** Save the addresses of the login `identityKey` names (none: the known API, or a guess). */
export function setPortalConnectionApi(
  identityKey: string,
  { apiBaseUrl, apiBaseSource, ingestBaseUrl }: Omit<LoginAddresses, 'portalUrl'>,
): PortalTargetRecord | null {
  const orgs = readOrgs();
  const index = orgs.findIndex((record) => portalConnectionKey(record) === identityKey);
  if (index < 0) return null;
  const current = orgs[index];
  if (current.apiBaseUrl === apiBaseUrl && current.apiBaseSource === apiBaseSource && current.ingestBaseUrl === ingestBaseUrl) {
    return current;
  }
  orgs[index] = { ...current, apiBaseUrl, apiBaseSource, ingestBaseUrl, updatedAt: new Date().toISOString() };
  writeOrgs(orgs);
  return orgs[index];
}

/**
 * Persist a rotated ingest token for the login `identityKey` names. Ignored
 * when that login is gone, so a refresh that lands after a logout cannot bring
 * it back or overwrite another org's credential.
 */
export function updatePortalTargetTokens(
  identityKey: string,
  tokens: { token: string; refreshToken?: string; expiresAt?: string },
): PortalTargetRecord | null {
  const orgs = readOrgs();
  const index = orgs.findIndex((record) => portalConnectionKey(record) === identityKey);
  if (index < 0) return null;
  const current = orgs[index];
  const next: PortalTargetRecord = {
    ...current,
    token: tokens.token,
    refreshToken: tokens.refreshToken ?? current.refreshToken,
    expiresAt: tokens.expiresAt ?? current.expiresAt,
    renewalFailedAt: undefined,
    // Renewing is not using: the login used last stays the one commands default to.
    lastUsedAt: current.lastUsedAt ?? current.updatedAt ?? current.createdAt,
    updatedAt: new Date().toISOString(),
  };
  orgs[index] = next;
  writeOrgs(orgs);
  return next;
}

/** Remember when renewing the login last failed, so not every command tries again. */
export function markRenewalFailed(identityKey: string, at: string): void {
  writeOrgs(readOrgs().map((record) => (portalConnectionKey(record) === identityKey ? { ...record, renewalFailedAt: at } : record)));
}

/** Renewed this long before it expires, so a send never starts with a key about to lapse. */
const RENEW_BEFORE_EXPIRY_MS = 5 * 60_000;

/** A browser login whose key has expired (or is about to) and that holds a refresh token to renew it. */
export function portalLoginNeedsRenewal(record: PortalTargetRecord, now = Date.now()): boolean {
  if (!record.refreshToken || !record.expiresAt) return false;
  const expires = Date.parse(record.expiresAt);
  return Number.isFinite(expires) && expires - RENEW_BEFORE_EXPIRY_MS <= now;
}

/**
 * Remove the login `identityKey` names, or every login when it is undefined.
 * The other logins are untouched. Returns the logins removed.
 */
export function disconnectPortal(identityKey?: string): PortalTargetRecord[] {
  const orgs = readOrgs();
  const removed =
    identityKey === undefined ? orgs : orgs.filter((record) => portalConnectionKey(record) === identityKey);
  if (removed.length === 0) return [];
  writeOrgs(orgs.filter((record) => !removed.includes(record)));
  removeLegacyCredentialsFile();
  markAllRegisteredDirty();
  return removed;
}

function orgIndex(orgs: readonly PortalTargetRecord[], identityKey?: string): number {
  if (identityKey !== undefined) return orgs.findIndex((record) => portalConnectionKey(record) === identityKey);
  const latest = mostRecent(orgs);
  return latest ? orgs.indexOf(latest) : -1;
}

/**
 * Attach a repo (1.x sync) to a login: `identityKey`'s, else the most recent.
 * Throws when there is no such login.
 */
export function attachRepoToPortal(repoPath: string, identityKey?: string): PortalTargetRecord {
  const orgs = readOrgs();
  const index = orgIndex(orgs, identityKey);
  if (index < 0) throw new Error('No Kerno connection — run har kerno connect first.');
  const canonical = canonicalizeControlRepoPath(repoPath);
  const attached = orgs[index].attachedRepos ?? [];
  if (!attached.includes(canonical)) {
    orgs[index] = { ...orgs[index], attachedRepos: [...attached, canonical] };
    writeOrgs(orgs);
  }
  // An attached repo outside a saved sync selection would never reach the workspace.
  includeInSyncSelection(canonical);
  // Attaching is the explicit ask to send this repo to Kerno: a local-only
  // opt-out left from an earlier `register --no-portal` would otherwise keep
  // it attached yet silently unsynced.
  setRepoPortalSync(canonical, true);
  return orgs[index];
}

export function displayPortalTargetLabel(record: PortalTargetRecord): string {
  let host = record.portalUrl;
  try {
    host = new URL(record.portalUrl).host;
  } catch {
    host = record.portalUrl;
  }
  const workspace =
    record.workspaceName ||
    record.workspaceSlug ||
    (record.workspaceId.startsWith('legacy:') ||
    record.workspaceId.startsWith('manual:') ||
    record.workspaceId.startsWith('slug:')
      ? undefined
      : record.workspaceId);
  return workspace ? `${workspace} @ ${host}` : host;
}

function envPortalTarget(): PortalTargetResolution | null {
  if (!process.env.HAR_PORTAL_URL || !process.env.HAR_PORTAL_TOKEN) return null;
  const url = normalizePortalUrl(process.env.HAR_PORTAL_URL);
  return { url, token: process.env.HAR_PORTAL_TOKEN, identityKey: url };
}

/**
 * The org a run sends to. `HAR_PORTAL_URL` + `HAR_PORTAL_TOKEN` override the
 * saved logins for that run (one org per run). With a `repoPath`, only a login
 * the repo is attached to applies; without one, the most recent login.
 */
export function resolvePortalTarget(repoPath?: string): PortalTargetResolution | null {
  const env = envPortalTarget();
  if (env) return env;

  const orgs = readOrgs();
  if (repoPath) {
    const canonical = canonicalizeControlRepoPath(repoPath);
    const owner = orgs.find((record) => (record.attachedRepos ?? []).includes(canonical));
    return owner ? recordToPortalTarget(owner) : null;
  }
  const latest = mostRecent(orgs);
  return latest ? recordToPortalTarget(latest) : null;
}

/**
 * True while `target` is still a login this CLI may send with. A target taken
 * from a saved login goes stale once the user logs out of that org; every
 * portal request checks this so an in-flight sync stops instead of sending
 * with a login that was removed.
 */
export function isPortalTargetActive(target: PortalTargetResolution): boolean {
  if (!target.alias) {
    const env = envPortalTarget();
    return env !== null && env.identityKey === target.identityKey;
  }
  return getPortalConnection(target.identityKey) !== null;
}

function trajectoryEnvOverride(): boolean | null {
  return parseBoolean(process.env.HAR_PORTAL_TRAJECTORY) ?? null;
}

export function isPortalTrajectoryEnabledForTarget(target?: PortalTargetResolution): boolean {
  const override = trajectoryEnvOverride();
  if (override !== null) return override;
  if (!target?.alias) return readTelemetryPreference().portalTrajectory === true;
  return getPortalConnection(target.identityKey)?.trajectoryForwarding === true;
}

/** Turn trajectory forwarding on/off for a login (`identityKey`'s, else the most recent). Throws without one. */
export function writePortalConnectionTrajectoryPreference(enabled: boolean, identityKey?: string): PortalTargetRecord {
  const orgs = readOrgs();
  const index = orgIndex(orgs, identityKey);
  if (index < 0) throw new Error('No Kerno connection — run har kerno connect first.');
  orgs[index] = { ...orgs[index], trajectoryForwarding: enabled, updatedAt: new Date().toISOString() };
  writeOrgs(orgs);
  return orgs[index];
}

function legacyCredentialsPath(): string {
  if (process.env.HAR_CREDENTIALS_PATH) {
    return path.resolve(process.env.HAR_CREDENTIALS_PATH);
  }
  return path.join(os.homedir(), '.har', 'credentials.json');
}

function removeLegacyCredentialsFile(): void {
  try {
    fs.unlinkSync(legacyCredentialsPath());
  } catch {
    // missing file is fine
  }
}

/** The login a 1.x `~/.har/credentials.json` held, attached to every registered repo (1.x synced them all). */
function recordFromLegacyCredentials(legacyFile: string): PortalTargetRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8')) as {
      portalUrl?: string;
      token?: string;
      workspace?: string;
      email?: string;
      refreshToken?: string;
      expiresAt?: string;
      workspaceId?: string;
      targetAlias?: string;
    };
    if (!parsed.portalUrl || !parsed.token) return null;

    const workspaceId = resolveWorkspaceId({
      workspaceId: parsed.workspaceId,
      workspace: parsed.workspace,
      alias: parsed.targetAlias,
    });
    const alias =
      parsed.targetAlias && sanitizeAlias(parsed.targetAlias)
        ? sanitizeAlias(parsed.targetAlias)
        : deriveTargetAlias({ portalUrl: parsed.portalUrl, workspace: parsed.workspace }, new Set());
    const attached = listRegisteredRepos();
    return {
      alias,
      portalUrl: normalizePortalUrl(parsed.portalUrl),
      workspaceId,
      workspaceSlug: parsed.workspace,
      workspaceName: parsed.workspace,
      token: parsed.token,
      refreshToken: parsed.refreshToken,
      expiresAt: parsed.expiresAt,
      email: parsed.email,
      trajectoryForwarding: readTelemetryPreference().portalTrajectory === true,
      ...(attached.length > 0 ? { attachedRepos: attached } : {}),
      createdAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/** One-time migration of the earlier stores (`portal-targets.json`, 1.x `credentials.json`) into `kerno-orgs.json`. */
export function migrateLegacyCredentialsIfNeeded(): void {
  migrateToKernoOrgsIfNeeded();
}
