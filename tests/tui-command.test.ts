import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { tuiBundleDir, tuiStart, tuiUnavailable } from '../src/cli/commands/tui';

describe('har tui', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-tui-')));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const project = (dir: string) => {
    fs.mkdirSync(path.join(dir, '.har'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.har', 'manifest.json'), JSON.stringify({ version: '1', profile: 'default' }));
  };

  it('needs a terminal it can draw on', () => {
    expect(tuiUnavailable({ isTTY: true }, {})).toBeUndefined();
    expect(tuiUnavailable({ isTTY: false }, {})).toContain('interactive terminal');
    expect(tuiUnavailable({ isTTY: true }, { TERM: 'dumb' })).toContain('interactive terminal');
  });

  it('finds its bundle next to the CLI bundle, or in dist/ when run from source', () => {
    const bundle = (dir: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'tui.mjs'), '');
      fs.writeFileSync(path.join(dir, 'tui-collector.js'), '');
    };
    expect(tuiBundleDir(tmp)).toBeUndefined();
    bundle(path.join(tmp, 'dist'));
    expect(tuiBundleDir(path.join(tmp, 'src', 'cli', 'commands'))).toBe(path.join(tmp, 'dist'));
    expect(tuiBundleDir(path.join(tmp, 'dist'))).toBe(path.join(tmp, 'dist'));
  });

  it('opens on all projects without a path, listing the project the shell is in first', () => {
    project(tmp);
    expect(tuiStart(undefined, tmp)).toEqual({ scope: { kind: 'all' }, first: [tmp] });
    expect(tuiStart(undefined, os.tmpdir())).toEqual({ scope: { kind: 'all' }, first: [] });
  });

  it('opens on the project or the folder named', () => {
    const repo = path.join(tmp, 'repo');
    project(repo);
    expect(tuiStart('repo', tmp)).toEqual({ scope: { kind: 'project', repoPath: repo }, first: [] });
    expect(tuiStart('.', tmp)).toEqual({ scope: { kind: 'folder', dir: tmp }, first: [] });
    expect(tuiStart('missing', tmp)).toEqual({ error: `No such folder: ${path.join(tmp, 'missing')}` });
  });
});
