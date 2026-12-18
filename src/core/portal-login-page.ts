/**
 * The page the browser shows when the Kerno login hands back to `har kerno connect`'s
 * loopback callback. One self-contained document (inline CSS and SVG, no network) in the
 * HAR docs look, light or dark with the system. Its main job is the next step: close the
 * tab and go back to the terminal.
 */

export type LoginPageInput =
  | { outcome: 'success'; workspaceName?: string; email?: string }
  | { outcome: 'failure' }
  | { outcome: 'cancelled' };

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CHECK_ICON =
  '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CROSS_ICON =
  '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';

const STYLES = `
:root {
  color-scheme: dark light;
  --bg: #0e1116; --panel: #11151a; --line: #1f252d;
  --text: #e6eaf0; --text-2: #a3adbb; --text-3: #788292;
  --tone: #7dcaa2;
}
:root.failure { --tone: #f0524d; }
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f6f4ee; --panel: #fbfaf6; --line: #e3dfd5;
    --text: #1d241f; --text-2: #3b434d; --text-3: #646e79;
    --tone: #445445;
  }
  :root.failure { --tone: #d63b36; }
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  display: grid; place-items: center; padding: 24px;
  background: var(--bg); color: var(--text);
  font: 15px/1.55 'Geist', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
  -webkit-font-smoothing: antialiased;
}
main {
  width: 100%; max-width: 420px; padding: 36px 32px 28px;
  background: var(--panel); border: 1px solid var(--line); border-radius: 12px;
  text-align: center;
}
.icon {
  display: inline-grid; place-items: center; width: 56px; height: 56px; margin-bottom: 20px;
  border-radius: 50%; color: var(--tone);
  background: color-mix(in srgb, var(--tone) 14%, transparent);
}
h1 { margin: 0 0 8px; font-size: 22px; font-weight: 600; letter-spacing: -0.01em; }
.detail { margin: 0; color: var(--text-2); overflow-wrap: anywhere; }
.detail strong { color: var(--text); font-weight: 600; }
.next {
  margin: 24px 0 0; padding: 14px 16px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--bg); color: var(--text);
}
footer {
  margin-top: 22px; color: var(--text-3);
  font: 12px/1 ui-monospace, 'SFMono-Regular', Menlo, monospace; letter-spacing: 0.04em;
}
`;

function successDetail(workspaceName?: string, email?: string): string {
  const workspace = workspaceName?.trim();
  const account = email?.trim();
  if (workspace && account) {
    return `HAR is connected to <strong>${escapeHtml(workspace)}</strong> as ${escapeHtml(account)}.`;
  }
  if (workspace) return `HAR is connected to <strong>${escapeHtml(workspace)}</strong>.`;
  if (account) return `HAR is connected as ${escapeHtml(account)}.`;
  return 'HAR is connected to your Kerno workspace.';
}

export function renderLoginPage(input: LoginPageInput): string {
  const success = input.outcome === 'success';
  const cancelled = input.outcome === 'cancelled';
  const title = success ? 'Logged in to Kerno' : cancelled ? 'Authorization cancelled' : 'Login failed';
  const detail = success
    ? successDetail(input.workspaceName, input.email)
    : cancelled
      ? 'You cancelled the authorization, so HAR was not connected.'
      : 'The login could not be completed, so HAR was not connected.';
  const next =
    success || cancelled
      ? 'You can close this tab and return to your terminal.'
      : 'You can close this tab and run the command again in your terminal.';

  return `<!DOCTYPE html>
<html lang="en" class="${success ? 'success' : 'failure'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · HAR</title>
<style>${STYLES}</style>
</head>
<body>
<main>
<div class="icon">${success ? CHECK_ICON : CROSS_ICON}</div>
<h1>${title}</h1>
<p class="detail">${detail}</p>
<p class="next">${next}</p>
<footer>HAR</footer>
</main>
</body>
</html>`;
}
