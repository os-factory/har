/**
 * What each dashboard tab shows, as plain rows and cells. No React and no Ink
 * here, so the views are tested without a terminal; the Ink components only
 * lay these out and handle keys.
 */
import * as path from 'path';
import {
  type DashboardProject,
  type DashboardScope,
  isUnder,
  type DashboardUsage,
  type DashboardUsageRow,
  HEALTH_WINDOW,
  projectUsage,
  slotUsage,
  stageHealth,
  usageBy,
  usageTotals,
} from '../../core/dashboard';
import { slotBase, slotLocation } from '../../core/slot-status';
import type { AgentSlotStatus, RunRecord } from '../../harness/schema';

export type Tone = 'normal' | 'dim' | 'green' | 'red' | 'cyan' | 'yellow' | 'magenta' | 'blue';

export interface Cell {
  text: string;
  tone?: Tone;
}

export interface Column {
  title: string;
  /** Takes the width left over, and is cut first when the terminal is too narrow. */
  flex?: boolean;
  align?: 'right';
}

/** What a row points at: Enter opens it, actions act on it. */
export type RowRef =
  | { kind: 'project'; repoPath: string }
  | { kind: 'slot'; repoPath: string; agentId: number }
  | { kind: 'run'; repoPath: string; runId: string }
  | { kind: 'work'; repoPath: string; workUnitId: string }
  | { kind: 'none' };

export interface TableRow {
  key: string;
  cells: Cell[];
  ref: RowRef;
}

export interface TableView {
  title: string;
  columns: Column[];
  rows: TableRow[];
  /** Shown above the table: totals, or why a tab is empty. */
  summary?: Cell[];
}

export interface DetailLine {
  label?: string;
  cells: Cell[];
}

export interface DetailView {
  title: string;
  lines: DetailLine[];
}

export interface DashboardData {
  /** Repo paths in display order: the repo the dashboard was opened in first. */
  order: string[];
  projects: ReadonlyMap<string, DashboardProject>;
  usage?: DashboardUsage;
}

export const TABS = [
  { id: 'now', label: 'Now' },
  { id: 'projects', label: 'Projects' },
  { id: 'slots', label: 'Slots' },
  { id: 'work', label: 'Work' },
  { id: 'runs', label: 'Runs' },
  { id: 'health', label: 'Health' },
  { id: 'cost', label: 'Cost' },
] as const;

export type TabId = (typeof TABS)[number]['id'];

/** Tabs that need one project; with the scope on all projects they use the first one. */
export const PROJECT_TABS: ReadonlySet<TabId> = new Set(['slots', 'health']);

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const BAR_WIDTH = 12;

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

const since = (iso: string | undefined, now: number) => (iso ? formatElapsed(now - Date.parse(iso)) : '');

/** Gradle's `<=====------>`. */
export function progressBar(done: number, total: number): string {
  const filled = total > 0 ? Math.min(BAR_WIDTH, Math.round((done / total) * BAR_WIDTH)) : 0;
  return `<${'='.repeat(filled)}${'-'.repeat(BAR_WIDTH - filled)}>`;
}

export function formatCost(usd: number | undefined, unpriced = false): string {
  if (usd === undefined) return '';
  const text = usd >= 100 ? `$${usd.toFixed(0)}` : `$${usd.toFixed(2)}`;
  return unpriced ? `${text}+` : text;
}

export function formatTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

function costOf(rows: DashboardUsageRow[]): string {
  if (!rows.length) return '';
  const t = usageTotals(rows);
  return formatCost(t.costUsd, t.unpriced);
}

const statusTone = (status: RunRecord['status'] | undefined): Tone =>
  status === 'pass' ? 'green' : status === 'fail' || status === 'error' ? 'red' : 'dim';

const statusMark = (status: RunRecord['status'] | undefined): string =>
  status === 'pass' ? '✓' : status === 'fail' || status === 'error' ? '✗' : status === 'skipped' ? '-' : '·';

