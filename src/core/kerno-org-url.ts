import { HarUsageError } from './expected-errors';

/**
 * `har onboard --kerno <url>`: the Kerno portal and org onboarding was started
 * from. The URL is the org's portal page as the portal shows it,
 * `https://portal.kerno.io/<orgId>`: its origin is the portal, its first path
 * segment the org. A bare origin means "this portal, whichever org".
 */
export interface KernoOrgTarget {
  /** The portal's origin, e.g. `https://portal.kerno.io` (no path, no trailing slash). */
  portalUrl: string;
  /** The org id from the first path segment, when the URL names one. */
  orgId?: string;
}

/** Hosts a local dev portal runs on: the only ones `--kerno` accepts over plain http. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/** Parse a `--kerno` value; throws a {@link HarUsageError} saying what is wrong. */
export function parseKernoOrgUrl(raw: string): KernoOrgTarget {
  const value = raw.trim();
  const example = 'https://portal.kerno.io/<orgId>';
  if (!value) throw new HarUsageError(`--kerno needs the org's portal URL, e.g. ${example}`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HarUsageError(`--kerno: "${value}" is not a URL. Pass the org's portal URL, e.g. ${example}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new HarUsageError(`--kerno: "${value}" is not an http(s) URL. Pass the org's portal URL, e.g. ${example}`);
  }
  if (url.protocol === 'http:' && !LOCAL_HOSTS.has(url.hostname)) {
    throw new HarUsageError(
      `--kerno: "${value}" uses http; only a local portal (localhost or 127.0.0.1) may. Use https, e.g. ${example}`,
    );
  }
  if (url.username || url.password) {
    throw new HarUsageError(`--kerno: "${value}" carries credentials; pass the org's portal URL only, e.g. ${example}`);
  }
  const first = url.pathname.split('/').find((segment) => segment.length > 0);
  let orgId: string | undefined;
  if (first) {
    try {
      orgId = decodeURIComponent(first).trim() || undefined;
    } catch {
      throw new HarUsageError(`--kerno: "${value}" has an unreadable org id in its path`);
    }
  }
  return { portalUrl: url.origin, ...(orgId ? { orgId } : {}) };
}

/** How the target reads in one line: `org <id> @ <host>`, or the host alone. */
export function describeKernoOrgTarget(target: KernoOrgTarget): string {
  const host = new URL(target.portalUrl).host;
  return target.orgId ? `org ${target.orgId} @ ${host}` : host;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * The active connection already is the target: the same portal origin and,
 * when the target names an org, that org. Then onboarding reuses it; otherwise
 * it signs in again, to the target.
 */
export function kernoConnectionMatches(
  connection: { portalUrl: string; workspaceId: string } | null,
  target: KernoOrgTarget,
): boolean {
  if (!connection) return false;
  if (originOf(connection.portalUrl) !== target.portalUrl) return false;
  return target.orgId === undefined || connection.workspaceId === target.orgId;
}
