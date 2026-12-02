import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AGENT_SESSION_ENV } from '../packages/schemas/src/session-attribution';

/**
 * Keep unit tests from writing to the developer's real ~/.har/repos.json.
 * Spawned CLI subprocesses inherit this via process.env.
 */
const harHome = fs.mkdtempSync(path.join(os.tmpdir(), 'har-jest-home-'));
process.env.HAR_CONTROL_REGISTRY_PATH = path.join(harHome, 'repos.json');
// Nor read the developer's saved `har control sync` selection, which scopes syncs.
process.env.HAR_CONTROL_SYNC_SELECTION_PATH = path.join(harHome, 'sync-selection.json');
process.env.HAR_OBSERVATION_LEDGER_PATH = path.join(harHome, 'observation-ledger.json');
// Nor read (or write) the developer's real HAR HQ connection.
process.env.HAR_PORTAL_TARGETS_PATH = path.join(harHome, 'portal-targets.json');
// Never report test failures to Sentry, and never touch the real ~/.har/error-reporting.json.
// HAR_ERROR_REPORTING=0 also covers spawned `dist/` CLIs built locally with a DSN.
delete process.env.HAR_SENTRY_DSN;
process.env.HAR_ERROR_REPORTING = '0';
process.env.HAR_ERROR_REPORTING_CONFIG_PATH = path.join(harHome, 'error-reporting.json');

afterAll(() => {
  fs.rmSync(harHome, { recursive: true, force: true });
  delete process.env.HAR_CONTROL_REGISTRY_PATH;
  delete process.env.HAR_CONTROL_SYNC_SELECTION_PATH;
  delete process.env.HAR_OBSERVATION_LEDGER_PATH;
  delete process.env.HAR_PORTAL_TARGETS_PATH;
});

// Tests run inside coding agents: never let the developer's own agent session
// (ADR 0003) leak into launch / teardown bindings recorded by tests.
for (const name of Object.values(AGENT_SESSION_ENV)) {
  delete process.env[name];
}