/** A slot's state cell and the detail next to it (stage progress, last verify, error). */
export function slotState(slot: AgentSlotStatus, now: number, tick: number): { state: Cell; detail: Cell } {
  if (slot.running) {
    const { stageId, startedAt, step, done, total } = slot.running;
    const progress = done !== undefined && total !== undefined ? `${progressBar(done, total)} ${done}/${total}` : undefined;
    return {
      state: { text: `${SPINNER[tick % SPINNER.length]} ${stageId}`, tone: 'cyan' },
      detail: { text: [progress, step, formatElapsed(now - Date.parse(startedAt))].filter(Boolean).join(' '), tone: 'cyan' },
    };
  }
  if (!slot.active) return { state: { text: '· free', tone: 'dim' }, detail: { text: '' } };
  const state = slot.sessionStatus ?? 'active';
  if (slot.lastError) {
    return { state: { text: `✗ ${state}`, tone: 'red' }, detail: { text: slot.lastError.trim().split('\n')[0], tone: 'red' } };
  }
  const detail = slot.lastVerifyStatus ? `verify ${slot.lastVerifyStatus}` : 'not verified';
  if (state === 'failed' || slot.lastVerifyStatus === 'fail' || slot.lastVerifyStatus === 'error') {
    return { state: { text: `✗ ${state}`, tone: 'red' }, detail: { text: detail, tone: 'red' } };
  }
  if (slot.lastVerifyStatus === 'pass') return { state: { text: `✓ ${state}`, tone: 'green' }, detail: { text: detail, tone: 'green' } };
  return { state: { text: `● ${state}` }, detail: { text: detail, tone: 'dim' } };
}

/** `dirty`, `↑2`, `stale`: what a slot holds that is not on its base yet. */
function gitCell(slot: AgentSlotStatus): Cell {
  const parts = [
    slot.ahead ? `↑${slot.ahead}` : undefined,
    slot.dirty ? 'dirty' : undefined,
    slot.stale ? 'stale' : undefined,
    slot.detachedHead ? 'detached' : undefined,
  ].filter(Boolean);
  return { text: parts.join(' '), tone: slot.dirty || slot.stale || slot.detachedHead ? 'yellow' : 'normal' };
}

/** Repo paths the scope covers, in display order. */
export function reposInScope(data: DashboardData, scope: DashboardScope): string[] {
  if (scope.kind === 'project') return [scope.repoPath];
  if (scope.kind === 'folder') return data.order.filter((repo) => isUnder(repo, scope.dir));
  return data.order;
}

function projectsInScope(data: DashboardData, scope: DashboardScope): DashboardProject[] {
  return reposInScope(data, scope)
    .map((repo) => data.projects.get(repo))
    .filter((p): p is DashboardProject => Boolean(p));
}

/** The project a single-project tab shows: the scoped one, else the first in scope. */
export function focusProject(data: DashboardData, scope: DashboardScope): string | undefined {
  return reposInScope(data, scope)[0];
}

/** `all projects`, `os-factory/har`, `~/Documents/kerno/`. */
export function scopeLabel(data: DashboardData, scope: DashboardScope, home?: string): string {
  if (scope.kind === 'all') return 'all projects';
  if (scope.kind === 'project') return data.projects.get(scope.repoPath)?.label ?? path.basename(scope.repoPath);
  const dir = home && isUnder(scope.dir, home) ? `~${scope.dir.slice(home.length)}` : scope.dir;
  return `${dir}/`;
}

function usageInScope(data: DashboardData, scope: DashboardScope): DashboardUsageRow[] {
  const usage = data.usage;
  if (!usage) return [];
  const all = [...usage.rows, ...usage.unassigned];
  if (scope.kind === 'all') return all;
  const repos = reposInScope(data, scope);
  return all.filter((row) => repos.some((repo) => path.resolve(repo) === path.resolve(row.repoPath)));
}

function slotCounts(project: DashboardProject): { running: number; active: number; free: number } {
  const slots = project.status?.slots ?? [];
  const running = slots.filter((s) => s.running).length;
  const free = slots.filter((s) => !s.running && !s.active).length;
  return { running, active: slots.length - running - free, free };
}

// ---- tabs ------------------------------------------------------------------

