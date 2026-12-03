import type { Argv } from 'yargs';
import {
  ERROR_REPORTING_NOTICE,
  getErrorReportingPreferencePath,
  readErrorReportingPreference,
  resolveErrorReporting,
  writeErrorReportingPreference,
} from '../../core/error-reporting-config';
import { header, info, success, warn } from '../../utils/logging';

const SOURCE_LABELS = {
  'no-dsn': 'this build has no Sentry DSN (source build) — nothing is ever sent',
  'do-not-track': 'DO_NOT_TRACK is set',
  env: 'HAR_ERROR_REPORTING override',
  preference: 'your saved choice',
  default: 'default (on until you opt out)',
} as const;

function handleStatus(argv: { json: boolean }): void {
  const state = resolveErrorReporting();
  const preference = readErrorReportingPreference();
  if (argv.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          enabled: state.enabled,
          source: state.source,
          dsnConfigured: state.dsnConfigured,
          preferencePath: getErrorReportingPreferencePath(),
          preference: preference.enabled ?? null,
          updatedAt: preference.updatedAt ?? null,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  header('har error-reporting status');
  info(`Enabled:    ${state.enabled ? 'yes' : 'no'} (${SOURCE_LABELS[state.source]})`);
  info(`Preference: ${getErrorReportingPreferencePath()}`);
  for (const line of ERROR_REPORTING_NOTICE) info(line);
}

function handleSet(enabled: boolean): void {
  header(`har error-reporting ${enabled ? 'on' : 'off'}`);
  writeErrorReportingPreference(enabled);
  success(enabled ? 'Error reporting enabled.' : 'Error reporting disabled.');
  const state = resolveErrorReporting();
  if (state.enabled !== enabled) {
    warn(`Saved, but still ${state.enabled ? 'on' : 'off'}: ${SOURCE_LABELS[state.source]}.`);
  }
}

export const errorReportingCommand = {
  command: 'error-reporting',
  describe: 'Anonymous crash reports to the HAR maintainers (status | on | off)',
  builder: (yargs: Argv) =>
    yargs
      .command(
        'status',
        'Show whether crash reports are sent and why',
        (y: Argv) =>
          y.option('json', { type: 'boolean', default: false, describe: 'Structured JSON output' }),
        (argv: { json: boolean }) => handleStatus(argv),
      )
      .command('on', 'Send anonymous crash reports', {}, () => handleSet(true))
      .command('off', 'Stop sending crash reports', {}, () => handleSet(false))
      .demandCommand(1, 'Specify a subcommand: status | on | off'),
  handler: () => {},
};
