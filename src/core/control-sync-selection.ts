import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { canonicalizeControlRepoPath } from './control-repo-path';

interface SyncSelection {
  repos: string[];
}

function getSelectionPath(): string {
  if (process.env.HAR_CONTROL_SYNC_SELECTION_PATH) {
    return path.resolve(process.env.HAR_CONTROL_SYNC_SELECTION_PATH);
  }
  return path.join(os.homedir(), '.har', 'sync-selection.json');
}

/** Persisted sync selection, or null when the user has never chosen one. */
export function readSyncSelection(): string[] | null {
  const selectionPath = getSelectionPath();
  try {
    if (!fs.existsSync(selectionPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(selectionPath, 'utf8')) as SyncSelection;
    if (!Array.isArray(parsed.repos)) return null;
    return parsed.repos.map((repoPath) => canonicalizeControlRepoPath(repoPath));
  } catch {
    return null;
  }
}

export function writeSyncSelection(repos: string[]): void {
  const selectionPath = getSelectionPath();
  const canonical = Array.from(new Set(repos.map((repoPath) => canonicalizeControlRepoPath(repoPath))));
  fs.mkdirSync(path.dirname(selectionPath), { recursive: true });
  fs.writeFileSync(selectionPath, JSON.stringify({ repos: canonical }, null, 2) + '\n');
}

/**
 * Add a repo the user just named (`har control register`, `har onboard` when
 * Mission Control is opted into, `har kerno connect`) to a saved selection. A
 * saved selection lists what to sync, so a repo registered after it was saved
 * would otherwise never sync — not even its slots at `har env launch`. Returns
 * whether the selection changed; with no saved selection every repo already
 * syncs.
 */
export function includeInSyncSelection(repoPath: string): boolean {
  const stored = readSyncSelection();
  const canonical = canonicalizeControlRepoPath(repoPath);
  if (stored === null || stored.includes(canonical)) return false;
  writeSyncSelection([...stored, canonical]);
  return true;
}

interface UnselectedSyncNotices {
  /** Canonical paths of the selection these notices were recorded against. */
  selection: string[];
  /** Repos already told about for that selection. */
  repos: string[];
}

function getNoticePath(): string {
  if (process.env.HAR_CONTROL_SYNC_NOTICE_PATH) {
    return path.resolve(process.env.HAR_CONTROL_SYNC_NOTICE_PATH);
  }
  // Follow the selection file so a redirected selection (tests, custom home)
  // does not leave notices in the real ~/.har.
  return path.join(path.dirname(getSelectionPath()), 'sync-skip-notices.json');
}

function samePathSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedRight = [...right].sort();
  return [...left].sort().every((repo, index) => repo === sortedRight[index]);
}

function readUnselectedSyncNotices(selection: string[]): string[] {
  const noticePath = getNoticePath();
  try {
    if (!fs.existsSync(noticePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(noticePath, 'utf8')) as Partial<UnselectedSyncNotices>;
    if (!Array.isArray(parsed.selection) || !Array.isArray(parsed.repos)) return [];
    const recorded = parsed.selection
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => canonicalizeControlRepoPath(entry));
    if (!samePathSet(recorded, selection)) return [];
    return parsed.repos
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => canonicalizeControlRepoPath(entry));
  } catch {
    return [];
  }
}

/**
 * Whether an automatic sync should say that `repoPath` is outside the saved
 * selection. True only the first time for the current selection, so later
 * commands stay quiet. A changed selection says it again, once.
 */
export function claimUnselectedSyncNotice(repoPath: string): boolean {
  const canonical = canonicalizeControlRepoPath(repoPath);
  const selection = readSyncSelection() ?? [];
  const told = readUnselectedSyncNotices(selection);
  if (told.includes(canonical)) return false;
  const noticePath = getNoticePath();
  const next: UnselectedSyncNotices = { selection, repos: [...told, canonical] };
  fs.mkdirSync(path.dirname(noticePath), { recursive: true });
  fs.writeFileSync(noticePath, JSON.stringify(next, null, 2) + '\n');
  return true;
}

export function getSyncSelectionPath(): string {
  return getSelectionPath();
}

export interface SyncSelectionResolution {
  /** CLI should open the interactive checkbox with `promptDefaults` pre-checked. */
  needsPrompt: boolean;
  promptDefaults: string[];
  /** Repos to sync directly when `needsPrompt` is false. */
  toSync: string[];
}

/**
 * Decide what `har control sync` should push, given the repos discovered this
 * run and the persisted selection. Pure — the CLI owns the actual prompt and
 * persistence; persisting only ever follows a completed prompt.
 *
 * - First run, interactive → prompt (all discovered pre-checked).
 * - First run, non-TTY → sync all discovered (no persist).
 * - Stored selection, a new repo appeared, interactive → re-prompt (stored + new
 *   pre-checked).
 * - Stored selection otherwise (or non-TTY) → sync the stored set silently.
 * - `--select` (forceSelect), interactive → always prompt (current selection
 *   pre-checked); non-TTY → sync stored/all without prompting.
 */
export function resolveSyncSelection(input: {
  discovered: string[];
  stored: string[] | null;
  forceSelect: boolean;
  isTTY: boolean;
}): SyncSelectionResolution {
  const { discovered, stored, forceSelect, isTTY } = input;
  const discoveredSet = new Set(discovered);
  const effectiveStored = stored ? stored.filter((repo) => discoveredSet.has(repo)) : null;

  if (forceSelect) {
    if (isTTY) {
      const defaults = effectiveStored && effectiveStored.length > 0 ? effectiveStored : discovered;
      return { needsPrompt: true, promptDefaults: defaults, toSync: [] };
    }
    return { needsPrompt: false, promptDefaults: [], toSync: effectiveStored ?? discovered };
  }

  if (effectiveStored === null) {
    if (isTTY) {
      return { needsPrompt: true, promptDefaults: discovered, toSync: [] };
    }
    return { needsPrompt: false, promptDefaults: [], toSync: discovered };
  }

  const newRepos = discovered.filter((repo) => !(stored ?? []).includes(repo));
  if (newRepos.length > 0 && isTTY) {
    return { needsPrompt: true, promptDefaults: [...effectiveStored, ...newRepos], toSync: [] };
  }

  return { needsPrompt: false, promptDefaults: [], toSync: effectiveStored };
}
