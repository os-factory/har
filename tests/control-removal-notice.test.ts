import yargs from 'yargs';
import { CONTROL_REMOVAL_NOTICE } from '../src/core/control-removal';

// Mission Control never starts here: the lifecycle is stubbed.
const readiness = { warnings: [] as string[], controlAlreadyRunning: false };
jest.mock('../src/core/control-port', () => ({
  ...jest.requireActual('../src/core/control-port'),
  inspectControlUpReadiness: () => readiness,
}));
jest.mock('../src/core/control-config', () => ({
  ...jest.requireActual('../src/core/control-config'),
  isControlEnabled: () => false,
}));
jest.mock('../src/core/control-lifecycle', () => ({
  ...jest.requireActual('../src/core/control-lifecycle'),
  controlContainerOtlpGrpcHostPort: () => null,
  startMissionControl: jest.fn(async () => ({ code: 0, apiUrl: 'http://127.0.0.1:1', imageRef: 'test' })),
  startControlAndSync: jest.fn(async () => ({
    code: 0,
    apiUrl: 'http://127.0.0.1:1',
    synced: 0,
    failed: 0,
    apiReady: true,
  })),
}));
jest.mock('../src/cli/commands/telemetry-destination', () => ({
  ...jest.requireActual('../src/cli/commands/telemetry-destination'),
  refreshAgentRouteAndReport: jest.fn(),
}));

import { controlCommand } from '../src/cli/commands/control';
import { handleMcpToolCall } from '../src/mcp/server';

describe('the Mission Control removal notice', () => {
  it('says when it goes, that 2.x is unaffected, and where to read more', () => {
    expect(CONTROL_REMOVAL_NOTICE).toContain('removed in HAR 3.0');
    expect(CONTROL_REMOVAL_NOTICE).toContain('every 2.x release');
    expect(CONTROL_REMOVAL_NOTICE).toContain('/docs/guides/mission-control/#removal-in-har-30');
  });

  it.each([false, true])('is printed once on stderr by har control up (already running: %s)', async (running) => {
    readiness.controlAlreadyRunning = running;
    const stderr = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const stdout = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await yargs(['control', 'up']).command(controlCommand).parseAsync();
      const lines = stderr.mock.calls.map((call) => String(call[0]));
      expect(lines.filter((line) => line.includes(CONTROL_REMOVAL_NOTICE))).toHaveLength(1);
      expect(stdout.mock.calls.flat().join('')).not.toContain('removed in HAR 3.0');
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });

  it('is returned by the har_control_up MCP tool', async () => {
    const response = await handleMcpToolCall('har_control_up', { repo: '.' });
    expect(JSON.parse(response.content[0].text).notice).toBe(CONTROL_REMOVAL_NOTICE);
  });
});
