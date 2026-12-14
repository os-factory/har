import * as http from 'http';
import * as os from 'os';
import { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import { spawn } from 'child_process';

import { PortalCredentials } from './portal-credentials';
import { renderLoginPage } from './portal-login-page';

const CALLBACK_PATH = '/callback';
const LOGIN_TIMEOUT_MS = 3 * 60_000;

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Caller prints the URL so the user can open it manually.
  }
}

export type PortalLoginResult = PortalCredentials;

/** The user pressed Cancel on the portal's Authorize page (`error=access_denied`). */
export class PortalLoginDeniedError extends Error {
  constructor() {
    super('Authorization cancelled in the browser');
    this.name = 'PortalLoginDeniedError';
  }
}

const MACHINE_NAME_MAX = 64;

/**
 * The name the portal's Authorize page shows for this machine: `HAR_MACHINE_NAME`
 * when set (empty sends none), else the first label of the host name, so
 * `runner-12.build.corp.example` sends `runner-12` (and `Maxis-Mac.local` sends `Maxis-Mac`).
 * Kept to what the portal accepts — letters, digits, space and `._()'-`, at most
 * 64 characters; null when nothing is left.
 */
export function cliMachineName(
  env: NodeJS.ProcessEnv = process.env,
  hostname: () => string = os.hostname,
): string | null {
  const override = env.HAR_MACHINE_NAME;
  let raw: string;
  if (override !== undefined) {
    raw = override;
  } else {
    try {
      raw = hostname().split('.')[0] ?? '';
    } catch {
      return null;
    }
  }
  const cleaned = raw
    .replace(/[^\p{L}\p{N} ._()'-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MACHINE_NAME_MAX)
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

/** Where the browser lands after the loopback callback: the portal's done page, or null to answer with HTML. */
export function cliLoginDoneUrl(portalUrl: string, outcome: 'ok' | 'denied'): string | null {
  const base = portalUrl.trim().replace(/\/+$/, '');
  if (!base) return null;
  let parsed: URL;
  try {
    parsed = new URL(`${base}/cli/login/done`);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  parsed.search = outcome === 'denied' ? '?status=denied' : '';
  parsed.hash = '';
  // href, not the raw string: it punycodes the host and escapes the path, so the
  // Location header never carries a character writeHead rejects.
  return parsed.href;
}

function answerHtml(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
  res.end(html);
}

function answerDone(
  res: http.ServerResponse,
  portalUrl: string,
  outcome: 'ok' | 'denied',
  fallbackHtml: string,
): void {
  const location = cliLoginDoneUrl(portalUrl, outcome);
  if (location) {
    try {
      res.writeHead(302, { Location: location, Connection: 'close' });
      res.end();
      return;
    } catch {
      // A header writeHead refuses: nothing was sent yet, so answer with the page instead.
    }
  }
  answerHtml(res, 200, fallbackHtml);
}

export type LoginViaBrowserOptions = {
  openUrl?: (url: string) => void;
  repos?: string[];
  /** Overrides {@link cliMachineName}; null sends no machine name. */
  machineName?: string | null;
  /** The org the portal's Authorize page preselects (`org=`); the user can still pick another. */
  org?: string;
};

const REPOS_QUERY_BUDGET = 1800;

export function encodeCliReposQuery(repos: string[]): string | null {
  const unique = [...new Set(repos.filter((repo) => repo.trim().length > 0))];
  if (unique.length === 0) return null;
  const encoded = encodeURIComponent(JSON.stringify(unique));
  if (encoded.length > REPOS_QUERY_BUDGET) return null;
  return encoded;
}

export async function loginViaBrowser(
  portalUrl: string,
  openUrlOrOptions: ((url: string) => void) | LoginViaBrowserOptions = openBrowser,
): Promise<PortalLoginResult> {
  const options: LoginViaBrowserOptions =
    typeof openUrlOrOptions === 'function' ? { openUrl: openUrlOrOptions } : openUrlOrOptions;
  const openUrl = options.openUrl ?? openBrowser;
  const state = randomUUID();

  return new Promise<PortalLoginResult>((resolve, reject) => {
    let timer: NodeJS.Timeout;
    const server = http.createServer((req, res) => {
      const requestUrl = new URL(req.url ?? '', 'http://127.0.0.1');
      if (requestUrl.pathname !== CALLBACK_PATH) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const token = requestUrl.searchParams.get('token');
      const returnedState = requestUrl.searchParams.get('state');
      const workspace = requestUrl.searchParams.get('workspace') ?? undefined;
      const workspaceId = requestUrl.searchParams.get('workspaceId') ?? undefined;
      const workspaceSlug =
        requestUrl.searchParams.get('workspaceSlug') ?? workspace ?? undefined;
      const email = requestUrl.searchParams.get('email') ?? undefined;
      const refreshToken = requestUrl.searchParams.get('refreshToken') ?? undefined;
      const expiresAt = requestUrl.searchParams.get('expiresAt') ?? undefined;

      if (returnedState !== state) {
        answerHtml(res, 400, renderLoginPage({ outcome: 'failure' }));
        cleanup();
        reject(new Error('state mismatch'));
        return;
      }

      const loginError = requestUrl.searchParams.get('error');
      if (loginError === 'access_denied') {
        answerDone(res, portalUrl, 'denied', renderLoginPage({ outcome: 'cancelled' }));
        cleanup();
        reject(new PortalLoginDeniedError());
        return;
      }
      if (loginError !== null || !token) {
        answerHtml(res, 400, renderLoginPage({ outcome: 'failure' }));
        cleanup();
        reject(
          new Error(loginError !== null ? `the portal returned error ${loginError.slice(0, 100)}` : 'missing token'),
        );
        return;
      }

      const workspaceName =
        requestUrl.searchParams.get('workspaceName') ??
        requestUrl.searchParams.get('organizationName') ??
        workspace ??
        undefined;

      answerDone(res, portalUrl, 'ok', renderLoginPage({ outcome: 'success', workspaceName, email }));
      cleanup();
      resolve({
        portalUrl,
        token,
        workspace: workspaceSlug ?? workspace,
        workspaceSlug,
        workspaceName,
        workspaceId,
        email,
        refreshToken,
        expiresAt,
        createdAt: new Date().toISOString(),
      });
    });

    const cleanup = () => {
      clearTimeout(timer);
      server.close();
      // Answers say Connection: close; this drops any keep-alive or half-open socket left behind.
      server.closeIdleConnections?.();
    };

    server.on('error', (err) => {
      cleanup();
      reject(err);
    });

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const callback = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
      const reposQuery = encodeCliReposQuery(options.repos ?? []);
      const machine = options.machineName === undefined ? cliMachineName() : options.machineName;
      const loginUrl = `${portalUrl.trim().replace(/\/+$/, '')}/cli/login?callback=${encodeURIComponent(callback)}&state=${state}${
        reposQuery ? `&repos=${reposQuery}` : ''
      }${machine ? `&machine=${encodeURIComponent(machine)}` : ''}${
        options.org ? `&org=${encodeURIComponent(options.org)}` : ''
      }`;
      openUrl(loginUrl);
      process.stderr.write(
        `${
          machine
            ? `Machine name sent to Kerno: ${machine} (change it with HAR_MACHINE_NAME=<name>; HAR_MACHINE_NAME= sends none)`
            : 'No machine name sent to Kerno (set one with HAR_MACHINE_NAME=<name>)'
        }\nOpening ${loginUrl}\nIf your browser did not open, paste that URL.\n`,
      );
      timer = setTimeout(() => {
        cleanup();
        server.closeAllConnections?.();
        reject(new Error('timed out'));
      }, LOGIN_TIMEOUT_MS);
    });
  });
}
