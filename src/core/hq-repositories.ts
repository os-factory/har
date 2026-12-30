import * as fs from 'fs';
import * as path from 'path';
import type {
  DestinationRepository,
  DestinationRepositoryContent,
  DestinationRepositoryScope,
  HarDestination,
} from '../harness/schema';
import { listRegisteredRepos, readRegisteredRepoPaths } from './control-registry';
import {
  entryCheckoutPaths,
  findRepositoryEntry,
  removeRepositories,
  repositoryKey,
  repositoryRoot,
  resolveRepositoryReference,
  upsertRepositories,
  type RepositoryReference,
} from './destination-scopes';
import { readGitRemote, sanitizeGitRemoteUrl } from './git-remote';
import { queueHqBackfill, type HqBackfillOptions, type HqBackfillResult } from './hq-backfill';
import { pruneHqOutbox } from './hq-outbox';
import { queueFactoryLines } from './ingest-publish';
import { resetIngestReceiver } from './ingest-queue';
import { refreshAgentTelemetryRoute } from './otel-hooks';
import {
  displayPortalTargetLabel,
  getActivePortalConnection,
  getPortalConnection,
  listPortalConnections,
  portalConnectionKey,
  type PortalTargetRecord,
} from './portal-targets';
import {
  addDestination,
  buildHqDestination,
  defaultHqIngestBaseUrl,
  hqConnectionFor,
  readDestinations,
  writeDestinations,
} from './telemetry-destinations';

/**
 * Which repositories Kerno receives, and how much of each: the `repositories`
 * of the `hq` destinations (see `destination-scopes.ts`), one destination per
 * logged-in org (`destination.org`). `har kerno connect` asks, `har kerno repos
 * add|remove|move` edits. A repository that is not listed is not sent,
 * including one registered after login.
 *
 * A repository goes to at most one org: adding it to an org while another org
 * lists it is refused, and `har kerno repos move` moves it.
 *
 * Kerno identifies a repository by its remote, and so does the choice: an
 * entry with a `url` covers every checkout of that remote on this machine, at
 * one scope. Adding another checkout keeps the ones already listed and sets
 * the remote's scope for all of them; removing any checkout removes the remote.
 * A checkout without an `origin` is its own entry, matched by path.
 */

/** Every `hq` destination, in list order. */
export function hqDestinations(list: readonly HarDestination[]): HarDestination[] {
  return list.filter((destination) => destination.preset === 'hq');
}

/** The org key (`<portal>#<org id>`) an `hq` destination sends to; undefined when it is bound to none and several orgs (or none) are logged in. */
export function hqDestinationOrg(destination: HarDestination): string | undefined {
  if (destination.org) return destination.org;
  const connection = hqConnectionFor(destination);
  return connection ? portalConnectionKey(connection) : undefined;
}

/**
 * The `hq` destination of an org: the one bound to it, else one bound to no
 * org that sends with this org's login (the only login), else none. Without
 * `org`: the enabled `hq` destination first, else the first one.
 */
export function hqDestination(list: readonly HarDestination[], org?: string): HarDestination | undefined {
  const hq = hqDestinations(list);
  if (org === undefined) return hq.find((destination) => destination.enabled) ?? hq[0];
  return (
    hq.find((destination) => destination.org === org) ??
    hq.find((destination) => !destination.org && hqDestinationOrg(destination) === org)
  );
}

/** The repositories Kerno receives (every listed entry, `off` included): `org`'s, else every org's. */
export function listHqRepositories(env: NodeJS.ProcessEnv = process.env, org?: string): DestinationRepository[] {
  const list = readDestinations(env).destinations;
  if (org !== undefined) return hqDestination(list, org)?.repositories ?? [];
  return hqDestinations(list).flatMap((destination) => destination.repositories ?? []);
}

