import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { getAgentSlotRange } from '../src/harness/stages';
import { getSlotRegistryPath } from '../src/core/slot-registry';
import {
  harnessSetupNotes,
  isHarnessInHead,
  withoutHarnessDir,
} from '../src/core/worktree-untracked';

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' },
  );
}

/** A repo whose harness was onboarded, uncommitted, in a user's linked worktree `try-har`. */
function makeTryHarLayout(): { main: string; tryHar: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-setup-wt-')));
  const main = path.join(base, 'app');
  fs.mkdirSync(main);
  fs.writeFileSync(path.join(main, 'package.json'), '{"name":"app","version":"1.0.0"}\n');
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');
  const tryHar = path.join(base, 'try-har');
  git(main, 'worktree', 'add', '-q', '-b', 'try-har', tryHar);
  scaffoldHarnessBoilerplate(tryHar, { force: true, profile: 'cli' });
  return { main, tryHar };
}

function launchSlot(owner: string, agentId: number): string {
  const slot = path.join(path.dirname(owner), `try-har-har-agent-${agentId}-abcd`);
  git(owner, 'worktree', 'add', '-q', '-b', `slot-${agentId}`, slot);
  const file = getSlotRegistryPath(owner, agentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      agentId,
      projectName: 'app',
      mode: 'worktree',
      workDir: slot,
      worktreePath: slot,
      branch: `slot-${agentId}`,
      createdAt: new Date().toISOString(),
      status: 'active',
    }),
  );
  return slot;
}

describe('setting HAR up from a linked worktree', () => {
  it('knows whether the harness is in HEAD', () => {
    const { tryHar } = makeTryHarLayout();
    expect(isHarnessInHead(tryHar)).toBe(false);
    git(tryHar, 'add', '-A');
    git(tryHar, 'commit', '-q', '-m', 'add harness');
    expect(isHarnessInHead(tryHar)).toBe(true);
  });

  it('knows whether the harness is in HEAD when the repo path goes through a symlink', () => {
    // macOS: os.tmpdir() is /var/…, a symlink to /private/var/…, and git
    // prints the resolved top level.
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-setup-link-')));
    const real = path.join(base, 'real');
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'package.json'), '{"name":"app","version":"1.0.0"}\n');
    git(real, 'init', '-q', '-b', 'main');
    git(real, 'add', '-A');
    git(real, 'commit', '-q', '-m', 'init');
    const linked = path.join(base, 'linked');
    fs.symlinkSync(real, linked);
    scaffoldHarnessBoilerplate(linked, { force: true, profile: 'cli' });

    expect(isHarnessInHead(linked)).toBe(false);
    git(linked, 'add', '-A');
    git(linked, 'commit', '-q', '-m', 'add harness');
    expect(isHarnessInHead(linked)).toBe(true);
  });

  it('tells onboarding to commit before launching, and that this is not the main checkout', () => {
    const { main, tryHar } = makeTryHarLayout();
    const notes = harnessSetupNotes(tryHar);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('Commit .har/');
    expect(notes[1]).toContain(`not the main checkout (${main})`);

    git(tryHar, 'add', '-A');
    git(tryHar, 'commit', '-q', '-m', 'add harness');
    expect(harnessSetupNotes(tryHar)).toEqual([expect.stringContaining('linked worktree')]);
  });

  it('says nothing extra in a main checkout with a committed harness', () => {
    const { main, tryHar } = makeTryHarLayout();
    git(tryHar, 'add', '-A');
    git(tryHar, 'commit', '-q', '-m', 'add harness');
    git(main, 'merge', '-q', '--ff-only', 'try-har');
    expect(harnessSetupNotes(main)).toEqual([]);
  });

  it('explains a slot left without .har/ instead of asking for slot limits', () => {
    const { tryHar } = makeTryHarLayout();
    const slot = launchSlot(tryHar, 1);
    expect(() => getAgentSlotRange(slot)).toThrow(
      `This session worktree has no .har/: it was launched from ${tryHar}, where .har/ is not committed`,
    );
    expect(() => getAgentSlotRange(slot)).toThrow(`--repo ${tryHar}`);
  });

  it('points at onboarding when there is no harness anywhere', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-no-harness-'));
    expect(() => getAgentSlotRange(dir)).toThrow('har onboard');
  });

  it('reports the harness dir on its own, not in the untracked list', () => {
    expect(withoutHarnessDir(['.har/', 'AGENTS.md', 'docs/.har/', 'harness.md'])).toEqual([
      'AGENTS.md',
      'harness.md',
    ]);
  });
});
