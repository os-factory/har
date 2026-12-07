import yargs from 'yargs';

const finishCommand = jest.fn(async (_code: number) => undefined);
jest.mock('../src/cli/finish-command', () => ({ finishCommand: (code: number) => finishCommand(code) }));

const syncReposWithControl = jest.fn();
jest.mock('../src/core/control-sync', () => ({
  ...jest.requireActual('../src/core/control-sync'),
  syncReposWithControl: (...args: unknown[]) => syncReposWithControl(...args),
}));

import { CONTROL_SYNC_CLOUD_REMOVED, controlCommand } from '../src/cli/commands/control';

/** The 1.x `har control sync --cloud` upload is gone; passing the flag fails with a pointer, never silently. */
describe('har control sync --cloud', () => {
  it('fails with one line pointing at har kerno connect / har telemetry destination add, sending nothing', async () => {
    const lines: string[] = [];
    const err = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(String).join(' '));
    });
    try {
      await yargs(['control', 'sync', '--cloud']).command(controlCommand).parseAsync();
    } finally {
      err.mockRestore();
    }
    expect(finishCommand).toHaveBeenCalledWith(1);
    expect(lines.join('\n')).toContain(CONTROL_SYNC_CLOUD_REMOVED);
    expect(CONTROL_SYNC_CLOUD_REMOVED).toMatch(/har kerno connect/);
    expect(CONTROL_SYNC_CLOUD_REMOVED).toMatch(/har telemetry destination add/);
    expect(syncReposWithControl).not.toHaveBeenCalled();
  });
});
