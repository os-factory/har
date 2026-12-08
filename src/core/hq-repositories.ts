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
  upsertRepositories,
  type RepositoryReference,
} from './destination-scopes';
import { readGitRemote, sanitizeGitRemoteUrl } from './git-remote';
import { queueHqBackfill, type HqBackfillOptions, type HqBackfillResult } from './hq-backfill';
import { pruneHqOutbox, purgeHqOutbox } from './hq-outbox';
import { queueFactoryLines } from './ingest-publish';
import { refreshAgentTelemetryRoute } from './otel-hooks';
import {
  addDestination,
  buildHqDestination,
  defaultHqIngestBaseUrl,
  readDestinations,
} from './telemetry-destinations';

/**
 * Which repositories HAR HQ receives, and how much of each: the `repositories`
 * of the `hq` destination (see `destination-scopes.ts`). `har hq connect`
 * asks, `har hq repos add|remove` edits. A repository that is not listed is
 * not sent, including one registered after login.
 *
 * HAR HQ identifies a repository by its remote, and so does the choice: an
 * entry with a `url` covers every checkout of that remote on this machine, at
 * one scope. Adding another checkout keeps the ones already listed and sets
 * the remote's scope for all of them; removing any checkout removes the remote.
 * A checkout without an `origin` is its own entry, matched by path.
 */

/** The `hq` destination: the enabled one first, else the first one. */
export function hqDestination(list: readonly HarDestination[]): HarDestination | undefined {
  const hq = list.filter((destination) => destination.preset === 'hq');
  return hq.find((destination) => destination.enabled) ?? hq[0];
}

/** The repositories HAR HQ receives (every listed entry, `off` included). */
export function listHqRepositories(env: NodeJS.ProcessEnv = process.env): DestinationRepository[] {
  return hqDestination(readDestinations(env).destinations)?.repositories ?? [];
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
}

function toEntry(choice: HqRepositoryChoice): DestinationRepository {
  return {
    ...(choice.reference.path ? { path: choice.reference.path } : {}),
    ...(choice.reference.url ? { url: choice.reference.url } : {}),
    scope: choice.scope,
    ...(choice.scope === 'full' ? { content: choice.content ?? 'none' } : {}),
  };
}

function writeHq(destination: HarDestination, env: NodeJS.ProcessEnv): void {
  addDestination(destination, { replace: true, env });
  // What was queued for a repository no longer sent is deleted, not sent later.
  pruneHqOutbox(env);
  // The hook picks the new scopes up on its next event.
  refreshAgentTelemetryRoute();
}

/**
 * Add or update repositories of the `hq` destination (added, enabled, when
 * missing). Throws when HAR HQ's ingest URL is unknown (not logged in).
 */
export function chooseHqRepositories(
  choices: readonly HqRepositoryChoice[],
  env: NodeJS.ProcessEnv = process.env,
  options: ChooseHqRepositoriesOptions = {},
): HqRepositoriesWrite {
  const existing = hqDestination(readDestinations(env).destinations);
  let base = existing;
  if (!base) {
    const baseUrl = defaultHqIngestBaseUrl(env);
    if (!baseUrl) {
      throw new Error('HAR HQ ingest URL unknown: log in first (har hq connect), or set HAR_HQ_INGEST_URL');
    }
    base = { ...buildHqDestination({ baseUrl }), repositories: [] };
  }
  const entries = choices.map(toEntry);
  const previous = entries.map((entry) =>
    findRepositoryEntry(base, { ...(entry.path ? { repoPath: entry.path } : {}), ...(entry.url ? { repositoryUrl: entry.url } : {}) }),
  );
  const destination = { ...upsertRepositories(base, entries), enabled: true };
  writeHq(destination, env);
  // A repository HAR HQ now receives gets its factory lines (connect, repos add), not only after the next line change.
  for (const entry of entries) {
    if (entry.path && entry.scope !== 'off') queueFactoryLines(entry.path, { env, destinations: [destination] });
  }
  const backfill = options.backfill === false ? undefined : backfillHqRepositories(entries, { env, destinations: [destination] });
  return { destination, created: existing === undefined, entries, previous, ...(backfill ? { backfill } : {}) };
}

/**
 * Replace the repository set after an interactive picker. Unlike
 * chooseHqRepositories(), which merges one choice at a time, this exact
 * replacement prevents a repository deselected in the checkbox from remaining
 * in the destination or being restored from an existing choice.
 */
