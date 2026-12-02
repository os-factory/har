/**
 * Parse an on/off environment flag. Returns undefined when unset, empty or unrecognised,
 * so callers can fall through to the next source of truth.
 */
export function parseBooleanEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === '') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (['0', 'false', 'off', 'no', 'disabled'].includes(normalized)) return false;
  if (['1', 'true', 'on', 'yes', 'enabled'].includes(normalized)) return true;
  return undefined;
}
