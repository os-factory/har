import * as os from 'os';
import type { ErrorEvent } from '@sentry/core';
import { getHarPackageVersion } from './package-version';
import { isReportableError } from './expected-errors';
import {
  getOrCreateInstallId,
  getSentryDsn,
  getSentryEnvironment,
  maybeShowErrorReportingNotice,
  resolveErrorReporting,
} from './error-reporting-config';

export type ErrorReportingSurface = 'cli' | 'mcp';

type SentryModule = typeof import('./sentry-client');

/**
 * The HAR command path for tagging, e.g. `env verify` from `har env verify 3 --full`: at most
 * the first two leading word tokens, so arguments (paths, ids, secrets) never leave the machine.
 */
export function commandPathFromArgs(args: readonly string[]): string {
  const words: string[] = [];
  for (const arg of args) {
    if (words.length === 2 || !/^[a-z][a-z-]*$/.test(arg)) break;
    words.push(arg);
  }
  return words.join(' ');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replace the home directory (which names the user) with `~`. */
export function scrubPath(value: string, home = os.homedir()): string {
  if (!home || home === '/') return value;
  return value.replace(new RegExp(escapeRegExp(home), 'g'), '~');
}

/** beforeSend: drop the host name and the home directory from everything Sentry would send. */
export function scrubEvent<T extends ErrorEvent>(event: T, home = os.homedir()): T {
  delete event.server_name;
  if (event.message) event.message = scrubPath(event.message, home);
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = scrubPath(exception.value, home);
    for (const frame of exception.stacktrace?.frames ?? []) {
      if (frame.filename) frame.filename = scrubPath(frame.filename, home);
      if (frame.abs_path) frame.abs_path = scrubPath(frame.abs_path, home);
      if (frame.module) frame.module = scrubPath(frame.module, home);
    }
  }
  for (const breadcrumb of event.breadcrumbs ?? []) {
    if (breadcrumb.message) breadcrumb.message = scrubPath(breadcrumb.message, home);
  }
  return event;
}

interface ReportingConfig {
  dsn: string;
  surface: ErrorReportingSurface;
  command: string;
}

let config: ReportingConfig | undefined;
let client: Promise<SentryModule | undefined> | undefined;

/**
 * Decide whether this process reports errors, and show the one-time notice. The SDK itself is
 * not loaded here: loading it costs tens of ms, so it only happens in `reportError`, on the
 * failure path. Never throws and never writes to stdout.
 */
export function initErrorReporting(options: {
  surface: ErrorReportingSurface;
  command: string;
  /** Report uncaught exceptions before the process dies (default true; tests turn it off). */
  crashHandler?: boolean;
  /**
   * Show the one-time notice (default true). `har onboard` passes false: it asks the question
   * itself, last, so the notice is neither printed nor recorded as shown.
   */
  notice?: boolean;
}): boolean {
  try {
    if (options.notice !== false) maybeShowErrorReportingNotice({ print: options.surface === 'cli' });
    const state = resolveErrorReporting();
    const dsn = getSentryDsn();
    if (!state.enabled || !dsn) return false;
    config = { dsn, surface: options.surface, command: options.command };
    if (options.crashHandler !== false) installCrashHandler();
    return true;
  } catch {
    config = undefined;
    return false;
  }
}

function loadClient(current: ReportingConfig): Promise<SentryModule | undefined> {
  client ??= (async () => {
    try {
      const Sentry = await import('./sentry-client');
      const version = getHarPackageVersion();
      Sentry.initHarSentry({
        dsn: current.dsn,
        release: `har@${version}`,
        environment: getSentryEnvironment(version),
        userId: getOrCreateInstallId(),
        tags: {
          surface: current.surface,
          command: current.command || '(none)',
          node: process.version,
        },
        beforeSend: (event: ErrorEvent) => scrubEvent(event),
      });
      return Sentry;
    } catch {
      return undefined;
    }
  })();
  return client;
}

/**
 * Report an error HAR caught (top-level CLI failure, command catch, MCP tool crash) and wait,
 * at most `timeoutMs`, for it to be sent. Does nothing when reporting is off, or for a Ctrl+C or
 * a usage mistake (see expected-errors); never throws, so it can't mask the original failure.
 */
export async function reportError(
  err: unknown,
  context: Record<string, string> = {},
  timeoutMs = 2000,
): Promise<void> {
  const current = config;
  if (!current || !isReportableError(err)) return;
  try {
    const Sentry = await loadClient(current);
    if (!Sentry) return;
    Sentry.captureException(err, { tags: context });
    await Sentry.flush(timeoutMs);
  } catch {
    // ignore
  }
}

let crashHandlerInstalled = false;
let crashing = false;

/**
 * Uncaught exceptions (and, on Node ≥ 15, unhandled rejections) would otherwise kill the process
 * before anything is sent. Report, then die the way Node would: stack on stderr, exit 1.
 */
function installCrashHandler(): void {
  if (crashHandlerInstalled) return;
  crashHandlerInstalled = true;
  process.on('uncaughtException', (err: unknown, origin: string) => {
    const die = (): never => {
      process.stderr.write(`${err instanceof Error && err.stack ? err.stack : String(err)}\n`);
      process.exit(1);
    };
    if (crashing) die();
    crashing = true;
    void reportError(err, { mechanism: origin }).finally(die);
  });
}

/** Test hook: forget the reporting state. */
export function resetErrorReportingForTests(): void {
  config = undefined;
  client = undefined;
}
