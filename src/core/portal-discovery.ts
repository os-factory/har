import { PORTAL_DOCUMENT_PATH, PortalDocumentSchema } from '../harness/schema';
import { HarUsageError } from './expected-errors';
import { knownKernoApiUrl, type LoginAddresses } from './portal-hosts';
import { listPortalConnections, normalizePortalUrl } from './portal-targets';
import { apiUrlFromEnv, ingestUrlFromEnv } from './telemetry-destinations';

/**
 * Where the API of the portal being logged in to is: `--api-url`, `HAR_API_URL`,
 * what the portal itself says at `/.well-known/har.json`, the hosts HAR knows,
 * then what an earlier login to that portal found. Never sends a credential.
 */

const DISCOVERY_TIMEOUT_MS = 3_000;
const MAX_DOCUMENT_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;

/**
 * `flag`: `--api-url`. `env`: `HAR_API_URL`. `portal`: its document. `known`:
 * HAR's own table. `saved`: an earlier login to it. `none`: nobody says.
 */
export type PortalApiSource = 'flag' | 'env' | 'portal' | 'known' | 'saved' | 'none';

export interface PortalApi {
  /** Without a trailing slash; undefined when `source` is `none`. */
  apiBaseUrl?: string;
  source: PortalApiSource;
  /** `HAR_KERNO_INGEST_URL`: where this login uploads, whatever its API. */
  ingestBaseUrl?: string;
  /** What the login keeps. HAR's own table is read again each time, not saved. */
  store: Omit<LoginAddresses, 'portalUrl'>;
  /** Why the portal's document was not used, when it was not. */
  detail?: string;
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * An API base URL safe to send a key to: https (http on this machine only), no
 * credentials, query or fragment. Returned without a trailing slash; throws a
 * {@link HarUsageError} that starts with `from`.
 */
export function parseApiBaseUrl(raw: string, from: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HarUsageError(`${from}: the API address is not a URL`);
  }
  // Never print the URL itself before this check: it may hold a password.
  if (url.username || url.password) throw new HarUsageError(`${from}: the API address carries credentials`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname))) {
    throw new HarUsageError(`${from}: the API address ${url.origin} must use https (http only on localhost)`);
  }
  if (url.search || url.hash) throw new HarUsageError(`${from}: the API address has a query or a fragment`);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

async function readLimited(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > MAX_DOCUMENT_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
}

/** The portal's document, or why there is none. */
async function fetchDocument(portalUrl: string, fetchImpl: typeof fetch): Promise<{ text: string } | { detail: string }> {
  const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  let url = new URL(PORTAL_DOCUMENT_PATH, portalUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(url.href, { headers: { accept: 'application/json' }, redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      const next = location ? new URL(location, url) : undefined;
      if (!next || next.origin !== url.origin) return { detail: 'redirects to another address' };
      url = next;
      continue;
    }
    if (!response.ok) return { detail: `HTTP ${response.status}` };
    const text = await readLimited(response);
    return text === undefined ? { detail: 'the document is too large' } : { text };
  }
  return { detail: 'too many redirects' };
}

/**
 * Ask `portalUrl` where its API is. A portal that does not answer, or answers
 * something else, is no error; one that names an unsafe address is (throws).
 */
export async function discoverPortalApi(
  portalUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ apiBaseUrl: string } | { detail: string }> {
  let answer: Awaited<ReturnType<typeof fetchDocument>>;
  try {
    answer = await fetchDocument(portalUrl, fetchImpl);
  } catch (err) {
    return { detail: err instanceof Error && err.name === 'TimeoutError' ? 'no answer in time' : 'not reachable' };
  }
  if ('detail' in answer) return answer;
  let raw: unknown;
  try {
    raw = JSON.parse(answer.text);
  } catch {
    return { detail: 'the answer is not JSON' };
  }
  const parsed = PortalDocumentSchema.safeParse(raw);
  if (!parsed.success) return { detail: 'the answer is not a har.json document' };
  return { apiBaseUrl: parseApiBaseUrl(parsed.data.apiBaseUrl, `${portalUrl}${PORTAL_DOCUMENT_PATH}`) };
}

/**
 * Where the login being made to `portalUrl` finds its API (see the top of this
 * file for the order). The variables apply here and nowhere else: what they give
 * is saved on this login, and a later login without them looks again.
 */
export async function resolvePortalApi(
  portalUrl: string,
  options: { apiUrl?: string; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<PortalApi> {
  if (options.apiUrl) {
    const apiBaseUrl = parseApiBaseUrl(options.apiUrl, '--api-url');
    return { apiBaseUrl, source: 'flag', store: { apiBaseUrl, apiBaseSource: 'flag' } };
  }
  const env = options.env ?? process.env;
  const ingestBaseUrl = ingestUrlFromEnv(env);
  const upload = ingestBaseUrl ? { ingestBaseUrl } : {};
  const fromEnv = apiUrlFromEnv(env);
  if (fromEnv) {
    return { apiBaseUrl: fromEnv, source: 'env', ...upload, store: { apiBaseUrl: fromEnv, apiBaseSource: 'env', ...upload } };
  }
  const discovered = await discoverPortalApi(portalUrl, options.fetchImpl ?? fetch);
  if ('apiBaseUrl' in discovered) {
    const { apiBaseUrl } = discovered;
    return { apiBaseUrl, source: 'portal', ...upload, store: { apiBaseUrl, apiBaseSource: 'portal', ...upload } };
  }
  const { detail } = discovered;
  const known = knownKernoApiUrl(portalUrl);
  if (known) return { apiBaseUrl: known, source: 'known', detail, ...upload, store: upload };
  const saved = listPortalConnections()
    .filter((record) => record.portalUrl === normalizePortalUrl(portalUrl))
    .reverse()
    .find((record) => record.apiBaseUrl && record.apiBaseSource !== 'env');
  if (saved?.apiBaseUrl) {
    const { apiBaseUrl, apiBaseSource } = saved;
    return { apiBaseUrl, source: 'saved', detail, ...upload, store: { apiBaseUrl, apiBaseSource, ...upload } };
  }
  return { source: 'none', detail, ...upload, store: upload };
}
