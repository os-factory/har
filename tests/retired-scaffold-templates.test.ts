import * as fs from 'fs';
import * as path from 'path';

/**
 * Generated harness files must not send agents at the pre-2.0 entry points
 * or the retired per-service port triplets (#591).
 */
const TEMPLATES = path.join(__dirname, '..', 'src', 'templates');

const RETIRED_TOKENS = [
  'agent-cli.sh',
  'setup-infra.sh',
  './.har/*.sh',
  'HARNESS_DB_PORT_DEFAULT',
  'HARNESS_DB_PORT_SCAN_START',
  'HARNESS_DB_PORT_SCAN_END',
  'HARNESS_MINIO_PORT_DEFAULT',
  'HARNESS_MINIO_CONSOLE_PORT_DEFAULT',
  'HARNESS_MAILPIT_WEB_PORT_DEFAULT',
  'HARNESS_MAILPIT_SMTP_PORT_DEFAULT',
  'HARNESS_MAILPIT_*_PORT_DEFAULT',
  'HARNESS_BROWSER_PORT_DEFAULT',
  'HARNESS_BROWSER_PORT_SCAN_START',
  'HARNESS_BROWSER_PORT_SCAN_END',
  'HARNESS_*_PORT_DEFAULT',
  'har_infra_enabled',
  'har_pg',
];

/** Entry-point wrappers. Hook names (pre-launch.sh, post-verify.sh) are real files. */
const ENTRY_POINT_SH = /(?<![-\w])(launch|verify|teardown|preflight|attach)\.sh/;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

describe('generated templates omit the retired 2.0 surface (#591)', () => {
  it('does not name removed scripts or port triplets', () => {
    const hits: string[] = [];
    for (const file of walk(TEMPLATES)) {
      const text = fs.readFileSync(file, 'utf8');
      const rel = path.relative(TEMPLATES, file);
      for (const token of RETIRED_TOKENS) {
        if (text.includes(token)) hits.push(`${rel}: ${token}`);
      }
      if (ENTRY_POINT_SH.test(text)) hits.push(`${rel}: entry-point script`);
    }
    expect(hits).toEqual([]);
  });
});