/** The `hq` destination that sends a repository (listed above `off`), if any. */
export function hqDestinationOfRepository(
  list: readonly HarDestination[],
  reference: RepositoryReference,
): HarDestination | undefined {
  const lookup = { ...(reference.path ? { repoPath: reference.path } : {}), ...(reference.url ? { repositoryUrl: reference.url } : {}) };
  return hqDestinations(list).find((destination) => {
    const entry = findRepositoryEntry(destination, lookup);
    return entry !== undefined && entry.scope !== 'off';
  });
}

/**
 * The org a repository is sent to when nothing names one (onboarding): the
 * org that already receives it, else the most recent login. Undefined when
 * logged in to no org.
 */
export function defaultHqOrgFor(reference: RepositoryReference, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const owner = hqDestinationOfRepository(readDestinations(env).destinations, reference);
    const ownerOrg = owner ? hqDestinationOrg(owner) : undefined;
    if (ownerOrg && getPortalConnection(ownerOrg)) return ownerOrg;
  } catch {
    // unreadable list: fall back to the login
  }
  const latest = getActivePortalConnection();
  return latest ? portalConnectionKey(latest) : undefined;
}

/** Whether some org receives this repository (listed above `off`). Never throws. */
export function isRepositorySentToHq(repoPath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return hqDestinationOfRepository(readDestinations(env).destinations, resolveRepositoryReference(repoPath)) !== undefined;
  } catch {
    return false;
  }
}

/** The login a repository goes to when nothing names an org (see {@link defaultHqOrgFor}); null when logged in to none. */
export function hqConnectionForRepository(repoPath: string, env: NodeJS.ProcessEnv = process.env): PortalTargetRecord | null {
  let reference: RepositoryReference;
  try {
    reference = resolveRepositoryReference(repoPath);
  } catch {
    reference = { path: path.resolve(repoPath) };
  }
  const org = defaultHqOrgFor(reference, env);
  return org ? getPortalConnection(org) : null;
}

/**
 * The org a command acts on: `ref` (alias, name, slug, org id or key) when
 * given, else the one login. Throws when `ref` names no login, or when several
 * orgs are logged in and none is named. Undefined when no org is logged in.
 */
export function resolveHqOrg(ref?: string): PortalTargetRecord | undefined {
  const logins = listPortalConnections();
  if (ref !== undefined && ref.trim()) {
    const wanted = ref.trim().toLowerCase();
    const exact = logins.find(
      (record) => portalConnectionKey(record).toLowerCase() === wanted || record.workspaceId.toLowerCase() === wanted,
    );
    if (exact) return exact;
    const matches = logins.filter((record) =>
      [record.alias, record.workspaceSlug, record.workspaceName].some((value) => value?.trim().toLowerCase() === wanted),
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(`"${ref}" names ${matches.length} Kerno orgs (${matches.map(displayPortalTargetLabel).join(', ')}): use the org id`);
    }
    throw new Error(
      logins.length === 0
        ? `Not logged in to Kerno org "${ref}": har kerno connect`
        : `Not logged in to Kerno org "${ref}". Logged in: ${logins.map(orgChoiceLabel).join(', ')}`,
    );
  }
  if (logins.length > 1) {
    throw new Error(`Logged in to ${logins.length} Kerno orgs: choose one with --org (${logins.map(orgChoiceLabel).join(', ')})`);
  }
  return logins[0];
}

/** `<alias>` and its label, for messages that list the orgs `--org` accepts. */
export function orgChoiceLabel(record: PortalTargetRecord): string {
  return `${record.alias} (${displayPortalTargetLabel(record)})`;
}

/** A label for the org `key` names: its login's, else the key. */
export function hqOrgLabel(key: string | undefined): string {
  if (!key) return 'no org';
  const connection = getPortalConnection(key);
  return connection ? displayPortalTargetLabel(connection) : key;
}

/** A repository the user picks a scope for. */
export interface HqRepositoryChoice {
  reference: RepositoryReference;
  scope: DestinationRepositoryScope;
  content?: DestinationRepositoryContent;
}

