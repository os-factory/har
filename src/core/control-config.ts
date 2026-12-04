import { readPortalCredentials } from './portal-credentials';
import {
  displayPortalTargetLabel,
  getActivePortalConnection,
  normalizePortalUrl,
  recordToPortalTarget,
  resolvePortalTarget,
  type PortalTargetResolution,
} from './portal-targets';

/** Default Mission Control API base URL (local Docker Compose). */
export const DEFAULT_CONTROL_API_URL = 'http://localhost:3847';

export const DEFAULT_PORTAL_URL = 'https://portal.kerno.io/har';
export const DEFAULT_DEV_PORTAL_URL = 'https://portal.dev.kerno.io/har';

export function getControlApiUrl(): string {
  return process.env.HAR_CONTROL_API_URL ?? DEFAULT_CONTROL_API_URL;
}

export function isControlEnabled(): boolean {
  return process.env.HAR_CONTROL_DISABLED !== 'true';
}

export type PortalTarget = PortalTargetResolution;

export type PortalUrlSource = 'flag' | 'env' | 'saved' | 'default';

export function resolvePortalUrl(explicit?: string): {
  url: string;
  source: PortalUrlSource;
} {
  const candidates: Array<[string | undefined, PortalUrlSource]> = [
    [explicit, 'flag'],
    [process.env.HAR_PORTAL_URL, 'env'],
    [readPortalCredentials()?.portalUrl, 'saved'],
  ];

  for (const [value, source] of candidates) {
    const url = normalizePortalUrl((value ?? '').trim());
    if (url) return { url, source };
  }

  return { url: DEFAULT_PORTAL_URL, source: 'default' };
}

export function getPortalTarget(repoPath?: string): PortalTarget | null {
  return resolvePortalTarget(repoPath);
}

export function describePortalTarget(target: PortalTarget): string {
  if (target.alias) {
    const record = getActivePortalConnection();
    if (record && recordToPortalTarget(record).identityKey === target.identityKey) {
      return displayPortalTargetLabel(record);
    }
  }
  const workspace = target.workspaceId ? ` (${target.workspaceId})` : '';
  return `${target.url}${workspace}`;
}

const CONTROL_ERROR_BODY_LIMIT = 300;

/**
 * One-line error for a failed Mission Control API call. An unknown route returns the web
 * app's whole HTML page (tens of KB); printing it buries the cause, so HTML bodies are
 * replaced by a short note and other bodies are capped.
 */
export function controlApiErrorMessage(status: number, statusText: string, body: string): string {
  const trimmed = body.trim();
  let detail: string;
  if (/^<(!doctype|html)/i.test(trimmed)) {
    detail = `${statusText || 'error'} (HTML page)`;
  } else if (trimmed.length > CONTROL_ERROR_BODY_LIMIT) {
    detail = `${trimmed.slice(0, CONTROL_ERROR_BODY_LIMIT)}…`;
  } else {
    detail = trimmed || statusText;
  }
  const hint =
    status === 404
      ? ' — this Mission Control does not serve that route; the CLI and Mission Control versions may differ (har control up)'
      : '';
  return `Control API ${status}: ${detail}${hint}`;
}
