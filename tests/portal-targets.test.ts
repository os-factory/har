import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getPortalTarget } from '../src/core/control-config';
import {
  attachRepoToPortal,
  connectPortal,
  disconnectPortal,
  findPortalConnection,
  getActivePortalConnection,
  kernoOrgsPath,
  listPortalConnections,
  isPortalTargetActive,
  isPortalTrajectoryEnabledForTarget,
  listAttachedRepos,
  migrateLegacyCredentialsIfNeeded,
  portalTargetsPath,
  readPortalConnectionState,
  recordToPortalTarget,
  redactPortalTargetRecord,
  resolvePortalTarget,
  resolveWorkspaceId,
  updatePortalTargetTokens,
  writePortalConnectionTrajectoryPreference,
} from '../src/core/portal-targets';
import { readPortalCredentials } from '../src/core/portal-credentials';
import { readSyncSelection, writeSyncSelection } from '../src/core/control-sync-selection';

const ENV_KEYS = [
  'HAR_PORTAL_URL',
  'HAR_PORTAL_TOKEN',
  'HAR_PORTAL_TRAJECTORY',
  'HAR_CREDENTIALS_PATH',
  'HAR_PORTAL_TARGETS_PATH',
  'HAR_PORTAL_SYNC_STATE_PATH',
  'HAR_CONTROL_REGISTRY_PATH',
] as const;

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-targets-'));
  process.env.HAR_CREDENTIALS_PATH = path.join(tmpDir, 'credentials.json');
  process.env.HAR_PORTAL_TARGETS_PATH = path.join(tmpDir, 'portal-targets.json');
  process.env.HAR_PORTAL_SYNC_STATE_PATH = path.join(tmpDir, 'portal-sync-state.json');
  process.env.HAR_CONTROL_REGISTRY_PATH = path.join(tmpDir, 'repos.json');
  for (const key of ENV_KEYS) {
    if (key.endsWith('_PATH')) continue;
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

function makeRepo(name: string): string {
  const repoPath = path.join(tmpDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  return fs.realpathSync(repoPath);
}

function connectOrg(workspaceId: string, token = `${workspaceId}-token`) {
  return connectPortal({
    portalUrl: 'https://portal.example.com',
    workspaceId,
    workspaceName: workspaceId,
    token,
    refreshToken: `${workspaceId}-refresh`,
  });
}

function readFile(): { version: number; orgs: Array<Record<string, unknown>> } {
  return JSON.parse(fs.readFileSync(kernoOrgsPath(), 'utf8')) as { version: number; orgs: Array<Record<string, unknown>> };
}

const keyOf = (workspaceId: string) => `https://portal.example.com#${workspaceId}`;

describe('several org logins', () => {
  it('stores each org login on disk, 0600', () => {
    connectOrg('org_a');
    connectOrg('org_b');
    const file = readFile();
    expect(file.version).toBe(2);
    expect(file.orgs.map((org) => org.workspaceId)).toEqual(['org_a', 'org_b']);
    expect(fs.statSync(kernoOrgsPath()).mode & 0o777).toBe(0o600);
  });

  it('adds a second org next to the first: neither token is lost', () => {
    connectOrg('org_a');
    const added = connectOrg('org_b');

    expect(added.added).toBe(true);
    expect(listPortalConnections().map((record) => record.token)).toEqual(['org_a-token', 'org_b-token']);
    // The most recent login is the one a command with no --org acts on.
    expect(getActivePortalConnection()?.workspaceId).toBe('org_b');
    expect(readPortalCredentials()?.token).toBe('org_b-token');
  });

  it('keeps every org its own attached repos and trajectory setting', () => {
    const repoA = makeRepo('app-a');
    const repoB = makeRepo('app-b');
    connectOrg('org_a');
    attachRepoToPortal(repoA, keyOf('org_a'));
    writePortalConnectionTrajectoryPreference(true, keyOf('org_a'));
    connectOrg('org_b');
    attachRepoToPortal(repoB, keyOf('org_b'));

    expect(resolvePortalTarget(repoA)).toMatchObject({ workspaceId: 'org_a' });
    expect(resolvePortalTarget(repoB)).toMatchObject({ workspaceId: 'org_b' });
    expect(findPortalConnection('org_a')?.trajectoryForwarding).toBe(true);
    expect(findPortalConnection('org_b')?.trajectoryForwarding).toBe(false);
  });

  it('refreshes the tokens of a same-org login and keeps the rest', () => {
    const repo = makeRepo('app');
    connectOrg('org_a', 'old');
    attachRepoToPortal(repo);
    writePortalConnectionTrajectoryPreference(true);
    connectOrg('org_b');

    const again = connectOrg('org_a', 'new');

    expect(again.added).toBe(false);
    expect(listPortalConnections()).toHaveLength(2);
    expect(findPortalConnection('org_a')).toMatchObject({ token: 'new', trajectoryForwarding: true, attachedRepos: [repo] });
  });

  it('gives two orgs with the same slug distinct aliases, and refuses an ambiguous name', () => {
    connectPortal({ portalUrl: 'https://portal.example.com', workspaceId: 'org_1', workspaceSlug: 'acme', token: 't1' });
    connectPortal({ portalUrl: 'https://other.example.com', workspaceId: 'org_2', workspaceSlug: 'acme', token: 't2' });
    expect(listPortalConnections().map((record) => record.alias)).toEqual(['acme', 'acme-2']);
    expect(findPortalConnection('acme-2')?.workspaceId).toBe('org_2');
    expect(findPortalConnection('ORG_1')?.workspaceId).toBe('org_1');
    expect(findPortalConnection('nope')).toBeNull();
  });

  it('attaches repos to a login, once each, and throws without one', () => {
    const repo = makeRepo('app');
    expect(() => attachRepoToPortal(repo)).toThrow(/har kerno connect/);

    connectOrg('org_a');
    attachRepoToPortal(repo);
    attachRepoToPortal(repo);
    expect(listAttachedRepos()).toEqual([repo]);
  });

  it('adds an attached repo to a saved sync selection, so it reaches the workspace', () => {
    const other = makeRepo('other');
    const repo = makeRepo('app');
    writeSyncSelection([other]);
    connectOrg('org_a');

    attachRepoToPortal(repo);

    expect(readSyncSelection()).toEqual([other, repo]);
  });

  it('logs out of one org and leaves the other; with no org, of every org', () => {
    const repo = makeRepo('app');
    connectOrg('org_a');
    attachRepoToPortal(repo);
    connectOrg('org_b');

    expect(disconnectPortal(keyOf('org_a')).map((record) => record.workspaceId)).toEqual(['org_a']);
    expect(listPortalConnections().map((record) => record.workspaceId)).toEqual(['org_b']);
    expect(getPortalTarget(repo)).toBeNull();
    expect(disconnectPortal(keyOf('org_a'))).toEqual([]);

    expect(disconnectPortal().map((record) => record.workspaceId)).toEqual(['org_b']);
    expect(readPortalConnectionState()).toEqual({ connection: null, attachedRepos: [], connections: [] });
    expect(fs.existsSync(process.env.HAR_CREDENTIALS_PATH!)).toBe(false);
  });

  it('redacts tokens from list/show payloads', () => {
    const { record } = connectOrg('org_a', 'secret-token');
    expect(fs.readFileSync(kernoOrgsPath(), 'utf8')).toContain('secret-token');
    expect(redactPortalTargetRecord(record)).not.toHaveProperty('token');
    expect(redactPortalTargetRecord(record)).toMatchObject({ key: keyOf('org_a') });
  });
});

describe('migrating the one-login store of earlier CLIs', () => {
  function writeMultiOrgStore(defaultTarget?: string) {
    fs.writeFileSync(
      portalTargetsPath(),
      JSON.stringify({
        version: 1,
        ...(defaultTarget ? { defaultTarget } : {}),
        targets: [
          {
            alias: 'dev',
            portalUrl: 'https://portal.example.com',
            workspaceId: 'org_dev',
            token: 'dev-token',
            createdAt: '2026-01-01T00:00:00.000Z',
            lastUsedAt: '2026-03-01T00:00:00.000Z',
          },
          {
            alias: 'prod',
            portalUrl: 'https://portal.example.com',
            workspaceId: 'org_prod',
            token: 'prod-token',
            createdAt: '2026-01-01T00:00:00.000Z',
            lastUsedAt: '2026-02-01T00:00:00.000Z',
          },
        ],
        repoTargets: {
          '/repos/both': ['dev', 'prod'],
          '/repos/dev-only': ['dev'],
          '/repos/prod-only': ['prod'],
        },
      }),
    );
  }

  it('moves its login into kerno-orgs.json and leaves it with none, so an older CLI sends nothing', () => {
    writeMultiOrgStore('prod');

    const state = readPortalConnectionState();

    // A 2.x store held one login; a 1.x one could hold several: its default is kept, as before.
    expect(state.connection?.alias).toBe('prod');
    expect(state.attachedRepos.sort()).toEqual(['/repos/both', '/repos/prod-only']);
    expect(JSON.parse(fs.readFileSync(portalTargetsPath(), 'utf8'))).toEqual({ version: 1, targets: [] });
    expect(readFile().orgs).toEqual([expect.objectContaining({ alias: 'prod', token: 'prod-token' })]);
    expect(readPortalCredentials()?.token).toBe('prod-token');
  });

  it('falls back to the most recently used login without a defaultTarget', () => {
    writeMultiOrgStore();
    expect(getActivePortalConnection()?.alias).toBe('dev');
  });

  it('migrates once: a login an older CLI writes there later is not read', () => {
    writeMultiOrgStore('prod');
    readPortalConnectionState();
    writeMultiOrgStore('dev');
    expect(listPortalConnections().map((record) => record.alias)).toEqual(['prod']);
  });
});

describe('legacy credentials migration', () => {
  it('migrates ~/.har/credentials.json into the login store and removes it', () => {
    fs.writeFileSync(
      process.env.HAR_CREDENTIALS_PATH!,
      JSON.stringify({
        portalUrl: 'https://portal.example.com',
        token: 'legacy-token',
        workspace: 'acme',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    expect(fs.existsSync(portalTargetsPath())).toBe(false);

    migrateLegacyCredentialsIfNeeded();

    const connection = getActivePortalConnection();
    expect(connection?.workspaceId).toBe('slug:acme');
    expect(readPortalCredentials()?.token).toBe('legacy-token');
    expect(getPortalTarget()?.token).toBe('legacy-token');
    expect(fs.existsSync(process.env.HAR_CREDENTIALS_PATH!)).toBe(false);
  });

  it('attaches registered repos to the migrated connection', () => {
    const repoPath = path.join(__dirname, 'fixtures/minimal-harness');
    fs.writeFileSync(process.env.HAR_CONTROL_REGISTRY_PATH!, JSON.stringify({ repos: [repoPath] }));
    fs.writeFileSync(
      process.env.HAR_CREDENTIALS_PATH!,
      JSON.stringify({
        portalUrl: 'https://portal.example.com',
        token: 'legacy-token',
        workspace: 'acme',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );

    migrateLegacyCredentialsIfNeeded();

    expect(resolvePortalTarget(repoPath)?.token).toBe('legacy-token');
  });
});

describe('resolvePortalTarget', () => {
  it('prefers the HAR_PORTAL_URL + HAR_PORTAL_TOKEN override for the run', () => {
    connectOrg('org_a');
    process.env.HAR_PORTAL_URL = 'https://env.example.com/';
    process.env.HAR_PORTAL_TOKEN = 'env-token';

    expect(resolvePortalTarget(makeRepo('any'))).toEqual({
      url: 'https://env.example.com',
      token: 'env-token',
      identityKey: 'https://env.example.com',
    });
  });

  it('only resolves a login for repos attached to it', () => {
    const repo = makeRepo('app');
    connectOrg('org_a');
    expect(resolvePortalTarget(repo)).toBeNull();

    attachRepoToPortal(repo);
    expect(resolvePortalTarget(repo)).toMatchObject({ workspaceId: 'org_a', alias: 'org_a' });
  });
});

describe('isPortalTargetActive', () => {
  it('stays active when another org logs in, goes stale when its own org logs out', () => {
    const { record } = connectOrg('org_a');
    const target = recordToPortalTarget(record);
    expect(isPortalTargetActive(target)).toBe(true);

    connectOrg('org_b');
    expect(isPortalTargetActive(target)).toBe(true);

    disconnectPortal(keyOf('org_a'));
    expect(isPortalTargetActive(target)).toBe(false);
  });

  it('accepts the env override only while it is still set', () => {
    process.env.HAR_PORTAL_URL = 'https://env.example.com';
    process.env.HAR_PORTAL_TOKEN = 'env-token';
    const target = resolvePortalTarget()!;
    expect(isPortalTargetActive(target)).toBe(true);

    delete process.env.HAR_PORTAL_URL;
    expect(isPortalTargetActive(target)).toBe(false);
  });
});

describe('trajectory preference', () => {
  it('applies to one org only', () => {
    const { record } = connectOrg('org_a');
    writePortalConnectionTrajectoryPreference(true);
    expect(isPortalTrajectoryEnabledForTarget(recordToPortalTarget(record))).toBe(true);

    const next = connectOrg('org_b');
    expect(isPortalTrajectoryEnabledForTarget(recordToPortalTarget(record))).toBe(true);
    expect(isPortalTrajectoryEnabledForTarget(recordToPortalTarget(next.record))).toBe(false);
  });

  it('throws without a connection', () => {
    expect(() => writePortalConnectionTrajectoryPreference(true)).toThrow(/har kerno connect/);
  });
});

describe('workspace identity compatibility', () => {
  it('uses a slug: prefix when an older portal returns only the workspace slug', () => {
    expect(resolveWorkspaceId({ workspace: 'acme' })).toBe('slug:acme');
    expect(resolveWorkspaceId({ workspaceId: 'org_acme', workspace: 'acme' })).toBe('org_acme');
  });
});

describe('token refresh', () => {
  it("rotates one org's token and leaves the other's", () => {
    const { record } = connectOrg('org_a', 'old');
    connectOrg('org_b', 'b-token');
    updatePortalTargetTokens(recordToPortalTarget(record).identityKey, {
      token: 'new',
      expiresAt: '2026-03-01T00:00:00.000Z',
    });
    expect(findPortalConnection('org_a')).toMatchObject({
      token: 'new',
      refreshToken: 'org_a-refresh',
      expiresAt: '2026-03-01T00:00:00.000Z',
    });
    expect(findPortalConnection('org_b')).toMatchObject({ token: 'b-token' });
  });

  it('ignores a refresh for an org that was logged out', () => {
    const { record } = connectOrg('org_a', 'old');
    connectOrg('org_b', 'b-token');
    disconnectPortal(keyOf('org_a'));

    expect(updatePortalTargetTokens(recordToPortalTarget(record).identityKey, { token: 'late' })).toBeNull();
    expect(listPortalConnections()).toEqual([expect.objectContaining({ workspaceId: 'org_b', token: 'b-token' })]);
  });
});
