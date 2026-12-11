import type { DashboardProject, DashboardScope } from '../src/core/dashboard';
import {
  buildView,
  columnWidths,
  type DashboardData,
  describeRun,
  describeSlot,
  filterRows,
  fit,
  formatCost,
  formatTokens,
  pickerItems,
  progressBar,
  scopeLabel,
  slotState,
} from '../src/cli/tui/model';
import type { AgentSlotStatus, RunRecord } from '../src/harness/schema';

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const ALL: DashboardScope = { kind: 'all' };
const HAR: DashboardScope = { kind: 'project', repoPath: '/r/har' };

const slot = (over: Partial<AgentSlotStatus>): AgentSlotStatus => ({ agentId: 1, active: false, harnessUsage: 'none', ...over }) as AgentSlotStatus;

function project(repoPath: string, label: string, slots: AgentSlotStatus[], extra: Partial<DashboardProject> = {}): DashboardProject {
  return {
    repoPath,
    label,
    collectedAt: '',
    status: { repoPath, harnessRoot: repoPath, slots, generatedAt: '' },
    runs: [],
    workUnits: [],
    ...extra,
  };
}

const verifyRun: RunRecord = {
  runId: '00000000-0000-4000-8000-000000000001',
  repoPath: '/r/har',
  stageId: 'verify',
  kind: 'verify',
  agentId: 1,
  status: 'fail',
  startedAt: '2026-12-10T09:58:00.000Z',
  finishedAt: '2026-12-10T09:59:00.000Z',
  durationMs: 60_000,
  trigger: 'cli',
  workUnitId: 'BE-1',
  result: {
    status: 'fail',
    logs: [],
    artifacts: [],
    urls: [],
    stages: [
      { name: 'typecheck', pass: true, ms: 2000 },
      { name: 'unit-tests', pass: false, ms: 50_000 },
    ],
  } as RunRecord['result'],
};

function data(): DashboardData {
  const har = project(
    '/r/har',
    'os-factory/har',
    [
      slot({
        agentId: 1,
        active: true,
        mode: 'worktree',
        branch: 'feat/x',
        baseBranch: 'main',
        dirty: true,
        ahead: 2,
        workUnitId: 'BE-1',
        attemptId: 'a1',
        running: { stageId: 'verify', startedAt: '2026-12-10T09:59:00.000Z', step: 'lint', done: 3, total: 6 },
      }),
      slot({ agentId: 2, active: true, mode: 'root', branch: 'main', lastVerifyStatus: 'pass' }),
      slot({ agentId: 3 }),
    ],
    {
      runs: [verifyRun],
      workUnits: [{ workUnitId: 'BE-1', title: 'Fix it', updatedAt: '2026-12-10T09:00:00.000Z', attempts: 2 }],
    },
  );
  const other = project('/r/other', 'me/other', [slot({ agentId: 1, active: true, sessionStatus: 'failed', lastError: 'port in use\ntrace' })]);
  return {
    order: ['/r/har', '/r/other'],
    projects: new Map([
      ['/r/har', har],
      ['/r/other', other],
    ]),
    usage: {
      fetchedAt: '',
      rows: [
        { repoPath: '/r/har', agentId: 1, attemptId: 'a1', workUnitId: 'BE-1', agentTool: 'claude_code', tokensTotal: 2_000_000, costUsd: 3.25, lastSeenAt: '2026-12-10T09:59:00.000Z' },
        { repoPath: '/r/other', agentId: 1, agentTool: 'codex', tokensTotal: 1000, costUsd: 0.5, lastSeenAt: '2026-12-10T09:00:00.000Z' },
      ],
      unassigned: [{ repoPath: '/r/har', agentTool: 'claude_code', tokensTotal: 500, costUsd: 1, lastSeenAt: '2026-12-10T08:00:00.000Z' }],
    },
  };
}

const texts = (cells: Array<{ text: string }>) => cells.map((c) => c.text);

