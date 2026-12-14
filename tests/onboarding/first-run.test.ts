import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchReadyLines } from '../../src/runtime/launch';
import { unadaptedHarnessHint } from '../../src/cli/commands/env';
import {
  SCAFFOLD_ADAPTATION_NOTE,
  createManifest,
  isHarnessAwaitingAdaptation,
  writeManifest,
} from '../../src/harness/manifest';

function harnessWithSummary(summary: string): string {
  const repo = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-first-run-'));
  fs.mkdirSync(path.join(repo, '.har'));
  writeManifest(repo, createManifest(repo, summary));
  return repo;
}

describe('launch summary after a failed health check', () => {
  it('says the slot is up but the app is not healthy, with the logs command', () => {
    expect(launchReadyLines(1, 'pm2', false)).toEqual([
      'Agent 1 is up, but the app is not healthy: its health check did not pass.',
      '  Logs:      har env agent 1 logs',
    ]);
  });

  it('keeps the ready line when the app is healthy', () => {
    expect(launchReadyLines(2, 'pm2', true)).toEqual(['Agent 2 is ready!']);
    expect(launchReadyLines(2, 'none', true)).toEqual(['Agent 2 is ready.']);
  });
});

describe('verify on a harness that is not adapted yet', () => {
  it('recognises the scaffold until maintain --finalize records an adaptation', () => {
    const scaffold = harnessWithSummary(`Boilerplate copied — ${SCAFFOLD_ADAPTATION_NOTE}`);
    expect(isHarnessAwaitingAdaptation(scaffold)).toBe(true);
    expect(unadaptedHarnessHint(scaffold, 1)).toBe(
      "This harness is not adapted to the project yet; its stages are the scaffold's. Adapt it with .har/ADAPT-PROMPT.md, then run: har env maintain --finalize",
    );

    const adapted = harnessWithSummary('Manual adaptation finalized via har env maintain --finalize');
    expect(isHarnessAwaitingAdaptation(adapted)).toBe(false);
    expect(unadaptedHarnessHint(adapted, 1)).toBeUndefined();
  });

  it('reads nothing into a repository without a manifest', () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'har-first-run-bare-'));
    expect(isHarnessAwaitingAdaptation(bare)).toBe(false);
    expect(unadaptedHarnessHint(bare, 1)).toBeUndefined();
  });
});
