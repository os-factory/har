const reportError = jest.fn(async () => undefined);
const error = jest.fn();

jest.mock('../src/core/error-reporting', () => ({ reportError }));
jest.mock('../src/core/sync-context', () => ({ syncDirtyRepos: jest.fn(async () => undefined) }));
jest.mock('../src/core/ingest-queue', () => ({ drainDueIngestQueues: jest.fn(async () => undefined) }));
jest.mock('../src/utils/logging', () => ({ error }));

import { finishWithError } from '../src/cli/finish-command';
import { HarUsageError } from '../src/core/expected-errors';

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

describe('finishWithError', () => {
  let exit: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    exit = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as never);
  });
  afterEach(() => exit.mockRestore());

  async function exitCodeOf(err: unknown): Promise<number | undefined> {
    try {
      await finishWithError(err);
    } catch (thrown) {
      if (thrown instanceof ExitCalled) return thrown.code;
      throw thrown;
    }
    return undefined;
  }

  it('exits 130 quietly on a Ctrl+C at a prompt', async () => {
    const cancel = Object.assign(new Error('User force closed the prompt with SIGINT'), { name: 'ExitPromptError' });
    expect(await exitCodeOf(cancel)).toBe(130);
    expect(error).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  it('prints a usage mistake and exits 1', async () => {
    const usage = new HarUsageError('Interactive onboarding requires a TTY.');
    expect(await exitCodeOf(usage)).toBe(1);
    expect(error).toHaveBeenCalledWith('Interactive onboarding requires a TTY.');
    // reportError itself skips it (covered in error-reporting.test.ts).
    expect(reportError).toHaveBeenCalledWith(usage);
  });

  it('prints and reports anything else, and exits 1', async () => {
    const bug = new Error('boom');
    expect(await exitCodeOf(bug)).toBe(1);
    expect(error).toHaveBeenCalledWith('boom');
    expect(reportError).toHaveBeenCalledWith(bug);
  });
});
