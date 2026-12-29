const KERNO_API_BY_PORTAL_HOST: Readonly<Record<string, string>> = {
  'portal.kerno.io': 'https://api.kerno.io',
  'app.harhq.com': 'https://api.kerno.io',
  'portal.dev.kerno.io': 'https://api.dev.kerno.io',
  'app.dev.harhq.com': 'https://api.dev.kerno.io',
  // HAR_PORTAL_URL is often set to the API itself in CI; without these it would post to /api/sync there.
  'api.kerno.io': 'https://api.kerno.io',
  'api.dev.kerno.io': 'https://api.dev.kerno.io',
};

/** Whether two portal URLs are one portal: the same address, or two names of a known one (`api.kerno.io` too). */
export function isSamePortal(a: string, b: string): boolean {
  const known = knownKernoApiUrl(a);
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '') || (known !== undefined && known === knownKernoApiUrl(b));
}

/** Where Kerno's portal-api serves the har ingest routes. */
export const KERNO_INGEST_PREFIX = '/api/har/ingest';

/**
 * A Kerno portal API key, created on the portal's API key page. Unlike a
 * `har_ingest_` token from `har kerno connect`, it has no refresh token: when it
 * is rejected, only a new key helps.
 */
export function isPortalApiKey(token: string): boolean {
  return token.startsWith('sk-bf-');
}

/** The API of a portal HAR knows by host; undefined for any other. */
export function knownKernoApiUrl(portalUrl: string): string | undefined {
  try {
    return KERNO_API_BY_PORTAL_HOST[new URL(portalUrl).hostname];
  } catch {
    return undefined;
  }
}

/**
 * The addresses saved on a login when it was made. Nothing in the environment
 * changes them afterwards: a login's key only ever goes to its own portal.
 */
export interface LoginAddresses {
  portalUrl: string;
  /** The portal's API. Absent: a known portal, or one that did not say. */
  apiBaseUrl?: string;
  /** Who gave `apiBaseUrl`: the portal, `connect --api-url`, or `HAR_API_URL` at login. */
  apiBaseSource?: 'portal' | 'flag' | 'env';
  /** Upload address given by `HAR_KERNO_INGEST_URL` at login; it wins over the API's. */
  ingestBaseUrl?: string;
}

/** The API a login uses: the one saved on it, else the known one. */
export function loginApiUrl(login: LoginAddresses): string | undefined {
  return login.apiBaseUrl || knownKernoApiUrl(login.portalUrl);
}

/** Where a login's uploads go: its API's ingest routes, else a guess on the portal's own host. */
export function loginIngestBaseUrl(login: LoginAddresses): string {
  if (login.ingestBaseUrl) return login.ingestBaseUrl;
  const api = loginApiUrl(login);
  return api ? `${api}${KERNO_INGEST_PREFIX}` : `${login.portalUrl.replace(/\/+$/, '')}/ingest`;
}
