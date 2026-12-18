import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { migrateHqLogout } from '../src/core/hq-upgrade';
import { getOtelHooksConfigPath, refreshAgentTelemetryRoute } from '../src/core/otel-hooks';
import { disconnectHq } from '../src/core/portal-connect';
import { connectPortal, disconnectPortal } from '../src/core/portal-targets';
import { writeTelemetryLevel } from '../src/core/telemetry-config';
import { buildHqDestination, writeDestinations } from '../src/core/telemetry-destinations';
import { getRouteEnvPath } from '../src/core/telemetry-route';

/** Logging out of Kerno stops agent telemetry to it at once, not at the next launch. */

const TOKEN = 'hq-key-that-must-not-linger';
const ENV_KEYS = [
  'HAR_TELEMETRY',
  'HAR_TELEMETRY_CONFIG_PATH',
  'HAR_CONTROL_DISABLED',
  'HAR_OTEL_HOOKS_HOME',
  'HAR_DESTINATIONS_DIR',
  'HAR_PORTAL_TARGETS_PATH',
  'HAR_CREDENTIALS_PATH',
  'HAR_PORTAL_URL',
  'HAR_PORTAL_TOKEN',
  'HAR_KERNO_INGEST_URL',
] as const;

let tmp: string;
let hooksHome: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'har-hq-route-'));
  hooksHome = path.join(tmp, 'otel-hooks');
  delete process.env.HAR_TELEMETRY;
  delete process.env.HAR_PORTAL_URL;
  delete process.env.HAR_PORTAL_TOKEN;
  process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmp, 'telemetry.json');
  process.env.HAR_CONTROL_DISABLED = 'true';
  process.env.HAR_OTEL_HOOKS_HOME = hooksHome;
  process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
  process.env.HAR_PORTAL_TARGETS_PATH = path.join(tmp, 'portal-targets.json');
  process.env.HAR_CREDENTIALS_PATH = path.join(tmp, 'credentials.json');
  process.env.HAR_KERNO_INGEST_URL = 'http://hq.test/ingest';
  writeTelemetryLevel('full');

  // otel-hook installed in the hooks home (what `har telemetry on` leaves behind).
  const pkgDir = path.join(hooksHome, 'node_modules', '@osfactory', 'otel-hook');
  fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '0.16.0', bin: { 'otel-hook': 'dist/cli.js' } }));
  fs.writeFileSync(path.join(pkgDir, 'dist', 'cli.js'), '// cli\n');
  fs.mkdirSync(path.join(hooksHome, 'node_modules', '.bin'), { recursive: true });
  fs.symlinkSync(path.join(pkgDir, 'dist', 'cli.js'), path.join(hooksHome, 'node_modules', '.bin', 'otel-hook'));

  writeDestinations({
    version: 2,
    destinations: [
      {
        ...buildHqDestination({ baseUrl: 'http://hq.test/ingest' }),
        repositories: [{ url: 'https://example.test/acme/app.git', scope: 'full', content: 'raw' }],
      },
    ],
  });
  connectPortal({ portalUrl: 'https://portal.example.com', workspaceId: 'org_a', workspaceName: 'Acme', token: TOKEN });
});

afterEach(() => {
  disconnectPortal();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function hookConfigNamesHq(): boolean {
  const config = JSON.parse(fs.readFileSync(getOtelHooksConfigPath(hooksHome), 'utf8')) as {
    exporter?: { destinations?: Array<{ name: string }> };
  };
  return (config.exporter?.destinations ?? []).some((destination) => destination.name === 'hq');
}

function routeEnv(): string {
  const file = getRouteEnvPath(hooksHome);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

describe('har kerno disconnect re-routes agent telemetry', () => {
  it('drops the hq destination from the hook config and its key from direct.env', () => {
    refreshAgentTelemetryRoute();
    expect(hookConfigNamesHq()).toBe(true);
    expect(routeEnv()).toContain(`Bearer ${TOKEN}`);

    expect(disconnectHq()).toHaveLength(1);

    expect(hookConfigNamesHq()).toBe(false);
    expect(routeEnv()).not.toContain(TOKEN);
  });

  it('the 2.0 upgrade logout does the same', () => {
    refreshAgentTelemetryRoute();
    expect(routeEnv()).toContain(`Bearer ${TOKEN}`);

    const outcome = migrateHqLogout();

    expect(outcome.status).toBe('logged-out');
    expect(hookConfigNamesHq()).toBe(false);
    expect(routeEnv()).not.toContain(TOKEN);
  });
});
