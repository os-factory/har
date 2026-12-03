// Sync must stay bounded and scoped: requests time out and stop at the sync's
// deadline, transient errors are retried, unattended syncs only touch the
// saved selection.
jest.mock('../src/core/control-repo-path', () => ({
  canonicalizeControlRepoPath: (p: string) => p,
  resolveMainWorkingTree: () => null,
  listLinkedWorktrees: () => [],
}));
jest.mock('../src/core/control-registry', () => ({
  ...jest.requireActual('../src/core/control-registry'),
  listRegisteredRepos: () => ['/repo/selected', '/repo/other'],
  isRepoPortalSyncEnabled: () => false,
}));
jest.mock('../src/core/portal-credentials', () => ({ readPortalCredentials: jest.fn(() => null) }));
jest.mock('../src/core/runs', () => ({ listRuns: () => [] }));
jest.mock('../src/core/slot-status', () => ({
  collectEnvironmentStatus: () => ({ slots: [], generatedAt: '2026-01-01T00:00:00.000Z' }),
}));
jest.mock('../src/core/validations', () => ({ listValidations: () => [] }));
jest.mock('../src/core/work-units', () => ({
  listWorkUnits: () => [],
  listWorkAttempts: () => [],
  listValidationBindings: () => [],
}));
jest.mock('../src/core/telemetry-config', () => ({
  isTelemetryEnabled: () => false,
  isPortalTrajectoryEnabled: () => false,
  getTelemetrySignals: () => ({ metrics: true, logs: true, prompts: true, traces: true }),
  readTelemetryPreference: () => ({ enabled: false, signals: {}, portalTrajectory: false }),
}));
jest.mock('../src/harness/manifest', () => ({
  readManifest: () => null,
  resolveHarnessRoot: (p: string) => p,
}));
jest.mock('../src/harness/stages', () => ({ readStageRegistry: () => null }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { syncAllKnownReposWithControl, syncRepoWithControlAsync } from '../src/core/control-sync';
import { writeSyncSelection } from '../src/core/control-sync-selection';
import { runWithDeadline, SyncDeadlineError, syncFetch } from '../src/core/sync-request';

const realFetch = global.fetch;
let tmp: string;

function setFetch(fn: jest.Mock): jest.Mock {
  (global as unknown as { fetch: unknown }).fetch = fn;
  return fn;
}

function ok(json: unknown = {}): Partial<Response> {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async (): Promise<string> => '',
    json: async (): Promise<unknown> => json,
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'har-sync-resilience-'));
  process.env.HAR_CONTROL_SYNC_SELECTION_PATH = path.join(tmp, 'sync-selection.json');
});
afterEach(() => {
  (global as unknown as { fetch: unknown }).fetch = realFetch;
  delete process.env.HAR_CONTROL_SYNC_SELECTION_PATH;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('sync requests', () => {
  it('cancels the in-flight request at the deadline and starts no other', async () => {
    const started: string[] = [];
    setFetch(
      jest.fn((url: string, init?: RequestInit) => {
        started.push(url);
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      }),
    );

    const work = async () => {
      await syncFetch('http://mc/one').catch(() => undefined);
      await syncFetch('http://mc/two');
    };

    await expect(runWithDeadline(work, 50, 'control sync')).rejects.toBeInstanceOf(
      SyncDeadlineError,
    );
    // Let the cancelled work settle: it must not reach the second request.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual(['http://mc/one']);
  });

  it('times out a request that never answers', async () => {
    setFetch(
      jest.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
    );
    await expect(syncFetch('http://hq/sync', {}, 30)).rejects.toThrow(
      'request timed out after 30ms',
    );
  });
});

describe('unattended all-repos sync', () => {
  it('only touches the repos in the saved sync selection', async () => {
    writeSyncSelection(['/repo/selected']);
    const fetchMock = setFetch(
      jest.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/api/repos') && init?.method === 'POST') {
          return ok({ id: `id-${JSON.parse(String(init.body)).path}` });
        }
        return ok([]);
      }),
    );

    const result = await syncAllKnownReposWithControl({ apiUrl: 'http://mc' });

    const registered = fetchMock.mock.calls
      .filter(([url, init]) => String(url).endsWith('/api/repos') && init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init.body)).path);
    expect(registered).toEqual(['/repo/selected']);
    expect(result).toEqual({ synced: 1, failed: 0, repoPaths: ['/repo/selected'] });
  });
});

describe('automatic sync skip hint', () => {
  const repo = '/repo/other';
  let stderr: string[];
  let writeSpy: jest.SpyInstance;
  let nodeEnv: string | undefined;

  beforeEach(() => {
    nodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    process.env.HAR_CONTROL_API_URL = 'http://mc';
    delete process.env.HAR_CONTROL_DISABLED;
    delete process.env.HAR_CONTROL_VERBOSE;
    writeSyncSelection(['/repo/selected']);
    stderr = [];
    writeSpy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    writeSpy.mockRestore();
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    delete process.env.HAR_CONTROL_API_URL;
    delete process.env.HAR_CONTROL_DISABLED;
    delete process.env.HAR_CONTROL_VERBOSE;
  });

  function health(up: boolean): jest.Mock {
    return setFetch(
      jest.fn(async (url: string) => {
        if (String(url).endsWith('/api/health')) {
          return {
            ok: up,
            status: up ? 200 : 503,
            statusText: up ? 'OK' : 'Unavailable',
            text: async () => '',
            json: async () => ({ ok: up }),
          };
        }
        return ok({ id: 'repo-1' });
      }),
    );
  }

  it('stays quiet when Mission Control is disabled', async () => {
    process.env.HAR_CONTROL_DISABLED = 'true';
    const fetchMock = health(true);

    await syncRepoWithControlAsync(repo);

    expect(stderr.join('')).not.toContain('sync skipped');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stays quiet when Mission Control is not running', async () => {
    health(false);

    await syncRepoWithControlAsync(repo);

    expect(stderr.join('')).not.toContain('sync skipped');
  });

  it('names the command once while Mission Control is up', async () => {
    health(true);

    await syncRepoWithControlAsync(repo);
    await syncRepoWithControlAsync(repo);

    expect(stderr.filter((line) => line.includes('sync skipped'))).toEqual([
      '[har control] sync skipped: /repo/other is not in the Mission Control sync selection — ' +
        'turn it on with har control register (or har control sync --select)\n',
    ]);
  });

  it('says it again after the saved selection changes', async () => {
    health(true);

    await syncRepoWithControlAsync(repo);
    writeSyncSelection(['/repo/selected', '/repo/elsewhere']);
    await syncRepoWithControlAsync(repo);

    expect(stderr.filter((line) => line.includes('sync skipped'))).toHaveLength(2);
  });

  it('reports an unreachable Mission Control only when verbose', async () => {
    process.env.HAR_CONTROL_VERBOSE = 'true';
    health(false);

    await syncRepoWithControlAsync(repo);

    expect(stderr.join('')).toContain('[har control] sync skipped: not reachable at http://mc\n');
  });
});
