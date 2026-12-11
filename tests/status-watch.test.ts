import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dashboardBundleDir, watchUnavailable } from '../src/cli/status-watch';
import { repoLabel } from '../src/core/slot-status';
import type { EnvironmentStatus } from '../src/harness/schema';

describe('har env status --watch', () => {
  it('needs a terminal it can draw on', () => {
    expect(watchUnavailable({ isTTY: true }, {})).toBeUndefined();
    expect(watchUnavailable({ isTTY: false }, {})).toContain('interactive terminal');
    expect(watchUnavailable({ isTTY: true }, { TERM: 'dumb' })).toContain('interactive terminal');
  });

  it('labels a repo without a remote by its directory', () => {
    const status = { repoPath: '/x/har', harnessRoot: '/x/har', slots: [], generatedAt: '' } as EnvironmentStatus;
    expect(repoLabel(status)).toBe('har');
  });

  describe('the dashboard bundle', () => {
    let tmp: string;
    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'har-tui-'));
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const bundle = (dir: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'tui.mjs'), '');
      fs.writeFileSync(path.join(dir, 'tui-collector.js'), '');
    };

    it('is found next to the CLI bundle', () => {
      bundle(tmp);
      expect(dashboardBundleDir(tmp)).toBe(tmp);
    });

    it('is found in dist/ when the CLI runs from source', () => {
      bundle(path.join(tmp, 'dist'));
      expect(dashboardBundleDir(path.join(tmp, 'src', 'cli'))).toBe(path.join(tmp, 'dist'));
    });

    it('needs both files', () => {
      fs.writeFileSync(path.join(tmp, 'tui.mjs'), '');
      expect(dashboardBundleDir(tmp)).toBeUndefined();
    });
  });
});
