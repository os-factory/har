import {
  TELEMETRY_LEVEL_DESCRIPTIONS,
  type TelemetryLevel,
} from '../core/telemetry-config';

/** Choices for the telemetry depth question, most detailed first. */
export function telemetryLevelChoices(): { name: string; value: TelemetryLevel; short: string }[] {
  return TELEMETRY_LEVEL_DESCRIPTIONS.map((entry) => ({
    name: `${entry.label} — ${entry.summary}`,
    value: entry.level,
    short: entry.label,
  }));
}
