import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const captureException = jest.fn();
const flush = jest.fn(async () => true);
const initHarSentry = jest.fn();

jest.mock('../src/core/sentry-client', () => ({ captureException, flush, initHarSentry }));

import {
  getErrorReportingPreferencePath,
  getOrCreateInstallId,
  maybeShowErrorReportingNotice,
  readErrorReportingPreference,
  resolveErrorReporting,
  writeErrorReportingPreference,
} from '../src/core/error-reporting-config';
import {
  commandPathFromArgs,
  initErrorReporting,
  reportError,
  resetErrorReportingForTests,
  scrubEvent,
  scrubPath,
} from '../src/core/error-reporting';
import { resolveErrorReportingChoice } from '../src/cli/commands/onboard';
import type { ErrorEvent } from '@sentry/core';
import { nodeStackLineParser } from '../src/core/sentry-client';

const DSN = 'https://public@o1.ingest.sentry.io/1';
const ENV_KEYS = [
  'HAR_SENTRY_DSN',
  'HAR_ERROR_REPORTING',
  'HAR_ERROR_REPORTING_CONFIG_PATH',
  'DO_NOT_TRACK',
] as const;

describe('error reporting', () => {
  const saved: Record<string, string | undefined> = {};
  let tmpDir: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-error-reporting-'));
    process.env.HAR_ERROR_REPORTING_CONFIG_PATH = path.join(tmpDir, 'error-reporting.json');
    process.env.HAR_SENTRY_DSN = DSN;
    delete process.env.HAR_ERROR_REPORTING;
    delete process.env.DO_NOT_TRACK;
    resetErrorReportingForTests();
    jest.clearAllMocks();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    resetErrorReportingForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('resolveErrorReporting', () => {
    it('is off with no DSN, whatever else is set', () => {
      delete process.env.HAR_SENTRY_DSN;
      process.env.HAR_ERROR_REPORTING = '1';
      expect(resolveErrorReporting()).toEqual({
        enabled: false,
        source: 'no-dsn',
        dsnConfigured: false,
      });
    });

    it('defaults to on when a DSN is configured and nobody chose', () => {
      expect(resolveErrorReporting()).toEqual({ enabled: true, source: 'default', dsnConfigured: true });
    });

    it('honours DO_NOT_TRACK over the env override and the saved choice', () => {
      writeErrorReportingPreference(true);
      process.env.HAR_ERROR_REPORTING = 'on';
      process.env.DO_NOT_TRACK = '1';
      expect(resolveErrorReporting()).toMatchObject({ enabled: false, source: 'do-not-track' });
    });

    it('lets HAR_ERROR_REPORTING override the saved choice', () => {
      writeErrorReportingPreference(true);
      process.env.HAR_ERROR_REPORTING = 'off';
      expect(resolveErrorReporting()).toMatchObject({ enabled: false, source: 'env' });
    });

    it('uses the saved choice', () => {
      writeErrorReportingPreference(false);
      expect(resolveErrorReporting()).toMatchObject({ enabled: false, source: 'preference' });
      expect(readErrorReportingPreference().enabled).toBe(false);
    });

    it('keeps the install id and notice when the choice changes', () => {
      const id = getOrCreateInstallId();
      writeErrorReportingPreference(false);
      expect(getOrCreateInstallId()).toBe(id);
      expect(fs.existsSync(getErrorReportingPreferencePath())).toBe(true);
    });
  });

  describe('first-run notice', () => {
    it('prints once, then only records', () => {
      const lines: string[] = [];
      expect(maybeShowErrorReportingNotice({ print: true, write: (l) => lines.push(l) })).toBe(true);
      expect(lines.join('\n')).toContain('har error-reporting off');
      expect(maybeShowErrorReportingNotice({ print: true, write: (l) => lines.push(l) })).toBe(false);
      expect(lines).toHaveLength(2);
    });

    it('is silent when the user already chose, or when there is no DSN', () => {
      const write = jest.fn();
      writeErrorReportingPreference(true);
      expect(maybeShowErrorReportingNotice({ print: true, write })).toBe(false);
      fs.rmSync(getErrorReportingPreferencePath());
      delete process.env.HAR_SENTRY_DSN;
      expect(maybeShowErrorReportingNotice({ print: true, write })).toBe(false);
      expect(write).not.toHaveBeenCalled();
    });

    it('records the notice without printing it for the MCP server', () => {
      const write = jest.fn();
      expect(maybeShowErrorReportingNotice({ print: false, write })).toBe(false);
      expect(write).not.toHaveBeenCalled();
      expect(readErrorReportingPreference().noticeShownAt).toBeDefined();
    });
  });

  describe('reportError', () => {
    it('does nothing and loads no SDK when reporting is off', async () => {
      writeErrorReportingPreference(false);
      expect(initErrorReporting({ surface: 'cli', command: 'env verify', crashHandler: false })).toBe(false);
      await reportError(new Error('boom'));
      expect(initHarSentry).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it('initialises the SDK lazily, tags the command and flushes', async () => {
      const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      expect(initErrorReporting({ surface: 'cli', command: 'env verify', crashHandler: false })).toBe(true);
      expect(initHarSentry).not.toHaveBeenCalled();

      const err = new Error('boom');
      await reportError(err, { tool: 'har_run_verification' });
      await reportError(new Error('again'));
      stderr.mockRestore();

      expect(initHarSentry).toHaveBeenCalledTimes(1);
      expect(initHarSentry.mock.calls[0][0]).toMatchObject({
        dsn: DSN,
        release: expect.stringMatching(/^har@\d+\.\d+\.\d+/),
        userId: getOrCreateInstallId(),
        tags: expect.objectContaining({ surface: 'cli', command: 'env verify' }),
      });
      expect(captureException).toHaveBeenCalledWith(err, { tags: { tool: 'har_run_verification' } });
      expect(flush).toHaveBeenCalledTimes(2);
    });

    it('never throws when the SDK does', async () => {
      captureException.mockImplementationOnce(() => {
        throw new Error('sdk down');
      });
      initErrorReporting({ surface: 'mcp', command: 'mcp', crashHandler: false });
      await expect(reportError(new Error('boom'))).resolves.toBeUndefined();
    });
  });

  describe('stack parsing', () => {
    // The real parser, not the module mock.
    const parse = (jest.requireActual('../src/core/sentry-client') as {
      nodeStackLineParser: typeof nodeStackLineParser;
    }).nodeStackLineParser[1];

    it('parses named, anonymous and async V8 frames', () => {
      expect(parse('    at addWorkUnitLinks (/Users/x/har/dist/index.js:37419:24)')).toMatchObject({
        function: 'addWorkUnitLinks',
        filename: '/Users/x/har/dist/index.js',
        module: 'index',
        lineno: 37419,
        colno: 24,
        in_app: true,
      });
      expect(parse('    at /Users/x/har/dist/index.js:10:5')).toMatchObject({
        function: '?',
        lineno: 10,
      });
      expect(parse('    at async Promise.all (index 0)')).toBeUndefined();
      expect(parse('    at async run (file:///Users/x/a.mjs:1:2)')).toMatchObject({
        function: 'run',
        filename: '/Users/x/a.mjs',
      });
      expect(parse('    at listOnTimeout (node:internal/timers:605:17)')).toMatchObject({ in_app: false });
      expect(parse('Error: boom')).toBeUndefined();
    });
  });

  describe('privacy', () => {
    it('tags at most the two leading command words', () => {
      expect(commandPathFromArgs(['env', 'verify', '3', '--full'])).toBe('env verify');
      expect(commandPathFromArgs(['env', '--repo', '/Users/me/secret'])).toBe('env');
      expect(commandPathFromArgs(['line', 'add', 'git+https://token@host/x'])).toBe('line add');
      expect(commandPathFromArgs(['/Users/me/x'])).toBe('');
      expect(commandPathFromArgs([])).toBe('');
    });

    it('replaces the home directory and drops the host name', () => {
      const home = '/Users/jane.doe';
      expect(scrubPath('/Users/jane.doe/repo/a.ts and /Users/jane.doe/b', home)).toBe('~/repo/a.ts and ~/b');
      const event = scrubEvent(
        {
          type: undefined,
          server_name: 'janes-laptop',
          message: 'failed in /Users/jane.doe/repo',
          exception: {
            values: [
              {
                type: 'Error',
                value: 'ENOENT /Users/jane.doe/repo/.har/stages.json',
                stacktrace: {
                  frames: [{ filename: '/Users/jane.doe/.npm/har/dist/index.js', abs_path: '/Users/jane.doe/x' }],
                },
              },
            ],
          },
          breadcrumbs: [{ message: 'cd /Users/jane.doe' }],
        } as ErrorEvent,
        home,
      );
      expect(event.server_name).toBeUndefined();
      expect(event.message).toBe('failed in ~/repo');
      const exception = event.exception?.values?.[0];
      expect(exception?.value).toBe('ENOENT ~/repo/.har/stages.json');
      expect(exception?.stacktrace?.frames?.[0]).toMatchObject({
        filename: '~/.npm/har/dist/index.js',
        abs_path: '~/x',
      });
      expect(event.breadcrumbs?.[0].message).toBe('cd ~');
    });
  });

  describe('onboarding choice', () => {
    it('does not ask when the build has no DSN', async () => {
      delete process.env.HAR_SENTRY_DSN;
      const ask = jest.fn();
      await expect(resolveErrorReportingChoice({ yes: false }, { interactive: true, ask })).resolves.toBeUndefined();
      expect(ask).not.toHaveBeenCalled();
    });

    it('saves the --error-reporting flag without asking', async () => {
      const ask = jest.fn();
      await expect(
        resolveErrorReportingChoice({ yes: false, errorReporting: 'off' }, { interactive: true, ask }),
      ).resolves.toBe(false);
      expect(ask).not.toHaveBeenCalled();
      expect(resolveErrorReporting()).toMatchObject({ enabled: false, source: 'preference' });
    });

    it('keeps the default with --yes or without a TTY', async () => {
      const ask = jest.fn();
      await expect(resolveErrorReportingChoice({ yes: true }, { interactive: true, ask })).resolves.toBe(true);
      await expect(resolveErrorReportingChoice({ yes: false }, { interactive: false, ask })).resolves.toBe(true);
      expect(ask).not.toHaveBeenCalled();
      expect(readErrorReportingPreference().enabled).toBeUndefined();
    });

    it('asks interactively, offering the current state, and saves the answer', async () => {
      const ask = jest.fn(async () => false);
      await expect(resolveErrorReportingChoice({ yes: false }, { interactive: true, ask })).resolves.toBe(false);
      expect(ask).toHaveBeenCalledWith(true);
      expect(readErrorReportingPreference().enabled).toBe(false);
    });
  });
});
