import { renderWatchFrame, watchUnavailable } from '../src/cli/status-watch';
import type { AgentSlotStatus, EnvironmentStatus } from '../src/harness/schema';

const NOW = Date.parse('2026-12-10T10:00:00.000Z');

function status(slots: Array<Partial<AgentSlotStatus>>): EnvironmentStatus {
  return {
    repoPath: '/x/har',
    harnessRoot: '/x/har',
    slots: slots.map((slot, i) => ({ agentId: i + 1, active: false, harnessUsage: 'none', ...slot })),
    generatedAt: new Date(NOW).toISOString(),
  } as EnvironmentStatus;
}

describe('har env status --watch', () => {
  it('draws one row per slot', () => {
    const lines = renderWatchFrame(
      status([
        {
          active: true,
          branch: 'feat/foo',
          dirty: true,
          running: { stageId: 'verify', startedAt: '2026-12-10T09:58:58.000Z', step: 'lint', done: 3, total: 6 },
        },
        { active: true, lastVerifyStatus: 'pass', lastRunAt: '2026-12-10T09:55:00.000Z' },
        { active: true, sessionStatus: 'failed', lastError: 'port in use\ntrace' },
        {},
        { running: { stageId: 'launch', startedAt: '2026-12-10T09:59:52.000Z' } },
      ]),
      NOW,
      0,
      24,
    );
    expect(lines).toHaveLength(6);
    expect(lines[0]).toContain('har · 2 running · 2 active · 1 free');
    expect(lines[1]).toMatch(/1 {2}⠋ verify +<======------> 3\/6 lint 1m 2s +feat\/foo {2}dirty$/);
    expect(lines[2]).toMatch(/✓ active +verify pass · last run 5m 0s ago$/);
    expect(lines[3]).toMatch(/✗ failed +port in use$/);
    expect(lines[4]).toMatch(/4 {2}· free$/);
    expect(lines[5]).toMatch(/⠋ launch +8s$/);
  });

  it('fits the terminal height', () => {
    const lines = renderWatchFrame(status([{}, {}, {}, {}]), NOW, 0, 3);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('… 3 more');
  });

  it('needs a terminal it can redraw', () => {
    expect(watchUnavailable({ isTTY: true }, {})).toBeUndefined();
    expect(watchUnavailable({ isTTY: false }, {})).toContain('interactive terminal');
    expect(watchUnavailable({ isTTY: true }, { TERM: 'dumb' })).toContain('interactive terminal');
  });
});