function nowView(data: DashboardData, scope: DashboardScope, now: number, tick: number): TableView {
  const rows: Array<TableRow & { rank: number; at: string }> = [];
  for (const project of projectsInScope(data, scope)) {
    for (const slot of project.status?.slots ?? []) {
      if (!slot.active && !slot.running) continue;
      const { state, detail } = slotState(slot, now, tick);
      rows.push({
        key: `${project.repoPath}#${slot.agentId}`,
        rank: slot.running ? 0 : 1,
        at: slot.running?.startedAt ?? slot.lastRunAt ?? slot.sessionCreatedAt ?? '',
        ref: { kind: 'slot', repoPath: project.repoPath, agentId: slot.agentId },
        cells: [
          { text: project.label, tone: 'blue' },
          { text: `#${slot.agentId}` },
          state,
          detail,
          { text: slot.branch ?? '', tone: 'magenta' },
          gitCell(slot),
          { text: slot.workUnitId ?? '' },
          { text: costOf(slotUsage(data.usage, project.repoPath, slot)) },
          { text: since(slot.sessionCreatedAt, now), tone: 'dim' },
        ],
      });
    }
  }
  rows.sort((a, b) => a.rank - b.rank || b.at.localeCompare(a.at));
  return {
    title: 'Now',
    columns: [
      { title: 'PROJECT' },
      { title: 'SLOT' },
      { title: 'STATE' },
      { title: 'DETAIL', flex: true },
      { title: 'BRANCH', flex: true },
      { title: 'GIT' },
      { title: 'WORK' },
      { title: 'COST', align: 'right' },
      { title: 'AGE', align: 'right' },
    ],
    rows,
    summary: rows.length ? undefined : [{ text: 'No slot is in use here. Open a project and press n to launch one.', tone: 'dim' }],
  };
}

function projectsView(data: DashboardData, scope: DashboardScope, now: number): TableView {
  const repos = scope.kind === 'project' ? data.order : reposInScope(data, scope);
  const rows = repos.map((repoPath): TableRow => {
    const project = data.projects.get(repoPath);
    const ref: RowRef = { kind: 'project', repoPath };
    if (!project) {
      return { key: repoPath, ref, cells: [{ text: path.basename(repoPath), tone: 'dim' }, { text: 'loading…', tone: 'dim' }] };
    }
    if (project.error) {
      return { key: repoPath, ref, cells: [{ text: project.label, tone: 'red' }, { text: project.error, tone: 'red' }] };
    }
    const c = slotCounts(project);
    return {
      key: repoPath,
      ref,
      cells: [
        { text: project.label, tone: 'blue' },
        { text: repoPath, tone: 'dim' },
        { text: c.running ? String(c.running) : '', tone: 'cyan' },
        { text: c.active ? String(c.active) : '' },
        { text: String(c.free), tone: 'dim' },
        { text: costOf(projectUsage(data.usage, repoPath)) },
        { text: project.runs[0] ? `${since(project.runs[0].startedAt, now)} ago` : '', tone: 'dim' },
      ],
    };
  });
  return {
    title: 'Projects',
    columns: [
      { title: 'PROJECT' },
      { title: 'PATH', flex: true },
      { title: 'RUNNING', align: 'right' },
      { title: 'ACTIVE', align: 'right' },
      { title: 'FREE', align: 'right' },
      { title: 'COST', align: 'right' },
      { title: 'LAST RUN', align: 'right' },
    ],
    rows,
    summary:
      scope.kind === 'folder' && !rows.length
        ? [{ text: `No HAR project found under ${scope.dir} (yet: the folder is still being scanned).`, tone: 'dim' }]
        : undefined,
  };
}

