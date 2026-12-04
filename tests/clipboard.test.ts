import { spawnSync } from 'child_process';
import {
  clipboardAvailable,
  copyTextToClipboard,
  writeOsc52Clipboard,
} from '../src/utils/clipboard';
import { offerAdaptationPromptClipboard } from '../src/harness/adaptation-prompt';

jest.mock('child_process', () => {
  const actual = jest.requireActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawnSync: jest.fn(),
  };
});

const mockedSpawnSync = spawnSync as jest.MockedFunction<typeof spawnSync>;

describe('clipboard', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    mockedSpawnSync.mockReset();
    jest.restoreAllMocks();
  });

  it('writeOsc52Clipboard writes base64 OSC 52 when stream is a TTY', () => {
    const chunks: string[] = [];
    const stream = {
      isTTY: true,
      write: (chunk: string) => {
        chunks.push(chunk);
        return true;
      },
    };

    expect(writeOsc52Clipboard('hello', stream as unknown as NodeJS.WriteStream)).toBe(true);
    expect(chunks).toHaveLength(1);
    // eslint-disable-next-line no-control-regex
    expect(chunks[0]).toMatch(/^\x1b]52;c;[A-Za-z0-9+/=]+\x07$/);
    expect(Buffer.from(chunks[0].slice('\x1b]52;c;'.length, -1), 'base64').toString('utf8')).toBe(
      'hello',
    );
  });

  it('writeOsc52Clipboard returns false when stream is not a TTY', () => {
    const stream = { isTTY: false, write: jest.fn() };
    expect(writeOsc52Clipboard('hello', stream as unknown as NodeJS.WriteStream)).toBe(false);
    expect(stream.write).not.toHaveBeenCalled();
  });

  it('copyTextToClipboard uses pbcopy on macOS', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    mockedSpawnSync.mockImplementation((command, args) => {
      if (command === 'which' && Array.isArray(args) && args[0] === 'pbcopy') {
        return { status: 0, error: undefined } as ReturnType<typeof spawnSync>;
      }
      if (command === 'pbcopy') {
        return { status: 0, error: undefined } as ReturnType<typeof spawnSync>;
      }
      return { status: 1, error: undefined } as ReturnType<typeof spawnSync>;
    });

    expect(copyTextToClipboard('adapt me')).toEqual({ ok: true, method: 'pbcopy' });
    expect(mockedSpawnSync).toHaveBeenCalledWith(
      'pbcopy',
      [],
      expect.objectContaining({ input: 'adapt me' }),
    );
  });

  it('copyTextToClipboard prefers wl-copy on Linux', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    mockedSpawnSync.mockImplementation((command, args) => {
      if (command === 'which' && Array.isArray(args) && args[0] === 'wl-copy') {
        return { status: 0, error: undefined } as ReturnType<typeof spawnSync>;
      }
      if (command === 'wl-copy') {
        return { status: 0, error: undefined } as ReturnType<typeof spawnSync>;
      }
      return { status: 1, error: undefined } as ReturnType<typeof spawnSync>;
    });

    expect(copyTextToClipboard('linux prompt')).toEqual({ ok: true, method: 'wl-copy' });
  });

  it('copyTextToClipboard falls back to OSC 52 when no clipboard tool exists', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    mockedSpawnSync.mockReturnValue({ status: 1, error: undefined } as ReturnType<typeof spawnSync>);

    const write = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true });

    expect(copyTextToClipboard('remote ssh')).toEqual({ ok: true, method: 'osc52' });
    // eslint-disable-next-line no-control-regex
    expect(write).toHaveBeenCalledWith(expect.stringMatching(/^\x1b]52;c;/));

    write.mockRestore();
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: process.stderr.isTTY });
  });
});

describe('offerAdaptationPromptClipboard', () => {
  const originalStdinIsTTY = process.stdin.isTTY;
  const originalStderrIsTTY = process.stderr.isTTY;
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: originalStdinIsTTY });
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: originalStderrIsTTY });
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    mockedSpawnSync.mockReset();
    jest.restoreAllMocks();
  });

  it('clipboardAvailable: on Linux only with a display and a clipboard tool; on macOS with pbcopy', () => {
    mockedSpawnSync.mockImplementation(() => ({ status: 0, error: undefined }) as ReturnType<typeof spawnSync>);
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(clipboardAvailable({})).toBe(false);
    expect(clipboardAvailable({ DISPLAY: ':0' })).toBe(true);
    expect(clipboardAvailable({ WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    expect(clipboardAvailable({})).toBe(true);
    // No clipboard binary at all: nothing works, display or not.
    mockedSpawnSync.mockImplementation(() => ({ status: 1, error: undefined }) as ReturnType<typeof spawnSync>);
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(clipboardAvailable({ DISPLAY: ':0' })).toBe(false);
  });

  it('does not ask on a Linux terminal with no display: it prints where the prompt is', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true });
    mockedSpawnSync.mockImplementation(() => ({ status: 0, error: undefined }) as ReturnType<typeof spawnSync>);
    const saved = { DISPLAY: process.env.DISPLAY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY };
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    const lines: string[] = [];
    const log = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(String).join(' '));
    });
    const write = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const copied = await offerAdaptationPromptClipboard('prompt body', { noun: 'maintenance prompt' });
      expect(copied).toBe(false);
      expect(lines.join('\n')).toContain(
        'No clipboard here (no display or clipboard tool): the prompt is in .har/ADAPT-PROMPT.md',
      );
      // No question was written to the terminal.
      expect(write).not.toHaveBeenCalledWith(expect.stringContaining('Copy the maintenance prompt'));
    } finally {
      for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value;
      write.mockRestore();
      log.mockRestore();
    }
  });

  it('skips when not a TTY and autoYes is false', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: false });

    const copied = await offerAdaptationPromptClipboard('prompt body');
    expect(copied).toBe(false);
  });

  it('never copies with --yes, and prints the file path', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true });

    mockedSpawnSync.mockImplementation((command, args) => {
      if (process.platform === 'darwin') {
        if (command === 'which' && Array.isArray(args) && args[0] === 'pbcopy') {
          return { status: 0, error: undefined } as ReturnType<typeof spawnSync>;
        }
        if (command === 'pbcopy') {
          return { status: 0, error: undefined } as ReturnType<typeof spawnSync>;
        }
      }
      if (process.platform === 'linux') {
        if (
          command === 'which' &&
          Array.isArray(args) &&
          (args[0] === 'wl-copy' || args[0] === 'xclip' || args[0] === 'xsel')
        ) {
          return { status: 0, error: undefined } as ReturnType<typeof spawnSync>;
        }
        if (command === 'wl-copy' || command === 'xclip' || command === 'xsel') {
          return { status: 0, error: undefined } as ReturnType<typeof spawnSync>;
        }
      }
      if (process.platform === 'win32') {
        if (command === 'where' && Array.isArray(args) && args[0] === 'powershell') {
          return { status: 0, error: undefined } as ReturnType<typeof spawnSync>;
        }
        if (command === 'powershell') {
          return { status: 0, error: undefined } as ReturnType<typeof spawnSync>;
        }
      }
      return { status: 1, error: undefined } as ReturnType<typeof spawnSync>;
    });

    const lines: string[] = [];
    const log = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(String).join(' '));
    });
    const copied = await offerAdaptationPromptClipboard('prompt body', { autoYes: true });
    // --yes never touches the clipboard, even where a clipboard tool exists: it points to the file.
    expect(copied).toBe(false);
    expect(mockedSpawnSync).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('--yes does not copy to the clipboard: the prompt is in .har/ADAPT-PROMPT.md');
    log.mockRestore();
  });
});
