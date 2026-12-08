import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseBoolean } from '../utils/parse-boolean';

/**
 * Error reporting sends CLI / MCP crashes to the Sentry project the binary was built for.
 * The DSN is set at build time (`HAR_SENTRY_DSN=… npm run build`, see scripts/build.mjs):
 * the published npm package reports to the HAR maintainers, and a source build without one
 * reports nowhere. It is a different thing from `har telemetry`, which only ever exports
 * to the user's local Mission Control.
 */
declare const __HAR_SENTRY_DSN__: string | undefined;

export interface ErrorReportingPreference {
  /** Absent until the user chooses: reporting then defaults to on. */
  enabled?: boolean;
  /** Random id that lets Sentry count affected installs; carries nothing about the user. */
  installId?: string;
  noticeShownAt?: string;
  updatedAt?: string;
}

export type ErrorReportingSource =
  | 'no-dsn'
  | 'do-not-track'
  | 'env'
  | 'preference'
  | 'default';

export interface ErrorReportingState {
  enabled: boolean;
  source: ErrorReportingSource;
  dsnConfigured: boolean;
}

/**
 * The DSN baked in at build time. When running from source (tsx / jest) there is no build
 * step, so `HAR_SENTRY_DSN` at runtime stands in for it.
 */
export function getSentryDsn(): string | undefined {
  const built = typeof __HAR_SENTRY_DSN__ === 'string' ? __HAR_SENTRY_DSN__ : undefined;
  if (built !== undefined) return built.trim() || undefined;
  return process.env.HAR_SENTRY_DSN?.trim() || undefined;
}

export function getErrorReportingPreferencePath(): string {
  if (process.env.HAR_ERROR_REPORTING_CONFIG_PATH) {
    return path.resolve(process.env.HAR_ERROR_REPORTING_CONFIG_PATH);
  }
  return path.join(os.homedir(), '.har', 'error-reporting.json');
}

export function readErrorReportingPreference(): ErrorReportingPreference {
  try {
    const raw = JSON.parse(
      fs.readFileSync(getErrorReportingPreferencePath(), 'utf8'),
    ) as Record<string, unknown>;
    return {
      ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
      ...(typeof raw.installId === 'string' ? { installId: raw.installId } : {}),
      ...(typeof raw.noticeShownAt === 'string' ? { noticeShownAt: raw.noticeShownAt } : {}),
      ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    };
  } catch {
    return {};
  }
}

function writePreference(preference: ErrorReportingPreference): ErrorReportingPreference {
  const preferencePath = getErrorReportingPreferencePath();
  fs.mkdirSync(path.dirname(preferencePath), { recursive: true });
  fs.writeFileSync(preferencePath, `${JSON.stringify(preference, null, 2)}\n`);
  return preference;
}

export function writeErrorReportingPreference(enabled: boolean): ErrorReportingPreference {
  return writePreference({
    ...readErrorReportingPreference(),
    enabled,
    updatedAt: new Date().toISOString(),
  });
}

/** DO_NOT_TRACK=1 (consoledonottrack.com) opts out of every reporting tool at once. */
function doNotTrack(): boolean {
  return parseBoolean(process.env.DO_NOT_TRACK) === true;
}

/** Effective state: no DSN → DO_NOT_TRACK → HAR_ERROR_REPORTING → ~/.har/error-reporting.json → on. */
export function resolveErrorReporting(): ErrorReportingState {
  const dsnConfigured = getSentryDsn() !== undefined;
  if (!dsnConfigured) return { enabled: false, source: 'no-dsn', dsnConfigured };
  if (doNotTrack()) return { enabled: false, source: 'do-not-track', dsnConfigured };
  const envOverride = parseBoolean(process.env.HAR_ERROR_REPORTING);
  if (envOverride !== undefined) return { enabled: envOverride, source: 'env', dsnConfigured };
  const preference = readErrorReportingPreference();
  if (preference.enabled !== undefined) {
    return { enabled: preference.enabled, source: 'preference', dsnConfigured };
  }
  return { enabled: true, source: 'default', dsnConfigured };
}

export const ERROR_REPORTING_NOTICE = [
  'HAR sends anonymous crash reports (error, stack trace, HAR command, version, OS) to the HAR maintainers.',
  'No arguments, file contents or prompts are sent. Opt out: har error-reporting off  (or DO_NOT_TRACK=1)',
] as const;

/**
 * Tell the user once that reporting is on by default. Only relevant when it is on because
 * nobody chose yet; written to stderr so stdout (`--json`, MCP stdio) stays clean. `print: false`
 * records the notice without printing it (the MCP server has no terminal to show it on).
 */
export function maybeShowErrorReportingNotice(
  options: { print: boolean; write?: (line: string) => void },
): boolean {
  const state = resolveErrorReporting();
  if (!state.enabled || state.source !== 'default') return false;
  const preference = readErrorReportingPreference();
  if (preference.noticeShownAt) return false;
  try {
    writePreference({ ...preference, noticeShownAt: new Date().toISOString() });
  } catch {
    return false;
  }
  if (!options.print) return false;
  const write = options.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  for (const line of ERROR_REPORTING_NOTICE) write(line);
  return true;
}

/** Stable anonymous id for this install, created on first use. */
export function getOrCreateInstallId(): string {
  const preference = readErrorReportingPreference();
  if (preference.installId) return preference.installId;
  const installId = randomUUID();
  try {
    writePreference({ ...preference, installId });
  } catch {
    // An unwritable home still gets a per-process id.
  }
  return installId;
}

/**
 * The Sentry environment for this process, so a laptop or a prerelease never shows as production:
 * `HAR_SENTRY_ENVIRONMENT` if set; `development` when running unbuilt or from a HAR source checkout
 * (the package root is a git checkout); the prerelease channel of `version` (`2.0.0-next.23` → `next`);
 * otherwise `production`.
 */
export function getSentryEnvironment(
  version: string,
  options: { packageRoot?: string; built?: boolean } = {},
): string {
  const override = process.env.HAR_SENTRY_ENVIRONMENT?.trim();
  if (override) return override;
  const built = options.built ?? typeof __HAR_SENTRY_DSN__ === 'string';
  const packageRoot = options.packageRoot ?? findPackageRoot();
  if (!built || (packageRoot !== undefined && fs.existsSync(path.join(packageRoot, '.git')))) {
    return 'development';
  }
  const channel = /^\d+\.\d+\.\d+-([A-Za-z][0-9A-Za-z-]*)/.exec(version)?.[1];
  return channel ?? 'production';
}

/** The directory holding HAR's package.json: `dist/..` when bundled, `src/core/../..` from source. */
function findPackageRoot(): string | undefined {
  return [path.resolve(__dirname, '..'), path.resolve(__dirname, '..', '..')].find((dir) =>
    fs.existsSync(path.join(dir, 'package.json')),
  );
}