function slotsView(data: DashboardData, scope: DashboardScope, now: number, tick: number): TableView {
  const repoPath = focusProject(data, scope);
  const project = repoPath ? data.projects.get(repoPath) : undefined;
  const rows = (project?.status?.slots ?? []).map((slot): TableRow => {
    const { state, detail } = slotState(slot, now, tick);
    const base = slot.active ? slotBase(slot) : undefined;
    return {
      key: String(slot.agentId),
      ref: { kind: 'slot', repoPath: project!.repoPath, agentId: slot.agentId },
      cells: [
        { text: String(slot.agentId) },
        state,
        detail,
        { text: slot.active ? slotLocation(slot) : '', tone: slot.mode === 'root' ? 'yellow' : 'blue' },
        { text: slot.branch ? `${slot.branch}${base ? ` ← ${base}` : ''}` : '', tone: 'magenta' },
        gitCell(slot),
        { text: slot.workUnitId ?? '' },
        { text: costOf(slotUsage(data.usage, project!.repoPath, slot)) },
        { text: Object.values(slot.previewUrls ?? {})[0] ?? '', tone: 'dim' },
      ],
    };
  });
  return {
    title: `Slots(${project?.label ?? '—'})`,
    columns: [
      { title: 'ID', align: 'right' },
      { title: 'STATE' },
      { title: 'DETAIL', flex: true },
      { title: 'WHERE' },
      { title: 'BRANCH', flex: true },
      { title: 'GIT' },
      { title: 'WORK' },
      { title: 'COST', align: 'right' },
      { title: 'PREVIEW' },
    ],
    rows,
    summary: project?.error ? [{ text: project.error, tone: 'red' }] : undefined,
  };
}

function workView(data: DashboardData, scope: DashboardScope, now: number): TableView {
  const rows: Array<TableRow & { at: string }> = [];
  for (const project of projectsInScope(data, scope)) {
    const usage = projectUsage(data.usage, project.repoPath);
    for (const unit of project.workUnits) {
      const slot = project.status?.slots.find((s) => s.active && s.workUnitId === unit.workUnitId);
      const outcome = unit.outcome ?? (slot ? 'in progress' : 'open');
      rows.push({
        key: `${project.repoPath}:${unit.workUnitId}`,
        at: unit.updatedAt,
        ref: { kind: 'work', repoPath: project.repoPath, workUnitId: unit.workUnitId },
        cells: [
          { text: unit.workUnitId, tone: 'magenta' },
          { text: unit.title ?? '' },
          { text: project.label, tone: 'blue' },
          { text: slot ? `#${slot.agentId}` : '' },
          { text: outcome, tone: outcome === 'completed' ? 'green' : outcome === 'abandoned' ? 'dim' : outcome === 'in progress' ? 'cyan' : 'normal' },
          { text: String(unit.attempts), tone: 'dim' },
          { text: costOf(usage.filter((u) => u.workUnitId === unit.workUnitId)) },
          { text: `${since(unit.updatedAt, now)} ago`, tone: 'dim' },
        ],
      });
    }
  }
  rows.sort((a, b) => b.at.localeCompare(a.at));
  return {
    title: 'Work',
    columns: [
      { title: 'WORK' },
      { title: 'TITLE', flex: true },
      { title: 'PROJECT' },
      { title: 'SLOT' },
      { title: 'STATE' },
      { title: 'ATTEMPTS', align: 'right' },
      { title: 'COST', align: 'right' },
      { title: 'UPDATED', align: 'right' },
    ],
    rows,
    summary: rows.length ? undefined : [{ text: 'No work units. Bind one at launch with --work-id.', tone: 'dim' }],
  };
}

function runsView(data: DashboardData, scope: DashboardScope, now: number): TableView {
  const runs: Array<{ project: DashboardProject; run: RunRecord }> = [];
  for (const project of projectsInScope(data, scope)) for (const run of project.runs) runs.push({ project, run });
  runs.sort((a, b) => b.run.startedAt.localeCompare(a.run.startedAt));
  const rows = runs.slice(0, 500).map(({ project, run }): TableRow => {
    const status = run.finishedAt ? run.status : undefined;
    return {
      key: run.runId,
      ref: { kind: 'run', repoPath: project.repoPath, runId: run.runId },
      cells: [
        { text: `${since(run.startedAt, now)} ago`, tone: 'dim' },
        { text: project.label, tone: 'blue' },
        { text: run.line ? `${run.stageId} (${run.line.lineId}/${run.line.stationId})` : run.stageId },
        { text: run.agentId !== undefined ? `#${run.agentId}` : '' },
        status ? { text: `${statusMark(status)} ${status}`, tone: statusTone(status) } : { text: '… running', tone: 'cyan' },
        { text: run.durationMs !== undefined ? formatElapsed(run.durationMs) : '' },
        { text: run.workUnitId ?? '' },
        { text: run.trigger, tone: 'dim' },
      ],
    };
  });
  return {
    title: 'Runs',
    columns: [
      { title: 'WHEN', align: 'right' },
      { title: 'PROJECT' },
      { title: 'STAGE', flex: true },
      { title: 'SLOT' },
      { title: 'STATUS' },
      { title: 'TOOK', align: 'right' },
      { title: 'WORK' },
      { title: 'BY' },
    ],
    rows,
  };
}

