import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import {
  cliLoginDoneUrl,
  cliMachineName,
  encodeCliReposQuery,
  loginViaBrowser,
  PortalLoginDeniedError,
} from '../src/core/portal-login';
import { resolvePortalUrl } from '../src/core/control-config';
import { renderLoginPage } from '../src/core/portal-login-page';

type CallbackResponse = { status: number; contentType: string; body: string };

type CallbackAnswer = { status: number; location?: string; body: string };

/** Hits the loopback callback with raw query params and reports how it answered the browser. */
function answerOf(loginUrl: string, params: Record<string, string>): Promise<CallbackAnswer> {
  const url = new URL(loginUrl, 'http://no-portal.invalid');
  const callback = url.searchParams.get('callback') as string;
  const query = new URLSearchParams({ state: url.searchParams.get('state') as string, ...params });
  if (params.state === '') query.delete('state'); // '' stands for "no state parameter at all"
  return new Promise((resolve, reject) => {
    http
      .get(`${callback}?${query.toString()}`, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, ...(res.headers.location ? { location: res.headers.location } : {}), body }),
        );
      })
      .on('error', reject);
  });
}

/** Runs a login whose browser answers with `params`; resolves the login outcome and the browser's answer. */
async function loginWith(
  portalUrl: string,
  params: Record<string, string>,
): Promise<{ outcome: PromiseSettledResult<unknown>; answer: CallbackAnswer }> {
  let answer!: Promise<CallbackAnswer>;
  const login = loginViaBrowser(portalUrl, {
    machineName: null,
    openUrl: (url) => {
      answer = answerOf(url, params);
    },
  });
  const [outcome] = await Promise.allSettled([login]);
  return { outcome, answer: await answer };
}

function hitCallback(
  loginUrl: string,
  opts: {
    token?: string;
    state?: string;
    workspace?: string;
    workspaceId?: string;
    workspaceName?: string;
    email?: string;
    refreshToken?: string;
    expiresAt?: string;
    targets?: string;
  },
  onResponse?: (response: CallbackResponse) => void,
): void {
  const url = new URL(loginUrl);
  const callback = url.searchParams.get('callback') as string;
  const params = new URLSearchParams();
  if (opts.token) params.set('token', opts.token);
  params.set('state', opts.state ?? (url.searchParams.get('state') as string));
  if (opts.workspace) params.set('workspace', opts.workspace);
  if (opts.workspaceId) params.set('workspaceId', opts.workspaceId);
  if (opts.workspaceName) params.set('workspaceName', opts.workspaceName);
  if (opts.email) params.set('email', opts.email);
  if (opts.refreshToken) params.set('refreshToken', opts.refreshToken);
  if (opts.expiresAt) params.set('expiresAt', opts.expiresAt);
  if (opts.targets) params.set('targets', opts.targets);
  http.get(`${callback}?${params.toString()}`, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => (body += chunk));
    res.on('end', () =>
      onResponse?.({
        status: res.statusCode ?? 0,
        contentType: String(res.headers['content-type'] ?? ''),
        body,
      }),
    );
  });
}

