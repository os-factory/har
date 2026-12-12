import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const SCRIPT = path.join(__dirname, '..', 'src', 'templates', 'plugins', 'zap', '.har', 'stages', 'dast.sh');

/** Runs dast.sh with only the given env (plus PATH), so Docker and the slot are not involved. */
function runDast(env: Record<string, string>) {
  const result = spawnSync('bash', [SCRIPT, '1'], {
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
    encoding: 'utf8',
  });
  let json: { status?: string; error?: string } = {};
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // not a stage result (e.g. the Docker preflight message on stderr)
  }
  return { code: result.status, json, stderr: result.stderr };
}

describe('zap dast stage: scans only the app on this machine', () => {
  it.each([
    'https://staging.example.com',
    'http://10.0.0.5:3000',
    'http://localhost.example.com',
    'http://localhost@example.com/',
    'http://127.0.0.1.nip.io',
  ])('refuses ZAP_TARGET %s before running anything', (target) => {
    const { code, json } = runDast({ ZAP_TARGET: target });
    expect(code).toBe(1);
    expect(json.status).toBe('error');
    expect(json.error).toContain('is not on this machine');
  });

  it.each(['http://localhost:3010', 'http://127.0.0.1:8010/app', 'http://[::1]:3010', 'http://localhost'])(
    'accepts ZAP_TARGET %s',
    (target) => {
      const { json } = runDast({ ZAP_TARGET: target });
      expect(json.error ?? '').not.toContain('is not on this machine');
    },
  );

  it('keeps the spider from posting forms', () => {
    expect(fs.readFileSync(SCRIPT, 'utf8')).toMatch(/-z "[^"]*-config spider\.postform=false/);
  });
});
