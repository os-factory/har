import { spawnSync } from 'child_process';
import * as path from 'path';

const SCRIPT = path.join(__dirname, '..', 'src', 'templates', 'plugins', 'nuclei', '.har', 'stages', 'nuclei-scan.sh');

/** Runs nuclei-scan.sh with only the given env (plus PATH), so Docker and the slot are not involved. */
function runScan(env: Record<string, string>) {
  const result = spawnSync('bash', [SCRIPT, '1'], {
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
    encoding: 'utf8',
  });
  let json: { status?: string; error?: string } = {};
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // not a stage result (e.g. the tool preflight message on stderr)
  }
  return { code: result.status, json, stderr: result.stderr };
}

describe('nuclei-scan stage: scans only the app on this machine', () => {
  it.each([
    'https://staging.example.com',
    'http://10.0.0.5:3000',
    'http://localhost.example.com',
    'http://localhost@example.com/',
    'http://127.0.0.1.nip.io',
  ])('refuses HARNESS_NUCLEI_TARGET %s before running anything', (target) => {
    const { code, json } = runScan({ HARNESS_NUCLEI_TARGET: target });
    expect(code).toBe(1);
    expect(json.status).toBe('error');
    expect(json.error).toContain('is not on this machine');
  });

  it.each(['http://localhost:3010', 'http://127.0.0.1:8010/app', 'http://[::1]:3010', 'http://localhost'])(
    'accepts HARNESS_NUCLEI_TARGET %s',
    (target) => {
      const { json } = runScan({ HARNESS_NUCLEI_TARGET: target });
      expect(json.error ?? '').not.toContain('is not on this machine');
    },
  );
});