export function replaceHqRepositories(
  choices: readonly HqRepositoryChoice[],
  env: NodeJS.ProcessEnv = process.env,
  options: ChooseHqRepositoriesOptions = {},
): HqRepositoriesWrite {
  const existing = hqDestination(readDestinations(env).destinations);
  let base = existing;
  if (!base) {
    const baseUrl = defaultHqIngestBaseUrl(env);
    if (!baseUrl) {
      throw new Error('HAR HQ ingest URL unknown: log in first (har hq connect), or set HAR_HQ_INGEST_URL');
    }
    base = { ...buildHqDestination({ baseUrl }), repositories: [] };
  }

  const entries = choices.map(toEntry).filter((entry) => entry.scope !== 'off');
  const previous = entries.map((entry) =>
    findRepositoryEntry(base, { ...(entry.path ? { repoPath: entry.path } : {}), ...(entry.url ? { repositoryUrl: entry.url } : {}) }),
  );
  const destination = { ...base, repositories: entries, enabled: true };
  writeHq(destination, env);
  for (const entry of entries) {
    if (entry.path) queueFactoryLines(entry.path, { env, destinations: [destination] });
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
 * Queue the recent local runs of repositories HAR HQ receives (`off` entries
 * are skipped): what they did before they were chosen, or before this machine
 * logged in, was never queued for it. Never throws.
 */
export function backfillHqRepositories(
  entries: readonly DestinationRepository[] = listHqRepositories(),
  options: HqBackfillOptions & { registered?: readonly string[] } = {},
): HqBackfillResult {
  const total: HqBackfillResult = { factoryRuns: 0, sessions: 0, attempts: 0, queued: [] };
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
      for (const name of result.queued) if (!total.queued.includes(name)) total.queued.push(name);
    }
  } catch {
    // fail-open
  }
  return total;
}

/**
 * Remove repositories from the `hq` destination. Returns the entries removed:
 * a checkout of a remote removes the remote, so every checkout of it stops.
 */
export function removeHqRepositories(
  references: readonly RepositoryReference[],
  env: NodeJS.ProcessEnv = process.env,
): DestinationRepository[] {
  const existing = hqDestination(readDestinations(env).destinations);
  if (!existing) return [];
  const { destination, removed, entries } = removeRepositories(existing, references);
  if (removed > 0) writeHq(destination, env);
  return entries;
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
 * After a login: point the `hq` destination at the logged-in org's ingest URL,
 * and forget the chosen repositories when the login switched org (they were
 * chosen for the previous one). Returns the repositories it forgot.
 */
export function alignHqDestinationAfterLogin(
  options: { switchedOrg: boolean; env?: NodeJS.ProcessEnv },
): DestinationRepository[] {
  const env = options.env ?? process.env;
  // Data queued for the previous org never goes to the new one.
  if (options.switchedOrg) purgeHqOutbox(env);
  const existing = hqDestination(readDestinations(env).destinations);
  if (!existing) return [];
  const baseUrl = defaultHqIngestBaseUrl(env) ?? existing.baseUrl;
  const forgotten = options.switchedOrg ? (existing.repositories ?? []) : [];
  if (baseUrl === existing.baseUrl && forgotten.length === 0) return [];
  writeHq({ ...existing, baseUrl, ...(options.switchedOrg ? { repositories: [] } : {}) }, env);
  return forgotten;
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
}

export interface HqRepositorySelection {
  picked: HqRepositoryCandidate[];
  unselected: HqRepositoryCandidate[];
}

/** Resolve the checkbox answer without trusting preselection state after a toggle. */
export function resolveHqRepositorySelection(
  candidates: readonly HqRepositoryCandidate[],
  selected: readonly string[],
): HqRepositorySelection {
  const chosen = new Set(selected);
  return {
    picked: candidates.filter((candidate) => chosen.has(candidate.path)),
    unselected: candidates.filter((candidate) => !chosen.has(candidate.path)),
  };
}

/**
 * Registered and known repositories, for the login multi-select: the current
 * repository first, then the others; 1.x attachments and existing choices
 * pre-selected.
 */
export function hqRepositoryCandidates(
  currentRepo: string | null,
  options: { env?: NodeJS.ProcessEnv; attachedIn1x?: readonly string[]; registered?: readonly string[] } = {},
): HqRepositoryCandidate[] {
  const env = options.env ?? process.env;
  const destination = hqDestination(readDestinations(env).destinations);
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
    out.push({
      path: repoPath,
      ...(url ? { url } : {}),
      current: isCurrent,
      ...(chosen ? { chosen } : {}),
      attachedIn1x,
      preselected: chosen ? chosen.scope !== 'off' : isCurrent || attachedIn1x,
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