function healthView(data: DashboardData, scope: DashboardScope, now: number): TableView {
  const repoPath = focusProject(data, scope);
  const project = repoPath ? data.projects.get(repoPath) : undefined;
  const rows = stageHealth(project?.runs ?? []).map((h): TableRow => ({
    key: h.stageId,
    ref: { kind: 'none' },
    cells: [
      { text: h.stageId },
      { text: h.recent.map(statusMark).join('').padEnd(HEALTH_WINDOW, ' ') },
      {
        text: h.passRate === undefined ? '' : `${Math.round(h.passRate * 100)}%`,
        tone: h.passRate === undefined ? 'dim' : h.passRate >= 0.9 ? 'green' : h.passRate >= 0.6 ? 'yellow' : 'red',
      },
      { text: h.medianMs !== undefined ? formatElapsed(h.medianMs) : '' },
      { text: h.flips >= 3 ? `flaky (${h.flips} flips)` : '', tone: 'yellow' },
      { text: `${since(h.lastAt, now)} ago`, tone: 'dim' },
    ],
  }));
  return {
    title: `Health(${project?.label ?? '—'})`,
    columns: [
      { title: 'STAGE', flex: true },
      { title: `LAST ${HEALTH_WINDOW} (newest first)` },
      { title: 'PASS', align: 'right' },
      { title: 'MEDIAN', align: 'right' },
      { title: 'FLAKY' },
      { title: 'LAST RUN', align: 'right' },
    ],
    rows,
  };
}

function costView(data: DashboardData, scope: DashboardScope, now: number): TableView {
  const usage = data.usage;
  if (!usage) return { title: 'Cost', columns: [], rows: [], summary: [{ text: 'Loading usage from Mission Control…', tone: 'dim' }] };
  if (usage.error) return { title: 'Cost', columns: [], rows: [], summary: [{ text: usage.error, tone: 'yellow' }] };
  const one = scope.kind === 'project' ? scope.repoPath : undefined;
  const all = usageInScope(data, scope);
  const total = usageTotals(all);
  const label = (repo: string) => data.projects.get(repo)?.label ?? path.basename(repo);
  const summary: Cell[] = [
    { text: formatCost(total.costUsd, total.unpriced), tone: 'green' },
    { text: ` · ${formatTokens(total.tokens)} tokens · ${total.sessions} sessions` },
    ...usageBy(all, (r) => r.agentTool ?? undefined).map((g) => ({ text: ` · ${g.key} ${formatCost(g.totals.costUsd)}`, tone: 'dim' as Tone })),
  ];
  // Several projects: one row per project. One project: one row per slot session and the main checkout.
  const groups = one
    ? usageBy(all, (r) => (r.agentId != null ? `#${r.agentId}${r.workUnitId ? ` ${r.workUnitId}` : ''}` : 'main checkout'))
    : usageBy(all, (r) => r.repoPath);
  const rows = groups.map(({ key, totals }): TableRow => ({
    key,
    ref: one ? { kind: 'none' } : { kind: 'project', repoPath: key },
    cells: [
      { text: one ? key : label(key), tone: 'blue' },
      { text: formatCost(totals.costUsd, totals.unpriced), tone: 'green' },
      { text: formatTokens(totals.tokens) },
      { text: String(totals.sessions) },
      { text: totals.lastSeenAt ? `${since(totals.lastSeenAt, now)} ago` : '', tone: 'dim' },
    ],
  }));
  return {
    title: one ? `Cost(${label(one)})` : 'Cost',
    columns: [
      { title: one ? 'SLOT / WORK' : 'PROJECT', flex: true },
      { title: 'COST', align: 'right' },
      { title: 'TOKENS', align: 'right' },
      { title: 'SESSIONS', align: 'right' },
      { title: 'LAST SEEN', align: 'right' },
    ],
    rows,
    summary,
  };
}

