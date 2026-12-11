import { fetchDashboardUsage, slotUsage, stageHealth, usageBy, usageTotals, type DashboardUsageRow } from '../src/core/dashboard';
import type { AgentSlotStatus, RunRecord } from '../src/harness/schema';

const row = (over: Partial<DashboardUsageRow>): DashboardUsageRow => ({
  repoPath: '/r/har',
  tokensTotal: 100,
  costUsd: 1,
  lastSeenAt: '2026-12-10T10:00:00.000Z',
  ...over,
});

let n = 0;
const run = (over: Partial<RunRecord>): RunRecord => ({
  runId: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  repoPath: '/r/har',
  stageId: 'verify',
  status: 'pass',
  startedAt: `2026-12-10T10:${String(n % 60).padStart(2, '0')}:00.000Z`,
  finishedAt: '2026-12-10T11:00:00.000Z',
  trigger: 'cli',
  ...over,
});

describe('dashboard usage', () => {
  it('adds up cost and tokens, and says when some sessions have no price', () => {
    const t = usageTotals([row({}), row({ costUsd: 2.5, lastSeenAt: '2026-12-11T00:00:00.000Z' }), row({ costUsd: null })]);
    expect(t).toEqual({ costUsd: 3.5, tokens: 300, sessions: 3, unpriced: true, lastSeenAt: '2026-12-11T00:00:00.000Z' });
  });

  it('groups by a key, most expensive first, leaving out rows without one', () => {
    const groups = usageBy(
      [row({ agentTool: 'codex' }), row({ agentTool: 'claude_code', costUsd: 5 }), row({ agentTool: null })],
      (r) => r.agentTool ?? undefined,
    );
    expect(groups.map((g) => [g.key, g.totals.costUsd])).toEqual([
      ['claude_code', 5],
      ['codex', 1],
    ]);
  });

  it("charges a slot only its current attempt's sessions", () => {
    const slot = { agentId: 2, active: true, harnessUsage: 'none', attemptId: 'a2' } as AgentSlotStatus;
    const usage = {
      fetchedAt: '',
      unassigned: [row({})],
      rows: [row({ agentId: 2, attemptId: 'a2' }), row({ agentId: 2, attemptId: 'a1' }), row({ agentId: 3, attemptId: 'a2' }), row({ agentId: 2, attemptId: 'a2', repoPath: '/r/other' })],
    };
    expect(slotUsage(usage, '/r/har', slot)).toHaveLength(1);
    expect(slotUsage(usage, '/r/har', { ...slot, active: false })).toEqual([]);
  });

  it('without an attempt, charges a slot the sessions since its launch', () => {
    const slot = { agentId: 2, active: true, harnessUsage: 'none', sessionCreatedAt: '2026-12-10T09:00:00.000Z' } as AgentSlotStatus;
    const usage = { fetchedAt: '', unassigned: [], rows: [row({ agentId: 2 }), row({ agentId: 2, lastSeenAt: '2026-12-01T00:00:00.000Z' })] };
    expect(slotUsage(usage, '/r/har', slot)).toHaveLength(1);
  });

  it('reads usage from Mission Control', async () => {
    const fetchImpl = jest.fn(async () => new Response(JSON.stringify({ usage: [row({ agentId: 1 })], unassigned: [] }))) as unknown as typeof fetch;
    const usage = await fetchDashboardUsage('http://mc', fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith('http://mc/api/usage', expect.anything());
    expect(usage.error).toBeUndefined();
    expect(usage.rows).toHaveLength(1);
  });

  it('says so when Mission Control is not running, without throwing', async () => {
    const fetchImpl = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const usage = await fetchDashboardUsage('http://mc', fetchImpl);
    expect(usage.rows).toEqual([]);
    expect(usage.error).toContain('har control up');
  });

  it('reports an answer it does not understand', async () => {
    const fetchImpl = jest.fn(async () => new Response(JSON.stringify({ usage: [{ nope: 1 }] }))) as unknown as typeof fetch;
    expect((await fetchDashboardUsage('http://mc', fetchImpl)).error).toContain('unknown shape');
  });
});

describe('pipeline health', () => {
  it('keeps the last runs per stage with pass rate, median and flips', () => {
    const runs = [
      run({ stageId: 'verify', status: 'pass', durationMs: 30 }),
      run({ stageId: 'verify', status: 'fail', durationMs: 10 }),
      run({ stageId: 'verify', status: 'pass', durationMs: 20 }),
      run({ stageId: 'verify', finishedAt: undefined, status: 'unknown' }),
      run({ stageId: 'launch', status: 'pass', durationMs: 5 }),
    ];
    const health = stageHealth(runs, 16);
    const verify = health.find((h) => h.stageId === 'verify')!;
    expect(verify.recent).toHaveLength(3);
    expect(verify.passRate).toBeCloseTo(2 / 3);
    expect(verify.medianMs).toBe(20);
    expect(verify.flips).toBe(2);
    expect(health.find((h) => h.stageId === 'launch')!.passRate).toBe(1);
  });

  it('stops at the window', () => {
    const runs = Array.from({ length: 20 }, () => run({ stageId: 'lint' }));
    expect(stageHealth(runs, 16)[0].recent).toHaveLength(16);
  });
});

describe('dashboard scope', () => {
  const fs = jest.requireActual<typeof import('fs')>('fs');
  const os = jest.requireActual<typeof import('os')>('os');
  const path = jest.requireActual<typeof import('path')>('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { expandHome, findHarProjects, isUnder, scopeForPath } = require('../src/core/dashboard') as typeof import('../src/core/dashboard');
  let tmp: string;
  const project = (dir: string) => {
    fs.mkdirSync(path.join(dir, '.har'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.har', 'manifest.json'), JSON.stringify({ version: '1', profile: 'default' }));
  };
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-dash-')));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('finds projects under a folder, nested harnesses too, skipping hidden and dependency folders', () => {
    project(path.join(tmp, 'a'));
    project(path.join(tmp, 'a', 'docs'));
    project(path.join(tmp, 'b', 'deep'));
    project(path.join(tmp, 'node_modules', 'x'));
    project(path.join(tmp, '.cache', 'y'));
    expect(findHarProjects(tmp).sort()).toEqual([path.join(tmp, 'a'), path.join(tmp, 'a', 'docs'), path.join(tmp, 'b', 'deep')]);
    expect(findHarProjects(tmp, { maxDepth: 1 })).toEqual([path.join(tmp, 'a')]);
    expect(findHarProjects(tmp, { limit: 1 })).toHaveLength(1);
  });

  it('a path names its project, or the folder when no project holds it', () => {
    project(path.join(tmp, 'a'));
    fs.mkdirSync(path.join(tmp, 'a', 'src'), { recursive: true });
    expect(scopeForPath(path.join(tmp, 'a'))).toEqual({ kind: 'project', repoPath: path.join(tmp, 'a') });
    expect(scopeForPath(tmp)).toEqual({ kind: 'folder', dir: tmp });
    expect(scopeForPath(path.join(tmp, 'nope'))).toEqual({ error: `No such folder: ${path.join(tmp, 'nope')}` });
  });

  it('expands ~ and tells what is under a folder', () => {
    expect(expandHome('~/x', '/home/me')).toBe('/home/me/x');
    expect(expandHome('~', '/home/me')).toBe('/home/me');
    expect(isUnder('/a/b', '/a')).toBe(true);
    expect(isUnder('/a', '/a')).toBe(true);
    expect(isUnder('/ab', '/a')).toBe(false);
  });
});
