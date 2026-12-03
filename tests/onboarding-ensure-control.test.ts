const ensureTelemetryInfrastructure = jest.fn();
const ensureRepoRegisteredWithControl = jest.fn();
const isControlApiReachable = jest.fn();
const startControlAndSync = jest.fn();
const includeInSyncSelection = jest.fn();

jest.mock('../src/core/control-config', () => ({
  getControlApiUrl: () => 'http://127.0.0.1:3847',
}));
jest.mock('../src/core/telemetry-ensure', () => ({
  ensureTelemetryInfrastructure: (...args: unknown[]) => ensureTelemetryInfrastructure(...args),
}));
jest.mock('../src/core/control-sync', () => ({
  isControlApiReachable: (...args: unknown[]) => isControlApiReachable(...args),
  ensureRepoRegisteredWithControl: (...args: unknown[]) => ensureRepoRegisteredWithControl(...args),
}));
jest.mock('../src/core/control-lifecycle', () => ({
  startControlAndSync: (...args: unknown[]) => startControlAndSync(...args),
}));
jest.mock('../src/core/control-sync-selection', () => ({
  includeInSyncSelection: (...args: unknown[]) => includeInSyncSelection(...args),
}));

import { defaultEnsureControl } from '../src/core/onboarding';

describe('defaultEnsureControl', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('registers the repo with Mission Control once telemetry brings it up reachable', async () => {
    ensureTelemetryInfrastructure.mockResolvedValue({
      started: true,
      reachable: true,
      apiUrl: 'http://127.0.0.1:3847',
    });

    const result = await defaultEnsureControl({
      startControl: true,
      telemetry: 'full',
      cwd: '/repos/demo',
    });

    expect(result.started).toBe(true);
    expect(result.presence).toBe('started');
    expect(includeInSyncSelection).toHaveBeenCalledWith('/repos/demo');
    expect(ensureRepoRegisteredWithControl).toHaveBeenCalledWith(
      '/repos/demo',
      'http://127.0.0.1:3847',
    );
  });

  it('reports already running when Mission Control was up before this onboard started it', async () => {
    ensureTelemetryInfrastructure.mockResolvedValue({
      started: false,
      reachable: true,
      apiUrl: 'http://127.0.0.1:3847',
    });

    const result = await defaultEnsureControl({
      startControl: true,
      telemetry: 'full',
      cwd: '/repos/demo',
    });

    expect(result.started).toBe(true);
    expect(result.presence).toBe('already-running');
    expect(includeInSyncSelection).toHaveBeenCalledWith('/repos/demo');
    expect(ensureRepoRegisteredWithControl).toHaveBeenCalledWith(
      '/repos/demo',
      'http://127.0.0.1:3847',
    );
  });

  it('does not register when Mission Control never becomes reachable', async () => {
    ensureTelemetryInfrastructure.mockResolvedValue({
      started: false,
      reachable: false,
      apiUrl: 'http://127.0.0.1:3847',
      warning: 'not reachable',
    });

    await defaultEnsureControl({ startControl: true, telemetry: 'full', cwd: '/repos/demo' });

    // Opting in selects the repo even when startup does not reach Mission Control.
    expect(includeInSyncSelection).toHaveBeenCalledWith('/repos/demo');
    expect(ensureRepoRegisteredWithControl).not.toHaveBeenCalled();
  });

  it('registers when Mission Control was already running and startControl is skipped', async () => {
    ensureTelemetryInfrastructure.mockResolvedValue({ started: false, reachable: false });
    isControlApiReachable.mockResolvedValue(true);

    const result = await defaultEnsureControl({
      startControl: false,
      telemetry: 'full',
      cwd: '/repos/demo',
    });

    expect(result.started).toBe(false);
    expect(result.presence).toBe('already-running');
    expect(ensureRepoRegisteredWithControl).toHaveBeenCalledWith(
      '/repos/demo',
      'http://127.0.0.1:3847',
    );
    // --no-control does not opt the repo into a saved selection.
    expect(includeInSyncSelection).not.toHaveBeenCalled();
  });

  it('skips registration when telemetry is off and still reports a server that is already up', async () => {
    isControlApiReachable.mockResolvedValue(true);

    const result = await defaultEnsureControl({ startControl: false, telemetry: 'off', cwd: '/repos/demo' });

    expect(result.presence).toBe('already-running');
    expect(ensureTelemetryInfrastructure).not.toHaveBeenCalled();
    expect(ensureRepoRegisteredWithControl).not.toHaveBeenCalled();
    expect(includeInSyncSelection).not.toHaveBeenCalled();
  });

  it('selects the repo before the sync that follows a telemetry-off startup', async () => {
    startControlAndSync.mockResolvedValue({ code: 0, apiUrl: 'http://127.0.0.1:3847' });

    await defaultEnsureControl({ startControl: true, telemetry: 'off', cwd: '/repos/demo' });

    expect(includeInSyncSelection).toHaveBeenCalledWith('/repos/demo');
    expect(includeInSyncSelection.mock.invocationCallOrder[0]).toBeLessThan(
      startControlAndSync.mock.invocationCallOrder[0],
    );
  });

  it('skips registration when telemetry is off and Mission Control is down', async () => {
    isControlApiReachable.mockResolvedValue(false);

    const result = await defaultEnsureControl({ startControl: false, telemetry: 'off', cwd: '/repos/demo' });

    expect(result.presence).toBe('not-started');
    expect(result.warning).toBeUndefined();
    expect(ensureTelemetryInfrastructure).not.toHaveBeenCalled();
    expect(ensureRepoRegisteredWithControl).not.toHaveBeenCalled();
  });

  it('registers after starting Mission Control with telemetry off', async () => {
    startControlAndSync.mockResolvedValue({ code: 0, apiUrl: 'http://127.0.0.1:3847' });

    const result = await defaultEnsureControl({ startControl: true, telemetry: 'off', cwd: '/repos/demo' });

    expect(result.presence).toBe('started');
    expect(ensureRepoRegisteredWithControl).toHaveBeenCalledWith(
      '/repos/demo',
      'http://127.0.0.1:3847',
    );
  });
});