export interface HqRepositoriesWrite {
  destination: HarDestination;
  /** The destination did not exist and was added. */
  created: boolean;
  /** What was chosen, one per choice. */
  entries: DestinationRepository[];
  /** Each choice's entry before the write (same order as `entries`): the remote, when another checkout of it was listed. */
  previous: (DestinationRepository | undefined)[];
  /** What was queued from the repositories' earlier local runs; undefined when the backfill was skipped. */
  backfill?: HqBackfillResult;
}

export interface ChooseHqRepositoriesOptions {
  /** Queue the chosen repositories' recent local runs (default true). */
  backfill?: boolean;
  /**
   * The org (`<portal>#<org id>`) that receives them. Default: the one login;
   * none logged in, the `hq` destination bound to no org (sent once logged in).
   * Several logged in and no org: throws.
   */
  org?: string;
}

/** A repository another org already receives: refused, with the command that moves it. */
export class HqRepositoryConflictError extends Error {
  constructor(
    readonly entry: DestinationRepository,
    readonly owner: string | undefined,
    readonly target: string | undefined,
  ) {
    const targetConnection = target ? getPortalConnection(target) : null;
    super(
      `${entry.url ?? entry.path ?? 'This repository'} already goes to ${hqOrgLabel(owner)}, and a repository goes to one org. ` +
        `To send it to ${targetConnection ? displayPortalTargetLabel(targetConnection) : 'this org'} instead: ` +
        `har kerno repos move ${shellWord(entry.path ?? entry.url ?? '.')}${targetConnection ? ` --org ${targetConnection.alias}` : ''}`,
    );
    this.name = 'HqRepositoryConflictError';
  }
}

