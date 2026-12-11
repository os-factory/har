/**
 * Data behind `har tui`: every HAR project on this
 * machine, their slots, run history, work units, and the agents' cost from
 * Mission Control. Reads only — like `har env status`, nothing here writes a
 * run record or rewrites the repo registry.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import { getManifestPath, resolveHarnessRoot } from '../harness/manifest';
import type { AgentSlotStatus, EnvironmentStatus, RunRecord, WorkUnitRecord } from '../harness/schema';
import { getControlApiUrl } from './control-config';
import { canonicalizeControlRepoPath, resolveMainWorkingTree } from './control-repo-path';
import { readRegisteredRepoPaths } from './control-registry';
import { listRuns } from './runs';
import { collectEnvironmentStatus, repoLabel } from './slot-status';
import { withStatusSnapshot } from './status-snapshot';
import { listWorkAttempts, listWorkUnits } from './work-units';

/** Run records kept per project: enough for the Runs tab and a 16-run health strip per stage. */
export const DASHBOARD_RUNS_LIMIT = 200;
/** Runs per stage in the Health tab's strip. */
export const HEALTH_WINDOW = 16;

export interface DashboardWorkUnit {
  workUnitId: string;
  title?: string;
  sourceUrl?: string;
  outcome?: 'completed' | 'abandoned';
  updatedAt: string;
  attempts: number;
}

/** One project as the dashboard shows it. `error` is set when its status could not be read. */
export interface DashboardProject {
  repoPath: string;
  label: string;
  collectedAt: string;
  status?: EnvironmentStatus;
  runs: RunRecord[];
  workUnits: DashboardWorkUnit[];
  error?: string;
}

/** What the dashboard shows: the whole computer, one HAR project, or the projects under a folder. */
export type DashboardScope =
  | { kind: 'all' }
  | { kind: 'project'; repoPath: string }
  | { kind: 'folder'; dir: string };

/** A folder with a HAR harness (`.har/manifest.json`); the file is not parsed, so any version counts. */
export function isHarProject(dir: string): boolean {
  try {
    return fs.statSync(getManifestPath(dir)).isFile();
  } catch {
    return false;
  }
}

/** `~/x` → `/home/me/x`, then absolute. */
export function expandHome(input: string, home: string = os.homedir()): string {
  const trimmed = input.trim();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/')) return path.join(home, trimmed.slice(2));
  return path.resolve(trimmed);
}

/**
 * What a folder the user names shows: the HAR project it is in (its own
 * harness or the nearest one above it, inside the same git checkout), else
 * every project under it.
 */
export function scopeForPath(input: string): DashboardScope | { error: string } {
  const dir = expandHome(input);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dir);
  } catch {
    return { error: `No such folder: ${dir}` };
  }
  if (!stat.isDirectory()) return { error: `Not a folder: ${dir}` };
  const top = resolveMainWorkingTree(dir);
  for (let cur = dir; ; cur = path.dirname(cur)) {
    if (isHarProject(cur)) return { kind: 'project', repoPath: cur };
    // Stop at the checkout root: a folder outside any project is a folder, not the project above it.
    if (!top || cur === top || cur === path.dirname(cur)) break;
  }
  return { kind: 'folder', dir };
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', 'vendor', '__pycache__']);

/**
 * HAR projects under `dir` (itself included), breadth first, at most
 * `maxDepth` folders down and `limit` projects. Hidden folders and
 * dependency folders are skipped; nested harnesses (`repo/docs`) are found.
 */
export function findHarProjects(dir: string, options: { maxDepth?: number; limit?: number } = {}): string[] {
  const maxDepth = options.maxDepth ?? 4;
  const limit = options.limit ?? 100;
  const found: string[] = [];
  let level = [path.resolve(dir)];
  for (let depth = 0; depth <= maxDepth && level.length && found.length < limit; depth++) {
    const next: string[] = [];
    for (const cur of level) {
      if (isHarProject(cur)) {
        found.push(cur);
        if (found.length >= limit) break;
      }
      if (depth === maxDepth) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        next.push(path.join(cur, entry.name));
      }
    }
    level = next;
  }
  return found;
}

