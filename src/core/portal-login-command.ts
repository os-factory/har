import { quoteShellArg } from '../utils/shell';
import { DEFAULT_PORTAL_URL, resolvePortalUrl, type PortalUrlSource } from './control-config';
import { isSamePortal } from './portal-hosts';
import { listPortalConnections } from './portal-targets';
import { readDestinations } from './telemetry-destinations';

/** Which portal a login goes to, and the command that logs in to a given one. */

/** An org to log in to: its portal, and its id there when known. */
export interface LoginTarget {
  portalUrl: string;
  workspaceId?: string;
}

/** The portal and org id of a login or destination key (`<portal>#<org id>`). */
export function loginTargetOfKey(key: string): LoginTarget {
  const at = key.indexOf('#');
  return at < 0 ? { portalUrl: key } : { portalUrl: key.slice(0, at), workspaceId: key.slice(at + 1) };
}

/** Orgs with repositories chosen for them and no login: their repositories wait for the next one. */
export function loggedOutOrgs(env: NodeJS.ProcessEnv = process.env): LoginTarget[] {
  try {
    const loggedIn = new Set(listPortalConnections().map((record) => `${record.portalUrl}#${record.workspaceId}`));
    return readDestinations(env).destinations.flatMap((destination) =>
      destination.preset === 'hq' && destination.org && !loggedIn.has(destination.org) && (destination.repositories ?? []).length > 0
        ? [loginTargetOfKey(destination.org)]
        : [],
    );
  } catch {
    return [];
  }
}

export interface PortalChoice {
  /** The portal `connect` uses when nothing else is said, and why. */
  url: string;
  source: PortalUrlSource;
  /** Every portal it could have meant, `url` first: the logins' and the logged-out orgs'. One entry when the portal was named. */
  known: string[];
}

/** The portal of a login: `--portal`, else `HAR_PORTAL_URL`, else the last login's, else the hosted one. */
export function choosePortal(explicit?: string, env: NodeJS.ProcessEnv = process.env): PortalChoice {
  const { url, source } = resolvePortalUrl(explicit);
  const known = [url];
  if (source === 'saved' || source === 'default') {
    for (const { portalUrl } of [...listPortalConnections(), ...loggedOutOrgs(env)]) {
      if (!known.some((other) => isSamePortal(other, portalUrl))) known.push(portalUrl);
    }
  }
  return { url, source, known };
}

/** An org id the portal knows; the CLI makes up `key:`, `slug:`, `manual:` and `legacy:` ones. */
function isPortalOrgId(id: string | undefined): id is string {
  return !!id && !/^(key|slug|manual|legacy):/.test(id);
}

/**
 * The command that logs in to `target`: `har kerno connect --portal <portal>
 * --org <org id>`. Just `har kerno connect` when that opens the hosted portal
 * and this is the one meant.
 */
export function loginCommand(target: LoginTarget, env: NodeJS.ProcessEnv = process.env): string {
  const { url, known } = choosePortal(undefined, env);
  const bare = isSamePortal(target.portalUrl, DEFAULT_PORTAL_URL) && isSamePortal(url, DEFAULT_PORTAL_URL) && known.length === 1;
  if (bare) return 'har kerno connect';
  const org = isPortalOrgId(target.workspaceId) ? ` --org ${quoteShellArg(target.workspaceId)}` : '';
  return `har kerno connect --portal ${quoteShellArg(target.portalUrl)}${org}`;
}

/** The login command of a message about no org in particular: names the portal when a single one waits for a login. */
export function anyLoginCommand(env: NodeJS.ProcessEnv = process.env): string {
  const waiting = loggedOutOrgs(env);
  const portals = [...new Set(waiting.map(({ portalUrl }) => portalUrl))];
  if (portals.length !== 1) return 'har kerno connect';
  return loginCommand(waiting.length === 1 ? waiting[0] : { portalUrl: portals[0] }, env);
}