function shellWord(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function toEntry(choice: HqRepositoryChoice): DestinationRepository {
  return {
    ...(choice.reference.path ? { path: choice.reference.path } : {}),
    ...(choice.reference.url ? { url: choice.reference.url } : {}),
    scope: choice.scope,
    ...(choice.scope === 'full' ? { content: choice.content ?? 'none' } : {}),
  };
}

function referenceOfEntry(entry: DestinationRepository): { repoPath?: string; repositoryUrl?: string } {
  return { ...(entry.path ? { repoPath: entry.path } : {}), ...(entry.url ? { repositoryUrl: entry.url } : {}) };
}

function writeHq(destination: HarDestination, env: NodeJS.ProcessEnv): void {
  addDestination(destination, { replace: true, env });
  // What was queued for a repository no longer sent is deleted, not sent later.
  pruneHqOutbox(env);
  // The hook picks the new scopes up on its next event.
  refreshAgentTelemetryRoute();
}

/** A destination name no other entry has: `hq` for the first, else `kerno-<alias>`. */
function newHqDestinationName(list: readonly HarDestination[], connection: PortalTargetRecord | null): string {
  const taken = new Set(list.map((destination) => destination.name));
  if (!taken.has('hq')) return 'hq';
  const base = `kerno-${(connection?.alias ?? 'org').replace(/[^A-Za-z0-9._-]+/g, '-')}`.slice(0, 58);
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** The org `options.org` names, else the one login; throws when several are logged in. */
function targetOrg(options: ChooseHqRepositoriesOptions): string | undefined {
  if (options.org) return options.org;
  const logins = listPortalConnections();
  if (logins.length > 1) {
    throw new Error(`Logged in to ${logins.length} Kerno orgs: choose one with --org (${logins.map(orgChoiceLabel).join(', ')})`);
  }
  return logins[0] ? portalConnectionKey(logins[0]) : undefined;
}

/**
 * Add or update repositories of an org's `hq` destination (added, enabled and
 * bound to the org when missing). Throws when Kerno's ingest URL is unknown
 * (not logged in), and {@link HqRepositoryConflictError} when another org
 * already receives one of them (`off` entries in another org are dropped
 * instead: they send nothing).
 */
export function chooseHqRepositories(
  choices: readonly HqRepositoryChoice[],
  env: NodeJS.ProcessEnv = process.env,
  options: ChooseHqRepositoriesOptions = {},
): HqRepositoriesWrite {
  const org = targetOrg(options);
  const connection = org ? getPortalConnection(org) : null;
  const list = readDestinations(env).destinations;
  const existing = org ? hqDestination(list, org) : hqDestination(list);
  const entries = choices.map(toEntry);

  // A repository goes to one org: refuse one another org sends; forget another org's `off` entry.
  const others = hqDestinations(list).filter((destination) => destination.name !== existing?.name);
  const cleared = new Map<string, HarDestination>();
  for (const entry of entries) {
    if (entry.scope === 'off') continue;
    for (const other of others) {
      const current = cleared.get(other.name) ?? other;
      const held = findRepositoryEntry(current, referenceOfEntry(entry));
      if (!held) continue;
      if (held.scope !== 'off') throw new HqRepositoryConflictError(held, hqDestinationOrg(other), org);
      cleared.set(other.name, removeRepositories(current, [{ ...(entry.path ? { path: entry.path } : {}), ...(entry.url ? { url: entry.url } : {}) }]).destination);
    }
  }

  let base = existing;
  if (!base) {
    const baseUrl = defaultHqIngestBaseUrl(env, connection ?? undefined);
    if (!baseUrl) {
      throw new Error('Kerno ingest URL unknown: log in first (har kerno connect), or set HAR_PORTAL_URL or HAR_KERNO_INGEST_URL');
    }
    base = { ...buildHqDestination({ baseUrl, name: newHqDestinationName(list, connection), ...(org ? { org } : {}) }), repositories: [] };
  }
  const previous = entries.map((entry) => findRepositoryEntry(base, referenceOfEntry(entry)));
  const destination = { ...upsertRepositories(base, entries), enabled: true, ...(org ? { org } : {}) };
  for (const other of cleared.values()) addDestination(other, { replace: true, env });
  writeHq(destination, env);
  // A repository Kerno now receives gets its factory lines (connect, repos add), not only after the next line change.
  for (const entry of entries) {
    if (entry.path && entry.scope !== 'off') queueFactoryLines(entry.path, { env, destinations: [destination] });
  }
  const backfill = options.backfill === false ? undefined : backfillHqRepositories(entries, { env, destinations: [destination] });
  return { destination, created: existing === undefined, entries, previous, ...(backfill ? { backfill } : {}) };
}

/**
 * The harnesses of a checkout: its own `.har/`, then the registered harnesses
 * in its subdirectories (`control/.har`) or linked worktrees.
 */
function checkoutHarnessRoots(checkout: string, registered: readonly string[]): string[] {
  const out: string[] = [];
  const add = (dir: string) => {
    if (!out.includes(dir) && fs.existsSync(path.join(dir, '.har'))) out.push(dir);
  };
  add(checkout);
  for (const raw of registered) {
    if (!fs.existsSync(raw)) continue;
    if ((repositoryRoot(raw) ?? path.resolve(raw)) === checkout) add(path.resolve(raw));
  }
  return out;
}

/**
 * Queue the recent local runs of repositories Kerno receives (`off` entries
 * are skipped): what they did before they were chosen, or before this machine
 * logged in, was never queued for it. Never throws.
 */
export function backfillHqRepositories(
  entries: readonly DestinationRepository[] = listHqRepositories(),
  options: HqBackfillOptions & { registered?: readonly string[] } = {},
): HqBackfillResult {
  const total: HqBackfillResult = { factoryRuns: 0, sessions: 0, attempts: 0, gateSkips: 0, queued: [] };
  try {
    const sent = entries.filter((entry) => entry.scope !== 'off');
    if (sent.length === 0) return total;
    const registered = options.registered ?? readRegisteredRepoPaths();
    const done = new Set<string>();
    const checkouts = hqRepositoryCheckouts(sent, { registered });
    for (const checkout of checkouts.flat()) {
      if (done.has(checkout) || !fs.existsSync(checkout)) continue;
      done.add(checkout);
      const result = queueHqBackfill(checkout, checkoutHarnessRoots(checkout, registered), options);
      total.factoryRuns += result.factoryRuns;
      total.sessions += result.sessions;
      total.attempts += result.attempts;
      total.gateSkips += result.gateSkips;
      for (const name of result.queued) if (!total.queued.includes(name)) total.queued.push(name);
    }
  } catch {
    // fail-open
  }
  return total;
}

/**
 * Remove repositories from whichever org receives them (`org`: from that org's
 * destination only). Returns the entries removed: a checkout of a remote
 * removes the remote, so every checkout of it stops.
 */
export function removeHqRepositories(
  references: readonly RepositoryReference[],
  env: NodeJS.ProcessEnv = process.env,
  options: { org?: string } = {},
): DestinationRepository[] {
  const list = readDestinations(env).destinations;
  const targets = options.org !== undefined ? [hqDestination(list, options.org)].filter((d): d is HarDestination => d !== undefined) : hqDestinations(list);
  const removedEntries: DestinationRepository[] = [];
  const changed: HarDestination[] = [];
  for (const existing of targets) {
    const { destination, removed, entries } = removeRepositories(existing, references);
    if (removed === 0) continue;
    removedEntries.push(...entries);
    changed.push(destination);
  }
  changed.forEach((destination, index) => {
    if (index < changed.length - 1) addDestination(destination, { replace: true, env });
    else writeHq(destination, env);
  });
  return removedEntries;
}

export interface HqRepositoriesMove extends HqRepositoriesWrite {
  /** Per reference: the org it left (`<portal>#<org id>`), when another org received it. */
  movedFrom: (string | undefined)[];
}

/**
 * Send repositories to `org` instead of the org that receives them now: each
 * leaves its old org (what was queued for it there is deleted, never sent) and
 * joins `org` at `scope`, else at the scope it had. Throws when a repository
 * is received by no org and no scope is given.
 */
export function moveHqRepositories(
  references: readonly RepositoryReference[],
  org: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { scope?: DestinationRepositoryScope; content?: DestinationRepositoryContent; backfill?: boolean } = {},
): HqRepositoriesMove {
  const list = readDestinations(env).destinations;
  const target = hqDestination(list, org);
  const movedFrom: (string | undefined)[] = [];
  const choices: HqRepositoryChoice[] = [];
  const leaving = new Map<string, HarDestination>();
  for (const reference of references) {
    const lookup = { ...(reference.path ? { repoPath: reference.path } : {}), ...(reference.url ? { repositoryUrl: reference.url } : {}) };
    const own = target ? findRepositoryEntry(target, lookup) : undefined;
    let from: { destination: HarDestination; entry: DestinationRepository } | undefined;
    for (const other of hqDestinations(list)) {
      if (other.name === target?.name) continue;
      const entry = findRepositoryEntry(leaving.get(other.name) ?? other, lookup);
      if (entry) {
        from = { destination: other, entry };
        break;
      }
    }
    if (from) {
      const current = leaving.get(from.destination.name) ?? from.destination;
      leaving.set(from.destination.name, removeRepositories(current, [reference]).destination);
    }
    movedFrom.push(from ? hqDestinationOrg(from.destination) : undefined);
    const was = from?.entry ?? own;
    const scope = options.scope ?? was?.scope;
    if (!scope) {
      throw new Error(`${reference.path ?? reference.url} is not sent to any org yet: give it a scope (--scope usage|outline|full)`);
    }
    const content = options.scope ? options.content : (options.content ?? was?.content);
    choices.push({ reference, scope, ...(content ? { content } : {}) });
  }
  // Leave first: the target then holds the only entry, and the old org's outbox is pruned by the write below.
  for (const destination of leaving.values()) addDestination(destination, { replace: true, env });
  const written = chooseHqRepositories(choices, env, { org, ...(options.backfill === false ? { backfill: false } : {}) });
  return { ...written, movedFrom };
}

/**
 * The checkouts on this machine each entry covers (same order as `entries`):
 * the ones it names, then the registered harnesses (`har control register`,
 * `har env init`) whose `origin` is the entry's remote — they send too, since
 * a remote is matched by URL. Read-only: the registry is not pruned or rewritten.
 */
export function hqRepositoryCheckouts(
  entries: readonly DestinationRepository[],
  options: { registered?: readonly string[] } = {},
): string[][] {
  const keys = new Set(entries.flatMap((entry) => repositoryKey(entry.url) ?? []));
  const byRemote = new Map<string, string[]>();
  if (keys.size > 0) {
    for (const raw of options.registered ?? readRegisteredRepoPaths()) {
      if (!fs.existsSync(raw)) continue;
      const key = repositoryKey(sanitizeGitRemoteUrl(readGitRemote(raw)));
      if (!key || !keys.has(key)) continue;
      const root = repositoryRoot(raw) ?? path.resolve(raw);
      const list = byRemote.get(key) ?? [];
      if (!list.includes(root)) list.push(root);
      byRemote.set(key, list);
    }
  }
  return entries.map((entry) => {
    const out = entryCheckoutPaths(entry);
    const key = repositoryKey(entry.url);
    for (const root of key ? (byRemote.get(key) ?? []) : []) if (!out.includes(root)) out.push(root);
    return out;
  });
}

/**
 * After a login to `org`: point its `hq` destination at that org's ingest URL,
 * binding it to the org. A destination bound to no org is the one the earlier
 * single login used (kept by `har kerno disconnect` for the next login): the
 * first org to log in while no other is logged in takes it. Returns the address
 * it sent to before, when that changed: the caller says so, as it may have been
 * set by hand (`har telemetry destination add --base-url`).
 */
export function alignHqDestinationAfterLogin(options: {
  org: string;
  env?: NodeJS.ProcessEnv;
}): { from?: string; to: string } | undefined {
  const env = options.env ?? process.env;
  const list = readDestinations(env).destinations;
  const others = listPortalConnections().filter((record) => portalConnectionKey(record) !== options.org);
  const existing =
    hqDestinations(list).find((destination) => destination.org === options.org) ??
    (others.length === 0 ? hqDestinations(list).find((destination) => !destination.org) : undefined);
  if (!existing) return undefined;
  const connection = getPortalConnection(options.org);
  const baseUrl = defaultHqIngestBaseUrl(env, connection ?? undefined) ?? existing.baseUrl;
  if (baseUrl === existing.baseUrl && existing.org === options.org) return undefined;
  writeHq({ ...existing, baseUrl, org: options.org }, env);
  if (!baseUrl || baseUrl === existing.baseUrl) return undefined;
  resetIngestReceiver(existing.name, env);
  return { ...(existing.baseUrl ? { from: existing.baseUrl } : {}), to: baseUrl };
}

/**
 * Before a second org logs in: bind the `hq` destinations bound to no org to
 * the one login there is now, so they keep sending to it, not to whichever org
 * logs in next. Returns how many were bound.
 */
export function bindUnboundHqDestinations(org: string, env: NodeJS.ProcessEnv = process.env): number {
  const unbound = hqDestinations(readDestinations(env).destinations).filter((destination) => !destination.org);
  for (const destination of unbound) addDestination({ ...destination, org }, { replace: true, env });
  return unbound.length;
}

/**
 * The org `from` turned out to be `to` (its key was confirmed): its destination
 * now sends to `to`, or, when `to` has one, that one takes its repositories.
 * Returns the destination names, for what is queued under the old one.
 */
export function rebindHqDestination(
  from: string,
  to: string,
  env: NodeJS.ProcessEnv = process.env,
): { from: string; to: string } | undefined {
  const file = readDestinations(env);
  const old = hqDestinations(file.destinations).find((destination) => destination.org === from);
  if (!old) return undefined;
  const target = hqDestinations(file.destinations).find((destination) => destination.org === to);
  if (!target) {
    writeDestinations({ ...file, destinations: file.destinations.map((entry) => (entry === old ? { ...old, org: to } : entry)) }, env);
    return { from: old.name, to: old.name };
  }
  const missing = (old.repositories ?? []).filter((entry) => !findRepositoryEntry(target, referenceOfEntry(entry)));
  const merged = { ...upsertRepositories(target, missing), enabled: target.enabled || old.enabled };
  writeDestinations(
    { ...file, destinations: file.destinations.filter((entry) => entry !== old).map((entry) => (entry === target ? merged : entry)) },
    env,
  );
  return { from: old.name, to: target.name };
}

/** A repository offered at login. */
export interface HqRepositoryCandidate {
  path: string;
  url?: string;
  /** The repository the command runs in. */
  current: boolean;
  /** Its entry, when already chosen. */
  chosen?: DestinationRepository;
  /** Attached to the 1.x connection the upgrade logged out. */
  attachedIn1x: boolean;
  /** Pre-selected: current, attached in 1.x, or already chosen above `off`. */
  preselected: boolean;
  /** Another org receives it (its label): it cannot be chosen for this one, only moved. */
  otherOrg?: string;
}

/**
 * Registered and known repositories, for the login multi-select: the current
 * repository first, then the others; 1.x attachments and existing choices
 * pre-selected.
 */
export function hqRepositoryCandidates(
  currentRepo: string | null,
  options: {
    env?: NodeJS.ProcessEnv;
    attachedIn1x?: readonly string[];
    registered?: readonly string[];
    /** The org choosing (`<portal>#<org id>`): another org's repositories are marked, not offered. */
    org?: string;
  } = {},
): HqRepositoryCandidate[] {
  const env = options.env ?? process.env;
  const list = readDestinations(env).destinations;
  const destination = options.org !== undefined ? hqDestination(list, options.org) : hqDestination(list);
  const others = hqDestinations(list).filter((entry) => entry.name !== destination?.name);
  const attached = new Set((options.attachedIn1x ?? []).map((repo) => path.resolve(repo)));
  const current = currentRepo ? (repositoryRoot(currentRepo) ?? path.resolve(currentRepo)) : null;
  const paths = [
    ...(current ? [current] : []),
    ...(options.registered ?? listRegisteredRepos()),
    ...attached,
    ...(destination?.repositories ?? []).flatMap((entry) => entryCheckoutPaths(entry)),
  ];
  const seen = new Set<string>();
  const out: HqRepositoryCandidate[] = [];
  for (const raw of paths) {
    if (!fs.existsSync(raw)) continue;
    // A harness in a subdirectory, or a linked worktree, is its repository.
    const repoPath = repositoryRoot(raw) ?? path.resolve(raw);
    if (seen.has(repoPath)) continue;
    seen.add(repoPath);
    const url = sanitizeGitRemoteUrl(readGitRemote(repoPath));
    const chosen = destination ? findRepositoryEntry(destination, { repoPath, ...(url ? { repositoryUrl: url } : {}) }) : undefined;
    const isCurrent = repoPath === current;
    const attachedIn1x = attached.has(repoPath) || attached.has(path.resolve(raw));
    const owner = others.find((other) => {
      const held = findRepositoryEntry(other, { repoPath, ...(url ? { repositoryUrl: url } : {}) });
      return held !== undefined && held.scope !== 'off';
    });
    out.push({
      path: repoPath,
      ...(url ? { url } : {}),
      current: isCurrent,
      ...(chosen ? { chosen } : {}),
      attachedIn1x,
      preselected: owner ? false : chosen ? chosen.scope !== 'off' : isCurrent || attachedIn1x,
      ...(owner ? { otherOrg: hqOrgLabel(hqDestinationOrg(owner)) } : {}),
    });
  }
  return out;
}

/**
 * The scope pre-selected at login: what 1.x sent (the outline, plus the text
 * when it forwarded the trajectory), else `usage`.
 */
export function defaultHqScope(
  defaults: { trajectoryForwarding: boolean } | undefined,
): { scope: DestinationRepositoryScope; content: DestinationRepositoryContent } {
  if (!defaults) return { scope: 'usage', content: 'none' };
  return defaults.trajectoryForwarding ? { scope: 'full', content: 'raw' } : { scope: 'outline', content: 'none' };
}
