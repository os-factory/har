import { INGEST_V2_PATHS, ingestUrl } from '../harness/schema';
import { getControlApiUrl, isControlEnabled } from './control-config';
import { getControlImageRef } from './control-image';
import { startMissionControl } from './control-lifecycle';
import { isControlApiReachable, waitForControlApi } from './control-sync';
import { ensureDefaultTelemetryPreference, isTelemetryEnabled } from './telemetry-config';

export interface EnsureTelemetryResult {
  telemetryEnabled: boolean;
  controlEnabled: boolean;
  apiUrl: string;
  reachable: boolean;
  started: boolean;
  otelReady: boolean;
  message?: string;
  warning?: string;
}

/**
 * Whether a reachable Mission Control takes ingest v2 records: `v1` when it
 * answers `GET /api/v2/capabilities` with 404, 405 or 501 (a 1.x Mission
 * Control has no such route), `v2` on a 2xx, `unknown` otherwise. Never throws.
 */
export async function probeControlIngestV2(apiUrl: string, timeoutMs = 2000): Promise<'v1' | 'v2' | 'unknown'> {
  try {
    const response = await fetch(ingestUrl(`${apiUrl.replace(/\/+$/, '')}/api`, INGEST_V2_PATHS.capabilities), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404 || response.status === 405 || response.status === 501) return 'v1';
    return response.ok ? 'v2' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * What to run when a reachable Mission Control is 1.x. Launch reports it and
 * never replaces it: recreating the container (`docker rm -f`) and the first
 * start on the new image, which migrates the database, are the user's call,
 * and parallel launches would race on them.
 */
export function outdatedControlWarning(apiUrl: string): string {
  return (
    `Mission Control at ${apiUrl} runs a 1.x version, which does not take HAR 2.0 records: ` +
    'they wait in ~/.har/queue/ until it is upgraded. Run: har control up ' +
    `(starts ${getControlImageRef()} and migrates its database in place, keeping a backup)`
  );
}

/**
 * When telemetry is on, ensure Mission Control is reachable so agents can export OTLP.
 * Does not start MC when telemetry is off. A reachable 1.x Mission Control is
 * reported in `warning`, never replaced.
 */
export async function ensureTelemetryInfrastructure(options?: {
  startIfNeeded?: boolean;
}): Promise<EnsureTelemetryResult> {
  const apiUrl = getControlApiUrl();
  ensureDefaultTelemetryPreference();
  const telemetryEnabled = isTelemetryEnabled();
  const controlEnabled = isControlEnabled();
  const startIfNeeded = options?.startIfNeeded !== false;

  if (!telemetryEnabled) {
    return {
      telemetryEnabled: false,
      controlEnabled,
      apiUrl,
      reachable: false,
      started: false,
      otelReady: false,
      message: 'Telemetry is off — Mission Control will not be auto-started. Enable with: har telemetry enable',
    };
  }

  if (!controlEnabled) {
    return {
      telemetryEnabled: true,
      controlEnabled: false,
      apiUrl,
      reachable: false,
      started: false,
      otelReady: false,
      warning:
        'Telemetry is on but HAR_CONTROL_DISABLED=true — cannot start Mission Control. Unset it or run har control up manually.',
    };
  }

  if (await isControlApiReachable(apiUrl)) {
    const ingest = await probeControlIngestV2(apiUrl);
    return {
      telemetryEnabled: true,
      controlEnabled: true,
      apiUrl,
      reachable: true,
      started: false,
      otelReady: true,
      message: `Telemetry on — Mission Control reachable at ${apiUrl}`,
      ...(ingest === 'v1' ? { warning: outdatedControlWarning(apiUrl) } : {}),
    };
  }

  if (!startIfNeeded || process.env.NODE_ENV === 'test') {
    return {
      telemetryEnabled: true,
      controlEnabled: true,
      apiUrl,
      reachable: false,
      started: false,
      otelReady: false,
      warning: `Telemetry on but Mission Control is not reachable at ${apiUrl}. Run: har control up`,
    };
  }

  try {
    const { code, reason } = await startMissionControl({ detach: true });
    if (code !== 0) {
      return {
        telemetryEnabled: true,
        controlEnabled: true,
        apiUrl,
        reachable: false,
        started: false,
        otelReady: false,
        warning: reason
          ? `Telemetry on — Mission Control not started: ${reason}. otel-hook queues what it cannot send and retries on later hooks.`
          : `Telemetry on — failed to start Mission Control (exit ${code}). otel-hook queues what it cannot send and retries on later hooks. Fix Docker / run: har control up`,
      };
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      telemetryEnabled: true,
      controlEnabled: true,
      apiUrl,
      reachable: false,
      started: false,
      otelReady: false,
      warning: `Telemetry on — could not start Mission Control (${detail}). OTEL export skipped. Run: har control up`,
    };
  }

  const ready = await waitForControlApi(apiUrl, 90_000);
  if (!ready) {
    return {
      telemetryEnabled: true,
      controlEnabled: true,
      apiUrl,
      reachable: false,
      started: true,
      otelReady: false,
      warning: `Telemetry on — started Mission Control but API did not become ready at ${apiUrl}. OTEL export skipped for now.`,
    };
  }

  return {
    telemetryEnabled: true,
    controlEnabled: true,
    apiUrl,
    reachable: true,
    started: true,
    otelReady: true,
    message: `Telemetry on — started Mission Control at ${apiUrl}`,
  };
}
