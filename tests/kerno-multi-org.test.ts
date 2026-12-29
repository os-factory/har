import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  chooseHqRepositories,
  HqRepositoryConflictError,
  hqDestinations,
  listHqRepositories,
  moveHqRepositories,
  removeHqRepositories,
} from '../src/core/hq-repositories';
import { enqueueIngest, summarizeIngestQueues } from '../src/core/ingest-queue';
import { getOtelHooksConfigPath, refreshAgentTelemetryRoute } from '../src/core/otel-hooks';
import { describeHqStatus, disconnectHq, renewPortalLogin, runPortalConnect } from '../src/core/portal-connect';
import { connectPortal, disconnectPortal, listPortalConnections, portalConnectionKey } from '../src/core/portal-targets';
import { writeTelemetryLevel } from '../src/core/telemetry-config';
import {
  buildHqDestination,
  readDestinations,
  readTelemetryDestinations,
  resolveHqToken,
  writeDestinations,
} from '../src/core/telemetry-destinations';
import { getRouteEnvPath } from '../src/core/telemetry-route';

/**
 * FE-2274: several Kerno orgs logged in at once, each repository sent to one
 * of them, with that org's key, and logging out of one leaves the others.
 */

const PORTAL = 'https://app.harhq.com';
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
  'HAR_INGEST_QUEUE_DIR',
  'HAR_TELEMETRY_SPOOL_DIR',
] as const;

let tmp: string;
let hooksHome: string;
const saved: Record<string, string | undefined> = {};

function gitRepo(name: string, remote: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
  return fs.realpathSync(dir);
}

const realFetch = global.fetch;

/** Log in with an API key; the (mocked) portal says its org is `org-<key>`. */
async function login(key: string): Promise<string> {
  const { record } = await runPortalConnect({ portalUrl: PORTAL, apiKey: key });
  return `${record.portalUrl}#${record.workspaceId}`;
}

function routeEnv(): string {
  const file = getRouteEnvPath(hooksHome);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function hookDestinations(): Array<{ name: string; scopes?: Array<{ repositories: string[] | '*' }> }> {
  const config = JSON.parse(fs.readFileSync(getOtelHooksConfigPath(hooksHome), 'utf8')) as {
    exporter?: { destinations?: Array<{ name: string; scopes?: Array<{ repositories: string[] | '*' }> }> };
  };
  return config.exporter?.destinations ?? [];
}

beforeEach(() => {
  // Never reach a real portal: whoami answers `org-<key>` for every key.
  (global as unknown as { fetch: unknown }).fetch = jest.fn(async (_url: string, init?: RequestInit) => {
    const key = String((init?.headers as Record<string, string>).Authorization).replace('Bearer ', '');
    return { ok: true, status: 200, json: async () => ({ organizationId: `org-${key}`, organizationName: key }) };
  });
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-multi-org-')));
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
  process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
  process.env.HAR_TELEMETRY_SPOOL_DIR = path.join(tmp, 'spool');
  writeTelemetryLevel('full');

  // otel-hook installed in the hooks home (what `har telemetry on` leaves behind).
  const pkgDir = path.join(hooksHome, 'node_modules', '@osfactory', 'otel-hook');
  fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '0.17.0', bin: { 'otel-hook': 'dist/cli.js' } }));
  fs.writeFileSync(path.join(pkgDir, 'dist', 'cli.js'), '// cli\n');
  fs.mkdirSync(path.join(hooksHome, 'node_modules', '.bin'), { recursive: true });
  fs.symlinkSync(path.join(pkgDir, 'dist', 'cli.js'), path.join(hooksHome, 'node_modules', '.bin', 'otel-hook'));
});