describe('dashboard model', () => {
  it('formats cost, tokens and progress', () => {
    expect(formatCost(3.254)).toBe('$3.25');
    expect(formatCost(1234.5)).toBe('$1235');
    expect(formatCost(2, true)).toBe('$2.00+');
    expect(formatTokens(2_500_000)).toBe('2.5M');
    expect(formatTokens(999)).toBe('999');
    expect(progressBar(3, 6)).toBe('<======------>');
    expect(progressBar(0, 0)).toBe('<------------>');
  });

  it('describes a slot by what it is doing', () => {
    expect(slotState(slot({ running: { stageId: 'verify', startedAt: '2026-12-10T09:58:58.000Z', step: 'lint', done: 3, total: 6 } }), NOW, 0)).toEqual({
      state: { text: '⠋ verify', tone: 'cyan' },
      detail: { text: '<======------> 3/6 lint 1m 2s', tone: 'cyan' },
    });
    expect(slotState(slot({}), NOW, 0).state.text).toBe('· free');
    expect(slotState(slot({ active: true, lastVerifyStatus: 'pass' }), NOW, 0).state).toEqual({ text: '✓ active', tone: 'green' });
    expect(slotState(slot({ active: true, sessionStatus: 'failed', lastError: 'port in use\ntrace' }), NOW, 0)).toEqual({
      state: { text: '✗ failed', tone: 'red' },
      detail: { text: 'port in use', tone: 'red' },
    });
  });

  it('Now lists slots in use across projects, running first, with their cost', () => {
    const view = buildView('now', data(), ALL, NOW, 0);
    expect(view.rows.map((r) => r.key)).toEqual(['/r/har#1', '/r/har#2', '/r/other#1']);
    expect(texts(view.rows[0].cells)).toEqual(['os-factory/har', '#1', '⠋ verify', '<======------> 3/6 lint 1m 0s', 'feat/x', '↑2 dirty', 'BE-1', '$3.25', '']);
    expect(buildView('now', data(), { kind: 'project', repoPath: '/r/other' }, NOW, 0).rows).toHaveLength(1);
  });

  it('Projects counts slots and adds up cost, the main checkout included', () => {
    const view = buildView('projects', data(), ALL, NOW, 0);
    expect(texts(view.rows[0].cells)).toEqual(['os-factory/har', '/r/har', '1', '1', '1', '$4.25', '2m 0s ago']);
    expect(view.rows[0].ref).toEqual({ kind: 'project', repoPath: '/r/har' });
  });

  it('Slots shows every slot of the scoped project, free ones too', () => {
    const view = buildView('slots', data(), HAR, NOW, 0);
    expect(view.title).toBe('Slots(os-factory/har)');
    expect(view.rows).toHaveLength(3);
    expect(texts(view.rows[1].cells).slice(3, 5)).toEqual(['main checkout', 'main']);
    expect(view.rows[0].ref).toEqual({ kind: 'slot', repoPath: '/r/har', agentId: 1 });
  });

  it('Work shows units with their slot, state, attempts and cost', () => {
    const view = buildView('work', data(), ALL, NOW, 0);
    expect(texts(view.rows[0].cells)).toEqual(['BE-1', 'Fix it', 'os-factory/har', '#1', 'in progress', '2', '$3.25', '1h 0m ago']);
  });

  it('Runs and Health read the run history', () => {
    expect(texts(buildView('runs', data(), ALL, NOW, 0).rows[0].cells).slice(2, 6)).toEqual(['verify', '#1', '✗ fail', '1m 0s']);
    const health = buildView('health', data(), ALL, NOW, 0);
    expect(health.title).toBe('Health(os-factory/har)');
    expect(texts(health.rows[0].cells).slice(0, 3)).toEqual(['verify', '✗'.padEnd(16), '0%']);
  });

  it('Cost totals all projects, and splits one project by slot', () => {
    const all = buildView('cost', data(), ALL, NOW, 0);
    expect(texts(all.summary!).slice(0, 2)).toEqual(['$4.75', ' · 2.0M tokens · 3 sessions']);
    expect(all.rows.map((r) => r.cells[0].text)).toEqual(['os-factory/har', 'me/other']);
    const one = buildView('cost', data(), HAR, NOW, 0);
    expect(one.rows.map((r) => r.cells[0].text)).toEqual(['#1 BE-1', 'main checkout']);
  });

  it('Cost says why it is empty when Mission Control is offline', () => {
    const d = { ...data(), usage: { fetchedAt: '', rows: [], unassigned: [], error: 'Mission Control is not reachable' } };
    expect(buildView('cost', d, ALL, NOW, 0).summary).toEqual([{ text: 'Mission Control is not reachable', tone: 'yellow' }]);
  });

  it('filters rows on every word', () => {
    const rows = buildView('now', data(), ALL, NOW, 0).rows;
    expect(filterRows(rows, 'HAR main').map((r) => r.key)).toEqual(['/r/har#2']);
    expect(filterRows(rows, '  ')).toBe(rows);
  });

  it('describes a slot and a run', () => {
    const s = describeSlot(data(), '/r/har', 1, NOW, 0)!;
    expect(s.title).toBe('Slot os-factory/har#1');
    const byLabel = new Map(s.lines.filter((l) => l.label).map((l) => [l.label!.trim(), texts(l.cells).join('')]));
    expect(byLabel.get('Work unit')).toBe('BE-1  Fix it');
    expect(byLabel.get('Cost')).toBe('$3.25 · 2.0M tokens · 1 sessions');
    expect(describeSlot(data(), '/r/har', 9, NOW, 0)).toBeUndefined();

    const r = describeRun(data(), '/r/har', verifyRun.runId, NOW)!;
    const stages = r.lines.filter((l) => l.label?.startsWith('  ')).map((l) => [l.label!.trim(), l.cells[0].text]);
    expect(stages).toEqual([
      ['typecheck', '✓ pass'],
      ['unit-tests', '✗ fail'],
    ]);
  });

  it('lays out columns to fit the width, cutting flex columns first', () => {
    const columns = [{ title: 'ID' }, { title: 'BRANCH', flex: true }, { title: 'COST', align: 'right' as const }];
    const rows = [{ key: 'a', ref: { kind: 'none' as const }, cells: [{ text: '1' }, { text: 'a-very-long-branch-name' }, { text: '$1.00' }] }];
    expect(columnWidths(columns, rows, 80)).toEqual([2, 23, 5]);
    expect(columnWidths(columns, rows, 20)).toEqual([2, 9, 5]);
    expect(fit('a-very-long', 6)).toBe('a-ver…');
    expect(fit('$1', 4, 'right')).toBe('  $1');
  });

  it('a folder scope covers the projects under it', () => {
    const d = data();
    const folder: DashboardScope = { kind: 'folder', dir: '/r' };
    expect(buildView('projects', d, folder, NOW, 0).rows).toHaveLength(2);
    expect(buildView('now', d, { kind: 'folder', dir: '/r/other' }, NOW, 0).rows.map((r) => r.key)).toEqual(['/r/other#1']);
    const cost = buildView('cost', d, { kind: 'folder', dir: '/r/other' }, NOW, 0);
    expect(cost.rows.map((r) => r.cells[0].text)).toEqual(['me/other']);
    expect(buildView('projects', d, { kind: 'folder', dir: '/elsewhere' }, NOW, 0).summary?.[0].text).toContain('No HAR project');
    expect(scopeLabel(d, { kind: 'folder', dir: '/home/me/src' }, '/home/me')).toBe('~/src/');
    expect(scopeLabel(d, HAR)).toBe('os-factory/har');
    expect(scopeLabel(d, ALL)).toBe('all projects');
  });

  it('the picker offers all projects, each project and folders holding several', () => {
    const d = data();
    const items = pickerItems(d, '', '/home');
    expect(items.map((i) => i.label)).toEqual(['All projects', 'os-factory/har', 'me/other', '/r/']);
    expect(items[3].target).toEqual({ kind: 'folder', dir: '/r' });
    expect(pickerItems(d, 'other', '/home').map((i) => i.label)).toEqual(['me/other']);
    const typed = pickerItems(d, '~/code', '/home');
    expect(typed[0]).toMatchObject({ label: 'Open ~/code', target: { kind: 'path', path: '~/code' } });
  });
});