describe('loginViaBrowser', () => {
  it('captures the token from the loopback callback', async () => {
    const creds = await loginViaBrowser('https://portal.example.com', (url) =>
      hitCallback(url, { token: 'har_ingest_abc', workspace: 'acme' }),
    );
    expect(creds).toMatchObject({
      portalUrl: 'https://portal.example.com',
      token: 'har_ingest_abc',
      workspace: 'acme',
    });
  });

  it('captures the stable workspace id from FE-1646 callbacks', async () => {
    const creds = await loginViaBrowser('https://portal.example.com', (url) =>
      hitCallback(url, {
        token: 'har_ingest_abc',
        workspace: 'acme',
        workspaceId: 'org_acme',
        workspaceName: 'Acme',
      }),
    );
    expect(creds.workspaceId).toBe('org_acme');
    expect(creds.workspaceName).toBe('Acme');
    expect(creds.workspaceSlug).toBe('acme');
  });

  it('captures the login email from the callback', async () => {
    const creds = await loginViaBrowser('https://portal.example.com', (url) =>
      hitCallback(url, { token: 'har_ingest_abc', email: 'login@haulieros.io' }),
    );
    expect(creds.email).toBe('login@haulieros.io');
  });

  it('captures the refresh token and ingest-token expiry from the callback', async () => {
    const creds = await loginViaBrowser('https://portal.example.com', (url) =>
      hitCallback(url, {
        token: 'har_ingest_abc',
        refreshToken: 'har_refresh_xyz',
        expiresAt: '2026-02-01T00:00:00.000Z',
      }),
    );
    expect(creds.refreshToken).toBe('har_refresh_xyz');
    expect(creds.expiresAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it('forwards registered repos on the consent URL', async () => {
    const pending = loginViaBrowser('https://portal.example.com', {
      repos: ['/repo/a', '/repo/b'],
      openUrl: (url) => {
        const parsed = new URL(url);
        expect(JSON.parse(parsed.searchParams.get('repos') ?? '[]')).toEqual([
          '/repo/a',
          '/repo/b',
        ]);
        hitCallback(url, { token: 'har_ingest_abc' });
      },
    });
    await expect(pending).resolves.toMatchObject({ token: 'har_ingest_abc' });
  });

  it('ignores a targets callback parameter — the CLI holds one org connection', async () => {
    const targets = Buffer.from(
      JSON.stringify({
        targets: [{ workspaceId: 'org-b', token: 'har_ingest_b', repos: ['/repo/a'] }],
      }),
      'utf8',
    ).toString('base64url');
    const creds = await loginViaBrowser('https://portal.example.com', (url) =>
      hitCallback(url, { token: 'har_ingest_a', workspaceId: 'org-a', targets }),
    );
    expect(creds).toMatchObject({ token: 'har_ingest_a', workspaceId: 'org-a' });
    expect(creds).not.toHaveProperty('targets');
  });

  it('shows the failure page when the state does not match', async () => {
    let resolveResponse!: (response: CallbackResponse) => void;
    const response = new Promise<CallbackResponse>((r) => (resolveResponse = r));
    await expect(
      loginViaBrowser('https://portal.example.com', (url) =>
        hitCallback(url, { token: 'har_ingest_abc', state: 'wrong-state' }, resolveResponse),
      ),
    ).rejects.toThrow(/state mismatch/);
    const page = await response;
    expect(page.status).toBe(400);
    expect(page.body).toContain('<h1>Login failed</h1>');
    expect(page.body).toContain('run the command again in your terminal');
  });

  it('rejects on state mismatch', async () => {
    await expect(
      loginViaBrowser('https://portal.example.com', (url) =>
        hitCallback(url, { token: 'har_ingest_abc', state: 'wrong-state' }),
      ),
    ).rejects.toThrow(/state mismatch/);
  });
});

describe('loginViaBrowser — machine name (FE-2239)', () => {
  it('sends the machine name on the login URL', async () => {
    let opened = '';
    await loginViaBrowser('https://portal.example.com/har', {
      machineName: "Maxi's MacBook Pro",
      openUrl: (url) => {
        opened = url;
        hitCallback(url, { token: 'har_ingest_abc' });
      },
    });
    const parsed = new URL(opened);
    expect(parsed.pathname).toBe('/har/cli/login');
    expect(parsed.searchParams.get('machine')).toBe("Maxi's MacBook Pro");
  });

  it('sends no machine parameter when there is no name', async () => {
    let opened = '';
    await loginViaBrowser('https://portal.example.com', {
      machineName: null,
      openUrl: (url) => {
        opened = url;
        hitCallback(url, { token: 'har_ingest_abc' });
      },
    });
    expect(new URL(opened).searchParams.has('machine')).toBe(false);
  });
});

describe('loginViaBrowser — org to preselect (har onboard --kerno)', () => {
  it('sends org= on the login URL when an org is named, and keeps the callback\'s workspace', async () => {
    let opened = '';
    const creds = await loginViaBrowser('https://portal.example.com', {
      machineName: null,
      org: 'org 1/x',
      openUrl: (url) => {
        opened = url;
        hitCallback(url, { token: 'har_ingest_abc', workspaceId: 'org-2' });
      },
    });
    const parsed = new URL(opened);
    expect(parsed.pathname).toBe('/cli/login');
    expect(parsed.searchParams.get('org')).toBe('org 1/x');
    expect(opened).toContain('&org=org%201%2Fx');
    // Another org picked in the browser: the result is kept as the portal returned it.
    expect(creds.workspaceId).toBe('org-2');
  });

  it('sends no org parameter when none is named', async () => {
    let opened = '';
    await loginViaBrowser('https://portal.example.com', {
      machineName: null,
      openUrl: (url) => {
        opened = url;
        hitCallback(url, { token: 'har_ingest_abc' });
      },
    });
    expect(new URL(opened).searchParams.has('org')).toBe(false);
  });
});

describe('cliMachineName', () => {
  const host = (name: string) => () => name;

  it('sends only the first label of the host name', () => {
    expect(cliMachineName({}, host('Maxis-MacBook-Pro.local'))).toBe('Maxis-MacBook-Pro');
    expect(cliMachineName({}, host('build-01.LOCAL'))).toBe('build-01');
    expect(cliMachineName({}, host('runner-12.build.internal.corp.com'))).toBe('runner-12');
    expect(cliMachineName({}, host('plainhost'))).toBe('plainhost');
  });

  it('keeps HAR_MACHINE_NAME whole, dots included', () => {
    expect(cliMachineName({ HAR_MACHINE_NAME: 'ci.example.com' }, host('x'))).toBe('ci.example.com');
  });

  it('prefers HAR_MACHINE_NAME, and an empty one sends nothing', () => {
    expect(cliMachineName({ HAR_MACHINE_NAME: 'Work laptop' }, host('x.local'))).toBe('Work laptop');
    expect(cliMachineName({ HAR_MACHINE_NAME: '' }, host('x.local'))).toBeNull();
    expect(cliMachineName({ HAR_MACHINE_NAME: '   ' }, host('x.local'))).toBeNull();
  });

  it('keeps only what the portal accepts, at most 64 characters', () => {
    expect(cliMachineName({ HAR_MACHINE_NAME: '<b>Maxi</b> & "co" (dev)' }, host('x'))).toBe("bMaxib co (dev)");
    expect(cliMachineName({ HAR_MACHINE_NAME: "O'Brien_box.1-2" }, host('x'))).toBe("O'Brien_box.1-2");
    expect(cliMachineName({ HAR_MACHINE_NAME: 'Café  Ñandú' }, host('x'))).toBe('Café Ñandú');
    expect(cliMachineName({ HAR_MACHINE_NAME: 'a'.repeat(100) }, host('x'))).toHaveLength(64);
    expect(cliMachineName({}, host('?!*'))).toBeNull();
  });

  it('sends nothing when the host name cannot be read', () => {
    expect(
      cliMachineName({}, () => {
        throw new Error('no hostname');
      }),
    ).toBeNull();
  });
});

describe('loginViaBrowser — machine name notice (FE-2239)', () => {
  async function stderrOf(machineName: string | null): Promise<string> {
    const writes: string[] = [];
    const spy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      await loginViaBrowser('https://portal.example.com', {
        machineName,
        openUrl: (url) => hitCallback(url, { token: 'har_ingest_abc' }),
      });
    } finally {
      spy.mockRestore();
    }
    return writes.join('');
  }

  it('says which machine name is sent and how to change or empty it', async () => {
    const out = await stderrOf('runner-12');
    expect(out).toContain('Machine name sent to Kerno: runner-12');
    expect(out).toContain('HAR_MACHINE_NAME=');
  });

  it('says when no machine name is sent', async () => {
    expect(await stderrOf(null)).toContain('No machine name sent to Kerno');
  });
});

describe('loginViaBrowser — browser answer and Cancel (FE-2239)', () => {
  it('redirects to a punycoded done URL for a non-Latin-1 portal host', async () => {
    const { outcome, answer } = await loginWith('https://例え.jp/har', { token: 'har_ingest_abc' });
    expect(outcome.status).toBe('fulfilled');
    expect(answer).toMatchObject({ status: 302, location: 'https://xn--r8jz45g.jp/har/cli/login/done' });
  });

  it('answers access_denied with the HTML page when no portal URL is usable', async () => {
    const { outcome, answer } = await loginWith('', { error: 'access_denied' });
    expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(PortalLoginDeniedError);
    expect(answer.status).toBe(200);
    expect(answer.location).toBeUndefined();
    expect(answer.body).toContain('Authorization cancelled');
  });

  it('fails with "missing token" when the state matches but no token comes back', async () => {
    const { outcome, answer } = await loginWith('https://portal.example.com', {});
    expect(((outcome as PromiseRejectedResult).reason as Error).message).toBe('missing token');
    expect(answer.status).toBe(400);
    expect(answer.location).toBeUndefined();
  });

  it('fails as a state mismatch when the state parameter is missing', async () => {
    const { outcome, answer } = await loginWith('https://portal.example.com', {
      state: '',
      token: 'har_ingest_abc',
      error: 'access_denied',
    });
    expect(((outcome as PromiseRejectedResult).reason as Error).message).toBe('state mismatch');
    expect(answer.status).toBe(400);
    expect(answer.location).toBeUndefined();
  });

  it('redirects the browser to the portal done page on success', async () => {
    const { outcome, answer } = await loginWith('https://portal.example.com/har/', { token: 'har_ingest_abc' });
    expect(outcome.status).toBe('fulfilled');
    expect(answer).toMatchObject({ status: 302, location: 'https://portal.example.com/har/cli/login/done' });
  });

  it('treats error=access_denied as the user cancelling, and redirects with status=denied', async () => {
    const { outcome, answer } = await loginWith('https://portal.example.com/har', { error: 'access_denied' });
    expect(outcome.status).toBe('rejected');
    const reason = (outcome as PromiseRejectedResult).reason as Error;
    expect(reason).toBeInstanceOf(PortalLoginDeniedError);
    expect(reason.message).toBe('Authorization cancelled in the browser');
    expect(answer).toMatchObject({
      status: 302,
      location: 'https://portal.example.com/har/cli/login/done?status=denied',
    });
  });

  it('fails on any other error value, answering with the HTML error page', async () => {
    const { outcome, answer } = await loginWith('https://portal.example.com', {
      error: 'server_error',
      token: 'har_ingest_abc',
    });
    expect(outcome.status).toBe('rejected');
    expect(((outcome as PromiseRejectedResult).reason as Error).message).toMatch(/server_error/);
    expect(answer.status).toBe(400);
    expect(answer.location).toBeUndefined();
    expect(answer.body).toContain('Login failed');
  });

  it('never redirects on a state mismatch, even for access_denied', async () => {
    const { outcome, answer } = await loginWith('https://portal.example.com', {
      state: 'wrong-state',
      error: 'access_denied',
    });
    expect(outcome.status).toBe('rejected');
    expect((outcome as PromiseRejectedResult).reason).not.toBeInstanceOf(PortalLoginDeniedError);
    expect(((outcome as PromiseRejectedResult).reason as Error).message).toMatch(/state mismatch/);
    expect(answer.status).toBe(400);
    expect(answer.location).toBeUndefined();
  });

  it('answers with the HTML page when no portal URL is usable', async () => {
    const { outcome, answer } = await loginWith('', { token: 'har_ingest_abc' });
    expect(outcome.status).toBe('fulfilled');
    expect(answer.status).toBe(200);
    expect(answer.body).toContain('Logged in');
  });
});

describe('cliLoginDoneUrl', () => {
  it('builds the done URL the way the login URL is built', () => {
    expect(cliLoginDoneUrl('https://portal.kerno.io/har', 'ok')).toBe('https://portal.kerno.io/har/cli/login/done');
    expect(cliLoginDoneUrl('https://portal.kerno.io/har/', 'denied')).toBe(
      'https://portal.kerno.io/har/cli/login/done?status=denied',
    );
    expect(cliLoginDoneUrl('', 'ok')).toBeNull();
    expect(cliLoginDoneUrl('not a url', 'ok')).toBeNull();
    expect(cliLoginDoneUrl('javascript:alert(1)', 'ok')).toBeNull();
    expect(cliLoginDoneUrl('https://例え.jp/har', 'denied')).toBe('https://xn--r8jz45g.jp/har/cli/login/done?status=denied');
  });
});

describe('cli repos encoding', () => {
  it('encodes a short repo list', () => {
    expect(JSON.parse(decodeURIComponent(encodeCliReposQuery(['/a', '/b'])!))).toEqual([
      '/a',
      '/b',
    ]);
  });
});

describe('renderLoginPage', () => {
  it('renders the cancelled page when the user cancels the authorization', () => {
    const html = renderLoginPage({ outcome: 'cancelled' });
    expect(html).toContain('<h1>Authorization cancelled</h1>');
    expect(html).toContain('HAR was not connected');
    expect(html).toContain('close this tab and return to your terminal');
  });

  it('escapes the workspace name and email from the callback', () => {
    const html = renderLoginPage({
      outcome: 'success',
      workspaceName: '<script>alert(1)</script>',
      email: '"x"@a.io',
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&quot;x&quot;@a.io');
  });

  it('falls back to a generic line when the callback names no workspace or account', () => {
    expect(renderLoginPage({ outcome: 'success' })).toContain(
      'HAR is connected to your Kerno workspace.',
    );
  });

  it('loads nothing from the network', () => {
    const html = renderLoginPage({ outcome: 'success', workspaceName: 'Acme' });
    expect(html).not.toMatch(/https?:\/\//);
  });
});

describe('signing in from a connection saved with the old /har address', () => {
  const ENV_KEYS = ['HAR_PORTAL_URL', 'HAR_PORTAL_TARGETS_PATH', 'HAR_CREDENTIALS_PATH'] as const;
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-login-'));
    delete process.env.HAR_PORTAL_URL;
    process.env.HAR_PORTAL_TARGETS_PATH = path.join(tmpDir, 'portal-targets.json');
    process.env.HAR_CREDENTIALS_PATH = path.join(tmpDir, 'credentials.json');
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('opens /cli/login and finishes on /cli/login/done', async () => {
    fs.writeFileSync(
      process.env.HAR_PORTAL_TARGETS_PATH as string,
      JSON.stringify({
        version: 1,
        targets: [
          {
            alias: 'acme',
            portalUrl: 'https://portal.kerno.io/har',
            workspaceId: 'org-1',
            token: 'old',
            createdAt: '2026-11-20T00:00:00.000Z',
          },
        ],
      }),
    );
    let opened = '';
    let answer!: Promise<CallbackAnswer>;

    await loginViaBrowser(resolvePortalUrl().url, {
      machineName: null,
      openUrl: (url) => {
        opened = url;
        answer = answerOf(url, { token: 'har_ingest_new' });
      },
    });

    const { origin, pathname } = new URL(opened);
    expect(`${origin}${pathname}`).toBe('https://portal.kerno.io/cli/login');
    expect(await answer).toMatchObject({ status: 302, location: 'https://portal.kerno.io/cli/login/done' });
  });
});
