import * as http from 'http';

import {
  encodeCliReposQuery,
  loginViaBrowser,
} from '../src/core/portal-login';
import { renderLoginPage } from '../src/core/portal-login-page';

type CallbackResponse = { status: number; contentType: string; body: string };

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

  it('shows a styled confirmation page naming the workspace and the next step', async () => {
    let resolveResponse!: (response: CallbackResponse) => void;
    const response = new Promise<CallbackResponse>((r) => (resolveResponse = r));
    await loginViaBrowser('https://portal.example.com', (url) =>
      hitCallback(
        url,
        { token: 'har_ingest_abc', workspaceName: 'Acme', email: 'login@acme.io' },
        resolveResponse,
      ),
    );
    const page = await response;
    expect(page.status).toBe(200);
    expect(page.contentType).toBe('text/html; charset=utf-8');
    expect(page.body).toMatch(/^<!DOCTYPE html>/);
    expect(page.body).toContain('<h1>Logged in to Kerno</h1>');
    expect(page.body).toContain('<strong>Acme</strong> as login@acme.io');
    expect(page.body).toContain('close this tab and return to your terminal');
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

describe('cli repos encoding', () => {
  it('encodes a short repo list', () => {
    expect(JSON.parse(decodeURIComponent(encodeCliReposQuery(['/a', '/b'])!))).toEqual([
      '/a',
      '/b',
    ]);
  });
});

describe('renderLoginPage', () => {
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
