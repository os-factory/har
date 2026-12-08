/**
 * The `HAR_*` variables HAR 2.0 removed, with what replaces them: the data
 * behind the "Removed environment variables" table of the upgrade guide
 * (docs/.../guides/upgrading-to-2-0.md). A removed variable is ignored without
 * a warning, so `har env maintain` names the ones still set.
 */
export interface RemovedEnvVar {
  name: string;
  /** What to use instead, or why nothing replaces it. */
  instead: string;
}

const group = (names: readonly string[], instead: string): RemovedEnvVar[] => names.map((name) => ({ name, instead }));

export const REMOVED_ENV_VARS: readonly RemovedEnvVar[] = [
  ...group(['HAR_CLOUD_API_URL', 'HAR_CLOUD_API_KEY'], 'har kerno connect, or har telemetry destination add'),
  ...group(['HAR_SYNC_ALLOW_USAGE_VIOLATIONS'], 'none: har control sync no longer relays to Kerno'),
  ...group(
    ['HAR_SYNC_MAX_BATCH_BYTES', 'HAR_SYNC_MAX_BATCH_ROWS', 'HAR_SYNC_OVERLAP_MS'],
    'none: har control sync no longer posts records',
  ),
  ...group(
    ['HAR_CONTROL_READ_PAGE_SIZE', 'HAR_CONTROL_READ_TIMEOUT_MS'],
    'none: nothing reads records back from Mission Control',
  ),
  ...group(
    ['HAR_PORTAL_SYNC_STATE_PATH', 'HAR_OBSERVATION_LEDGER_PATH'],
    'none: records wait in per-destination queues (~/.har/queue/, HAR_INGEST_QUEUE_DIR)',
  ),
  ...group(
    ['HAR_CLAUDE_PROJECTS_DIR', 'HAR_CODEX_SESSIONS_DIR', 'HAR_TRANSCRIPT_CACHE_BYTES', 'HAR_TRANSCRIPT_INDEX_PATH'],
    'none: the transcript and rollout harvest is gone; usage comes from otel-hook',
  ),
  ...group(['HAR_SESSION_KEY'], 'session.id in OTEL_RESOURCE_ATTRIBUTES'),
];