/** Whether `repoPath` is `dir` or inside it. */
export function isUnder(repoPath: string, dir: string): boolean {
  const rel = path.relative(dir, repoPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The repos the dashboard lists: `first` (opened or found in a folder) then every registered one. */
export function dashboardRepoPaths(first: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const repo of [...first, ...readRegisteredRepoPaths()]) {
    let key: string;
    try {
      key = canonicalizeControlRepoPath(repo);
    } catch {
      key = path.resolve(repo);
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function workUnitsOf(harnessRoot: string): DashboardWorkUnit[] {
  const attempts = new Map<string, number>();
  for (const attempt of listWorkAttempts(harnessRoot)) {
    attempts.set(attempt.workUnitId, (attempts.get(attempt.workUnitId) ?? 0) + 1);
  }
  return listWorkUnits(harnessRoot).map((unit: WorkUnitRecord) => ({
    workUnitId: unit.workUnitId,
    title: unit.title,
    sourceUrl: unit.sourceUrl,
    outcome: unit.outcome?.decision,
    updatedAt: unit.updatedAt,
    attempts: attempts.get(unit.workUnitId) ?? 0,
  }));
}

const subdirs = new Map<string, string>();

/** `docs` for a harness in `<checkout>/docs`, '' at the checkout root; asked of git once per path. */
function harnessSubdir(harnessRoot: string): string {
  let sub = subdirs.get(harnessRoot);
  if (sub === undefined) {
    const top = resolveMainWorkingTree(harnessRoot);
    const rel = top ? path.relative(top, harnessRoot) : '';
    sub = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : '';
    subdirs.set(harnessRoot, sub);
  }
  return sub;
}

/** Read one project. Never throws: a project that cannot be read comes back with `error`. */
export function collectDashboardProject(repoPath: string, now: Date = new Date()): DashboardProject {
  const project: DashboardProject = {
    repoPath,
    label: path.basename(repoPath),
    collectedAt: now.toISOString(),
    runs: [],
    workUnits: [],
  };
  try {
    project.status = withStatusSnapshot(() => collectEnvironmentStatus(repoPath));
    // One repo can hold several harnesses (`os-factory/har`, `os-factory/har/docs`).
    const sub = harnessSubdir(project.status.harnessRoot);
    project.label = sub ? `${repoLabel(project.status)}/${sub}` : repoLabel(project.status);
  } catch (err) {
    project.error = (err instanceof Error ? err.message : String(err)).split('\n')[0];
    return project;
  }
  // Runs and work units are extras: a project whose records cannot be read still shows its slots.
  try {
    project.runs = listRuns(repoPath, { limit: DASHBOARD_RUNS_LIMIT });
  } catch {
    /* keep [] */
  }
  try {
    project.workUnits = workUnitsOf(resolveHarnessRoot(repoPath));
  } catch {
    /* keep [] */
  }
  return project;
}

// ---- Mission Control usage (OTel cost) -----------------------------------

export const DashboardUsageRowSchema = z
  .object({
    repoPath: z.string(),
    sessionKey: z.string().nullish(),
    agentId: z.number().int().nullish(),
    agentTool: z.string().nullish(),
    workUnitId: z.string().nullish(),
    attemptId: z.string().nullish(),
    tokensTotal: z.number().default(0),
    costUsd: z.number().nullish(),
    lastSeenAt: z.string(),
  })
  .passthrough();

export type DashboardUsageRow = z.infer<typeof DashboardUsageRowSchema>;

const UsageResponseSchema = z.object({
  usage: z.array(DashboardUsageRowSchema).default([]),
  unassigned: z.array(DashboardUsageRowSchema).default([]),
});

export interface DashboardUsage {
  /** Usage attributed to a slot (agentId set). */
  rows: DashboardUsageRow[];
  /** Usage with no slot binding (agents run in the main checkout). */
  unassigned: DashboardUsageRow[];
  fetchedAt: string;
  /** Why there is no usage: Mission Control not running, an unexpected answer. */
  error?: string;
}

/** Cost and tokens from Mission Control's `/api/usage` (`har control up`). Never throws. */
export async function fetchDashboardUsage(
  apiUrl: string = getControlApiUrl(),
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<DashboardUsage> {
  const fetchedAt = now.toISOString();
  try {
    const response = await fetchImpl(`${apiUrl}/api/usage`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) {
      return { rows: [], unassigned: [], fetchedAt, error: `Mission Control answered ${response.status}` };
    }
    const parsed = UsageResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      return { rows: [], unassigned: [], fetchedAt, error: 'Mission Control sent usage in an unknown shape' };
    }
    return { rows: parsed.data.usage, unassigned: parsed.data.unassigned, fetchedAt };
  } catch {
    return { rows: [], unassigned: [], fetchedAt, error: `Mission Control is not reachable at ${apiUrl} (har control up)` };
  }
}

export interface UsageTotals {
  costUsd: number;
  tokens: number;
  sessions: number;
  /** Some sessions have tokens but no price: the cost reads low. */
  unpriced: boolean;
  lastSeenAt?: string;
}

export function usageTotals(rows: readonly DashboardUsageRow[]): UsageTotals {
  const totals: UsageTotals = { costUsd: 0, tokens: 0, sessions: rows.length, unpriced: false };
  for (const row of rows) {
    totals.costUsd += row.costUsd ?? 0;
    totals.tokens += row.tokensTotal;
    if (row.costUsd == null && row.tokensTotal > 0) totals.unpriced = true;
    if (!totals.lastSeenAt || row.lastSeenAt > totals.lastSeenAt) totals.lastSeenAt = row.lastSeenAt;
  }
  return totals;
}

/** Totals per key, highest cost first. Rows whose key is undefined are left out. */
export function usageBy(
  rows: readonly DashboardUsageRow[],
  key: (row: DashboardUsageRow) => string | undefined,
): Array<{ key: string; totals: UsageTotals }> {
  const groups = new Map<string, DashboardUsageRow[]>();
  for (const row of rows) {
    const k = key(row);
    if (k === undefined) continue;
    const list = groups.get(k);
    if (list) list.push(row);
    else groups.set(k, [row]);
  }
  return [...groups.entries()]
    .map(([k, list]) => ({ key: k, totals: usageTotals(list) }))
    .sort((a, b) => b.totals.costUsd - a.totals.costUsd || a.key.localeCompare(b.key));
}

const samePath = (a: string, b: string) => path.resolve(a) === path.resolve(b);

/** Every usage row (slot-bound and unassigned) of one project. */
export function projectUsage(usage: DashboardUsage | undefined, repoPath: string): DashboardUsageRow[] {
  if (!usage) return [];
  return [...usage.rows, ...usage.unassigned].filter((row) => samePath(row.repoPath, repoPath));
}

/**
 * Usage of a slot's current session: its attempt when it has one, else every
 * session that ran in the slot since it was launched.
 */
export function slotUsage(usage: DashboardUsage | undefined, repoPath: string, slot: AgentSlotStatus): DashboardUsageRow[] {
  if (!usage || !slot.active) return [];
  return usage.rows.filter((row) => {
    if (!samePath(row.repoPath, repoPath) || row.agentId !== slot.agentId) return false;
    if (slot.attemptId) return row.attemptId === slot.attemptId;
    return !slot.sessionCreatedAt || row.lastSeenAt >= slot.sessionCreatedAt;
  });
}

// ---- pipeline health -------------------------------------------------------

export interface StageHealth {
  stageId: string;
  /** Most recent first, at most HEALTH_WINDOW. */
  recent: RunRecord['status'][];
  passRate?: number;
  medianMs?: number;
  /** Pass/fail flips in the window: a stage that keeps flipping is flaky. */
  flips: number;
  lastAt: string;
}

/** Per stage: the last HEALTH_WINDOW finished runs (runs come most recent first, as listRuns returns them), pass rate, median duration and flips. */
export function stageHealth(runs: readonly RunRecord[], window: number = HEALTH_WINDOW): StageHealth[] {
  const byStage = new Map<string, RunRecord[]>();
  for (const run of runs) {
    if (!run.finishedAt) continue;
    const list = byStage.get(run.stageId);
    if (!list) byStage.set(run.stageId, [run]);
    else if (list.length < window) list.push(run);
  }
  return [...byStage.entries()]
    .map(([stageId, list]) => {
      const sorted = [...list].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      const judged = sorted.filter((r) => r.status === 'pass' || r.status === 'fail' || r.status === 'error');
      const durations = sorted.map((r) => r.durationMs).filter((d): d is number => d !== undefined).sort((a, b) => a - b);
      let flips = 0;
      for (let i = 1; i < judged.length; i++) {
        if ((judged[i].status === 'pass') !== (judged[i - 1].status === 'pass')) flips++;
      }
      return {
        stageId,
        recent: sorted.map((r) => r.status),
        passRate: judged.length ? judged.filter((r) => r.status === 'pass').length / judged.length : undefined,
        medianMs: durations.length ? durations[Math.floor((durations.length - 1) / 2)] : undefined,
        flips,
        lastAt: sorted[0].startedAt,
      };
    })
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}
