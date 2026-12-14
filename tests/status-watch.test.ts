import { renderWatchFrame, watchStatus, watchUnavailable } from '../src/cli/status-watch';
import { collectEnvironmentStatus, repoLabel } from '../src/core/slot-status';
import type { AgentSlotStatus, EnvironmentStatus } from '../src/harness/schema';

jest.mock('../src/core/slot-status', () => ({
  ...jest.requireActual('../src/core/slot-status'),
  collectEnvironmentStatus: jest.fn(),
}));
const collect = collectEnvironmentStatus as jest.Mock;

const NOW = Date.parse('2026-12-10T10:00:00.000Z');

function status(slots: Array<Partial<AgentSlotStatus>>): EnvironmentStatus {
  return {
    repoPath: '/x/har',
    gitRemote: 'https://me:secret@github.com/os-factory/har.git',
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
          mode: 'worktree',
          branch: 'feat/foo',
          baseBranch: 'main',
          dirty: true,
          running: { stageId: 'verify', startedAt: '2026-12-10T09:58:58.000Z', step: 'lint', done: 3, total: 6 },
        },
        { active: true, mode: 'root', branch: 'main', lastVerifyStatus: 'pass', lastRunAt: '2026-12-10T09:55:00.000Z' },
        { active: true, sessionStatus: 'failed', lastError: 'port in use\ntrace' },
        {},
        { running: { stageId: 'launch', startedAt: '2026-12-10T09:59:52.000Z' } },
      ]),
      NOW,
      0,
      24,
    );
    expect(lines).toHaveLength(6);
    expect(lines[0]).toContain('os-factory/har · 2 running · 2 active · 1 free');
    expect(lines[1]).toMatch(/1 {2}⠋ verify +<======------> 3\/6 lint 1m 2s +worktree +feat\/foo from main {2}dirty$/);
    expect(lines[2]).toMatch(/✓ active +verify pass · last run 5m 0s ago +main checkout {2}main$/);
    expect(lines[3]).toMatch(/✗ failed +port in use +main checkout$/);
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

  it('labels a repo without a remote by its directory', () => {
    expect(repoLabel({ ...status([]), gitRemote: undefined })).toBe('har');
  });

  describe('the redraw loop', () => {
    let written: string[];
    beforeEach(() => {
      written = [];
      jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => written.push(String(chunk)) > 0);
    });
    afterEach(() => jest.restoreAllMocks());

    it('redraws in place, survives a failed refresh, and gives the cursor back on ^C', async () => {
      collect
        .mockReturnValueOnce(status([{}]))
        .mockImplementationOnce(() => {
          throw new Error('half-written run record');
        });
      const listeners = process.listenerCount('SIGINT');
      const done = watchStatus('/x/har');
      await new Promise((resolve) => setTimeout(resolve, 1300));
      process.emit('SIGINT');
      await done;

      expect(written).toHaveLength(3);
      expect(written[0]).not.toContain('\x1b[2F');
      expect(written[1]).toContain('\x1b[2F');
      expect(written[1]).toContain('· free');
      expect(written[2]).toBe('\x1b[?25h');
      expect(process.listenerCount('SIGINT')).toBe(listeners);
    });

    it('reports an error on the first refresh', async () => {
      collect.mockImplementationOnce(() => {
        throw new Error('no harness');
      });
      await expect(watchStatus('/x/har')).rejects.toThrow('no harness');
      expect(written).toEqual([]);
    });
  });
});