afterEach(() => {
  global.fetch = realFetch;
  disconnectPortal();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('several Kerno orgs, one org per repository', () => {
  it('sends each repository to its own org, with that org key, agent telemetry included', async () => {
    const personal = gitRepo('sandbox', 'https://github.com/antoine/sandbox.git');
    const work = gitRepo('becore', 'https://github.com/kernoio/becore.git');
    const orgA = await login('key-personal');
    chooseHqRepositories([{ reference: { path: personal, url: 'https://github.com/antoine/sandbox.git' }, scope: 'full', content: 'raw' }], process.env, {
      backfill: false,
    });
    const orgB = await login('key-work');
    chooseHqRepositories([{ reference: { path: work, url: 'https://github.com/kernoio/becore.git' }, scope: 'usage' }], process.env, {
      org: orgB,
      backfill: false,
    });

    const hq = hqDestinations(readDestinations().destinations);
    expect(hq.map((destination) => [destination.name, destination.org])).toEqual([
      ['hq', orgA],
      [expect.stringMatching(/^kerno-/), orgB],
    ]);
    expect(hq.map((destination) => resolveHqToken(process.env, destination))).toEqual(['key-personal', 'key-work']);
    expect(listHqRepositories(process.env, orgA).map((entry) => entry.path)).toEqual([personal]);
    expect(listHqRepositories(process.env, orgB).map((entry) => entry.path)).toEqual([work]);

    // Agent telemetry: one hook destination per org, each with its own repositories and key.
    const otlp = readTelemetryDestinations().destinations;
    expect(otlp.map((destination) => destination.headers.Authorization)).toEqual(['Bearer key-personal', 'Bearer key-work']);
    refreshAgentTelemetryRoute();
    const scoped = hookDestinations().map((destination) => (destination.scopes ?? []).flatMap((scope) => scope.repositories));
    expect(scoped).toEqual([['github.com/antoine/sandbox'], ['github.com/kernoio/becore']]);
    expect(routeEnv()).toContain('Bearer key-personal');
    expect(routeEnv()).toContain('Bearer key-work');
  });

  it('refuses a repository another org receives, and says how to move it', async () => {
    const repo = gitRepo('app', 'https://github.com/acme/app.git');
    const reference = { path: repo, url: 'https://github.com/acme/app.git' };
    const orgA = await login('key-a');
    chooseHqRepositories([{ reference, scope: 'usage' }], process.env, { org: orgA, backfill: false });
    const orgB = await login('key-b');

    let thrown: unknown;
    try {
      chooseHqRepositories([{ reference, scope: 'full' }], process.env, { org: orgB, backfill: false });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HqRepositoryConflictError);
    expect((thrown as Error).message).toMatch(/goes to one org/);
    expect((thrown as Error).message).toMatch(/har kerno repos move .* --org /);
    expect(listHqRepositories(process.env, orgB)).toEqual([]);
  });

  it('takes a repository another org lists at off, which sends nothing', async () => {
    const repo = gitRepo('app', 'https://github.com/acme/app.git');
    const reference = { path: repo, url: 'https://github.com/acme/app.git' };
    const orgA = await login('key-a');
    chooseHqRepositories([{ reference, scope: 'off' }], process.env, { org: orgA, backfill: false });
    const orgB = await login('key-b');
    chooseHqRepositories([{ reference, scope: 'usage' }], process.env, { org: orgB, backfill: false });
    expect(listHqRepositories(process.env, orgA)).toEqual([]);
    expect(listHqRepositories(process.env, orgB)).toEqual([expect.objectContaining({ path: repo, scope: 'usage' })]);
  });

  it('asks for an org when several are logged in and none is named', async () => {
    const repo = gitRepo('app', 'https://github.com/acme/app.git');
    await login('key-a');
    await login('key-b');
    expect(() => chooseHqRepositories([{ reference: { path: repo }, scope: 'usage' }], process.env, { backfill: false })).toThrow(
      /Logged in to 2 Kerno orgs: choose one with --org/,
    );
  });

  it('moves a repository to another org at its scope, deleting what was queued for the old one', async () => {
    const repo = gitRepo('app', 'https://github.com/acme/app.git');
    const reference = { path: repo, url: 'https://github.com/acme/app.git' };
    const orgA = await login('key-a');
    chooseHqRepositories([{ reference, scope: 'full', content: 'masked' }], process.env, { org: orgA, backfill: false });
    const orgB = await login('key-b');
    enqueueIngest('hq', 'records', { records: [] }, { consent: { identity: orgA, repoPath: repo, repositoryUrl: reference.url } });
    expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')?.depth).toBeGreaterThan(0);

    const moved = moveHqRepositories([reference], orgB, process.env, { backfill: false });

    expect(moved.movedFrom).toEqual([orgA]);
    expect(listHqRepositories(process.env, orgA)).toEqual([]);
    expect(listHqRepositories(process.env, orgB)).toEqual([
      expect.objectContaining({ path: repo, scope: 'full', content: 'masked' }),
    ]);
    expect(summarizeIngestQueues().find((queue) => queue.destination === 'hq')?.depth ?? 0).toBe(0);
  });

  it('removes a repository from whichever org receives it', async () => {
    const repo = gitRepo('app', 'https://github.com/acme/app.git');
    await login('key-a');
    const orgB = await login('key-b');
    chooseHqRepositories([{ reference: { path: repo }, scope: 'usage' }], process.env, { org: orgB, backfill: false });
    expect(removeHqRepositories([{ path: repo }])).toHaveLength(1);
    expect(listHqRepositories()).toEqual([]);
  });

  it('logging out of one org stops only its agent telemetry; the other keeps sending', async () => {
    const personal = gitRepo('sandbox', 'https://github.com/antoine/sandbox.git');
    const work = gitRepo('becore', 'https://github.com/kernoio/becore.git');
    const orgA = await login('key-personal');
    chooseHqRepositories([{ reference: { path: personal, url: 'https://github.com/antoine/sandbox.git' }, scope: 'usage' }], process.env, {
      org: orgA,
      backfill: false,
    });
    const orgB = await login('key-work');
    chooseHqRepositories([{ reference: { path: work, url: 'https://github.com/kernoio/becore.git' }, scope: 'usage' }], process.env, {
      org: orgB,
      backfill: false,
    });
    refreshAgentTelemetryRoute();
    expect(hookDestinations()).toHaveLength(2);

    expect(disconnectHq(orgA).map((record) => record.token)).toEqual(['key-personal']);

    expect(listPortalConnections().map((record) => record.token)).toEqual(['key-work']);
    expect(hookDestinations().map((destination) => destination.name)).toEqual([expect.stringMatching(/^kerno-/)]);
    expect(routeEnv()).not.toContain('key-personal');
    expect(routeEnv()).toContain('Bearer key-work');
    // Its choice is kept for its next login, and status says so.
    const status = describeHqStatus();
    expect(status.orgs.map((org) => [org.key, org.connection?.token ?? null, org.repositories.length])).toEqual([
      [orgB, 'key-work', 1],
      [orgA, null, 1],
    ]);
  });
});

it('a renewed key reaches the file the agents read their Kerno key from', async () => {
  const { record } = connectPortal({
    portalUrl: PORTAL,
    apiBaseUrl: 'http://api.test',
    workspaceId: 'org-1',
    token: 'key-old',
    refreshToken: 'refresh',
    expiresAt: '2026-01-01T00:00:00Z',
  });
  const reference = { path: tmp, url: 'https://github.com/acme/app.git' };
  chooseHqRepositories([{ reference, scope: 'usage' }], process.env, { org: portalConnectionKey(record), backfill: false });
  expect(routeEnv()).toContain('Bearer key-old');

  const reply = async () => new Response(JSON.stringify({ token: 'key-new', expiresAt: '2099-01-01T00:00:00Z' }));
  expect((await renewPortalLogin(record, reply as typeof fetch)).result).toBe('renewed');
  expect(routeEnv()).toContain('Bearer key-new');
  expect(routeEnv()).not.toContain('key-old');
});

describe('upgrading from one login', () => {
  it("binds the earlier login's Kerno destination to it before a second org logs in", async () => {
    const repo = gitRepo('app', 'https://github.com/acme/app.git');
    // What 2.20 left: one login, and an hq destination bound to no org.
    writeDestinations({
      version: 2,
      destinations: [
        {
          ...buildHqDestination({ baseUrl: 'http://hq.test/ingest' }),
          repositories: [{ path: repo, url: 'https://github.com/acme/app.git', scope: 'usage' }],
        },
      ],
    });
    fs.writeFileSync(
      process.env.HAR_PORTAL_TARGETS_PATH!,
      JSON.stringify({
        version: 1,
        defaultTarget: 'a',
        targets: [{ alias: 'a', portalUrl: PORTAL, workspaceId: 'key:a', token: 'key-a', createdAt: '2026-01-01T00:00:00.000Z' }],
      }),
    );
    const [unbound] = hqDestinations(readDestinations().destinations);
    expect(unbound.org).toBeUndefined();
    expect(resolveHqToken(process.env, unbound)).toBe('key-a');

    await login('key-b');

    const [bound] = hqDestinations(readDestinations().destinations);
    // Its key was never checked: the portal now says which org it is.
    expect(bound.org).toBe(`${PORTAL}#org-key-a`);
    expect(resolveHqToken(process.env, bound)).toBe('key-a');
    expect(listPortalConnections().map((record) => record.token)).toEqual(['key-a', 'key-b']);
  });

  it('a destination bound to no org sends nothing while several orgs are logged in', async () => {
    await login('key-a');
    await login('key-b');
    writeDestinations({ version: 2, destinations: [buildHqDestination({ baseUrl: 'http://hq.test/ingest' })] });
    const [unbound] = hqDestinations(readDestinations().destinations);
    expect(resolveHqToken(process.env, unbound)).toBeUndefined();
    expect(describeHqStatus().orgs.some((org) => org.key === undefined && org.connection === null)).toBe(true);
  });
});