export function buildView(tab: TabId, data: DashboardData, scope: DashboardScope, now: number, tick: number): TableView {
  switch (tab) {
    case 'now':
      return nowView(data, scope, now, tick);
    case 'projects':
      return projectsView(data, scope, now);
    case 'slots':
      return slotsView(data, scope, now, tick);
    case 'work':
      return workView(data, scope, now);
    case 'runs':
      return runsView(data, scope, now);
    case 'health':
      return healthView(data, scope, now);
    case 'cost':
      return costView(data, scope, now);
  }
}

/** Keep rows whose cells contain every word of the filter (case ignored). */
export function filterRows(rows: TableRow[], filter: string): TableRow[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  return rows.filter((row) => {
    const hay = row.cells.map((c) => c.text).join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

// ---- describe (Enter) ------------------------------------------------------

const line = (label: string, text: string, tone?: Tone): DetailLine => ({ label, cells: [{ text, tone }] });

export function describeSlot(data: DashboardData, repoPath: string, agentId: number, now: number, tick: number): DetailView | undefined {
  const project = data.projects.get(repoPath);
  const slot = project?.status?.slots.find((s) => s.agentId === agentId);
  if (!project || !slot) return undefined;
  const { state, detail } = slotState(slot, now, tick);
  const lines: DetailLine[] = [
    { label: 'State', cells: [state, { text: '  ' }, detail] },
    line('Where', slot.active ? slotLocation(slot) : 'free'),
  ];
  if (slot.workDir) lines.push(line('Work dir', slot.workDir));
  if (slot.branch) lines.push(line('Branch', `${slot.branch}${slotBase(slot) ? ` (from ${slotBase(slot)})` : ''}`, 'magenta'));
  const git = gitCell(slot);
  if (git.text) lines.push({ label: 'Git', cells: [git] });
  if (slot.workUnitId) {
    const unit = project.workUnits.find((w) => w.workUnitId === slot.workUnitId);
    lines.push(line('Work unit', [slot.workUnitId, unit?.title, unit?.sourceUrl].filter(Boolean).join('  ')));
  }
  if (slot.purpose) lines.push(line('Purpose', slot.purpose));
  for (const [name, url] of Object.entries(slot.previewUrls ?? {})) lines.push(line(`Preview ${name}`, url, 'cyan'));
  if (slot.sessionCreatedAt) lines.push(line('Launched', `${since(slot.sessionCreatedAt, now)} ago`));
  if (slot.lastRunAt) lines.push(line('Last run', `${since(slot.lastRunAt, now)} ago`));
  if (slot.resumeHint) lines.push(line('Resume', slot.resumeHint, 'yellow'));
  if (slot.pm2Issue) lines.push(line('PM2', slot.pm2Issue, 'yellow'));

  const usage = slotUsage(data.usage, repoPath, slot);
  if (usage.length) {
    const t = usageTotals(usage);
    lines.push(line('Cost', `${formatCost(t.costUsd, t.unpriced)} · ${formatTokens(t.tokens)} tokens · ${t.sessions} sessions`, 'green'));
    for (const g of usageBy(usage, (r) => r.agentTool ?? undefined)) {
      lines.push(line(`  ${g.key}`, `${formatCost(g.totals.costUsd, g.totals.unpriced)} · ${formatTokens(g.totals.tokens)}`));
    }
  } else if (data.usage?.error) {
    lines.push(line('Cost', data.usage.error, 'dim'));
  }

  const runs = project.runs.filter((r) => r.agentId === agentId).slice(0, 8);
  if (runs.length) {
    lines.push({ cells: [{ text: '' }] }, { cells: [{ text: 'Recent runs', tone: 'dim' }] });
    for (const run of runs) {
      const status = run.finishedAt ? run.status : undefined;
      lines.push({
        label: `  ${since(run.startedAt, now)} ago`,
        cells: [
          status ? { text: `${statusMark(status)} ${run.stageId}`, tone: statusTone(status) } : { text: `… ${run.stageId}`, tone: 'cyan' },
          { text: run.durationMs !== undefined ? `  ${formatElapsed(run.durationMs)}` : '', tone: 'dim' },
        ],
      });
    }
  }
  return { title: `Slot ${project.label}#${agentId}`, lines };
}

export function describeRun(data: DashboardData, repoPath: string, runId: string, now: number): DetailView | undefined {
  const project = data.projects.get(repoPath);
  const run = project?.runs.find((r) => r.runId === runId);
  if (!project || !run) return undefined;
  const status = run.finishedAt ? run.status : undefined;
  const lines: DetailLine[] = [
    { label: 'Status', cells: [status ? { text: `${statusMark(status)} ${status}`, tone: statusTone(status) } : { text: '… running', tone: 'cyan' }] },
    line('Stage', run.stageId),
    line('Started', `${run.startedAt} (${since(run.startedAt, now)} ago)`),
  ];
  if (run.durationMs !== undefined) lines.push(line('Took', formatElapsed(run.durationMs)));
  if (run.agentId !== undefined) lines.push(line('Slot', `#${run.agentId}`));
  if (run.workUnitId) lines.push(line('Work unit', run.workUnitId));
  if (run.line) lines.push(line('Line', `${run.line.lineId} / ${run.line.stationId}`));
  if (run.command) lines.push(line('Command', run.command, 'dim'));
  if (run.workDir) lines.push(line('Work dir', run.workDir, 'dim'));
  lines.push(line('Trigger', run.trigger), line('Run id', run.runId, 'dim'));
  // A verify run's result carries one entry per stage it ran: `{ name, pass, ms, skipped? }`.
  const stages = (run.result as { stages?: unknown } | undefined)?.stages;
  if (Array.isArray(stages) && stages.length) {
    lines.push({ cells: [{ text: '' }] }, { cells: [{ text: 'Stages', tone: 'dim' }] });
    for (const s of stages as Array<{ name?: unknown; pass?: unknown; skipped?: unknown; ms?: unknown }>) {
      const st: RunRecord['status'] = s.skipped === true ? 'skipped' : s.pass === true ? 'pass' : s.pass === false ? 'fail' : 'unknown';
      lines.push({
        label: `  ${String(s.name ?? '?')}`,
        cells: [
          { text: `${statusMark(st)} ${st}`, tone: statusTone(st) },
          { text: typeof s.ms === 'number' ? `  ${formatElapsed(s.ms)}` : '', tone: 'dim' },
        ],
      });
    }
  }
  if (run.result?.error) lines.push(line('Error', run.result.error.split('\n')[0], 'red'));
  return { title: `Run ${run.stageId}`, lines };
}

export function describeWork(data: DashboardData, repoPath: string, workUnitId: string, now: number): DetailView | undefined {
  const project = data.projects.get(repoPath);
  const unit = project?.workUnits.find((w) => w.workUnitId === workUnitId);
  if (!project || !unit) return undefined;
  const lines: DetailLine[] = [line('Work unit', unit.workUnitId, 'magenta')];
  if (unit.title) lines.push(line('Title', unit.title));
  if (unit.sourceUrl) lines.push(line('Link', unit.sourceUrl, 'cyan'));
  lines.push(line('Outcome', unit.outcome ?? 'open'), line('Attempts', String(unit.attempts)), line('Updated', `${since(unit.updatedAt, now)} ago`));
  const usage = projectUsage(data.usage, repoPath).filter((u) => u.workUnitId === workUnitId);
  if (usage.length) {
    const t = usageTotals(usage);
    lines.push(line('Cost', `${formatCost(t.costUsd, t.unpriced)} · ${formatTokens(t.tokens)} tokens · ${t.sessions} sessions`, 'green'));
  }
  const runs = project.runs.filter((r) => r.workUnitId === workUnitId).slice(0, 8);
  if (runs.length) {
    lines.push({ cells: [{ text: '' }] }, { cells: [{ text: 'Recent runs', tone: 'dim' }] });
    for (const run of runs) {
      const status = run.finishedAt ? run.status : undefined;
      lines.push({
        label: `  ${since(run.startedAt, now)} ago`,
        cells: [status ? { text: `${statusMark(status)} ${run.stageId}`, tone: statusTone(status) } : { text: `… ${run.stageId}`, tone: 'cyan' }],
      });
    }
  }
  return { title: `Work ${unit.workUnitId}`, lines };
}

// ---- table layout ----------------------------------------------------------

/** Column widths that fit `width`: flex columns share what is left, and shrink first. */
export function columnWidths(columns: Column[], rows: TableRow[], width: number, gap = 2): number[] {
  const natural = columns.map((col, i) => Math.max(col.title.length, ...rows.map((r) => r.cells[i]?.text.length ?? 0)));
  const fixed = natural.map((w, i) => (columns[i].flex ? 0 : w));
  const gaps = gap * Math.max(0, columns.length - 1);
  const flexIdx = columns.map((c, i) => (c.flex ? i : -1)).filter((i) => i >= 0);
  let room = width - gaps - fixed.reduce((a, b) => a + b, 0);
  const widths = [...fixed];
  if (flexIdx.length) {
    // Give each flex column its natural width while room lasts, smallest first.
    const order = [...flexIdx].sort((a, b) => natural[a] - natural[b]);
    order.forEach((i, n) => {
      const share = Math.max(0, Math.floor(room / (order.length - n)));
      widths[i] = Math.min(natural[i], share);
      room -= widths[i];
    });
  }
  // Still too wide: cut fixed columns from the right.
  let over = widths.reduce((a, b) => a + b, 0) + gaps - width;
  for (let i = widths.length - 1; i >= 0 && over > 0; i--) {
    const cut = Math.min(over, Math.max(0, widths[i] - 3));
    widths[i] -= cut;
    over -= cut;
  }
  return widths;
}

/** Cut to `width` with an ellipsis, padded on the side `align` says. */
export function fit(text: string, width: number, align?: 'right'): string {
  if (width <= 0) return '';
  const cut = text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;
  return align === 'right' ? cut.padStart(width) : cut.padEnd(width);
}

// ---- project / folder picker ----------------------------------------------

export type PickTarget = DashboardScope | { kind: 'path'; path: string };

export interface PickItem {
  key: string;
  label: string;
  detail: string;
  target: PickTarget;
}

const tilde = (p: string, home?: string) => (home && isUnder(p, home) ? `~${p.slice(home.length)}` : p);

/** Whether picker input is a path to open rather than words to match. */
export function looksLikePath(query: string): boolean {
  return /^(~|\/|\.)/.test(query.trim());
}

/**
 * Choices for the picker (`p`): the whole computer, each project, and each
 * folder that holds more than one project; filtered by the words typed.
 * Input that looks like a path offers to open that folder first.
 */
export function pickerItems(data: DashboardData, query: string, home?: string): PickItem[] {
  const items: PickItem[] = [];
  const q = query.trim();
  if (looksLikePath(q)) {
    items.push({ key: `path:${q}`, label: `Open ${q}`, detail: 'a HAR project, or every project under a folder', target: { kind: 'path', path: q } });
  }
  items.push({ key: 'all', label: 'All projects', detail: `this computer · ${data.order.length} projects`, target: { kind: 'all' } });

  const folders = new Map<string, number>();
  for (const repo of data.order) {
    // Every ancestor folder below home (or /) that holds the project.
    for (let dir = path.dirname(repo); dir !== path.dirname(dir) && dir !== home; dir = path.dirname(dir)) {
      folders.set(dir, (folders.get(dir) ?? 0) + 1);
    }
  }
  for (const repo of data.order) {
    const project = data.projects.get(repo);
    items.push({ key: repo, label: project?.label ?? path.basename(repo), detail: tilde(repo, home), target: { kind: 'project', repoPath: repo } });
  }
  for (const [dir, count] of [...folders.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (count < 2) continue;
    items.push({ key: `dir:${dir}`, label: `${tilde(dir, home)}/`, detail: `folder · ${count} projects`, target: { kind: 'folder', dir } });
  }

  if (!q || looksLikePath(q)) return items;
  const words = q.toLowerCase().split(/\s+/);
  return items.filter((item) => words.every((w) => `${item.label} ${item.detail}`.toLowerCase().includes(w)));
}
