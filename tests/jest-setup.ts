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
// Nor read (or write) the developer's real Kerno connection.
process.env.HAR_PORTAL_TARGETS_PATH = path.join(harHome, 'portal-targets.json');
// ...nor migrate the developer's legacy ~/.har/credentials.json into it.
process.env.HAR_CREDENTIALS_PATH = path.join(harHome, 'credentials.json');
// Nor send verification spans to the developer's real OTLP destinations.
process.env.HAR_DESTINATIONS_DIR = path.join(harHome, 'destinations');
// Nor open or close segments in the developer's real session context files (ADR 0004).
process.env.HAR_SESSIONS_DIR = path.join(harHome, 'sessions');
// Nor rewrite the developer's real otel-hook config when a destination changes.
process.env.HAR_OTEL_HOOKS_HOME = path.join(harHome, 'otel-hooks');
// Nor record edits of agent settings files in the developer's real ~/.har.
process.env.HAR_AGENT_SETTINGS_HOME = path.join(harHome, 'agent-settings');
// Nor read or write the developer's real ~/.claude, ~/.codex or ~/.cursor settings.
process.env.HAR_AGENT_HOME = path.join(harHome, 'agent-home');
// Nor run (or install) the git-factory HAR manages in the developer's ~/.har.
process.env.HAR_FACTORY_PROOF_HOME = path.join(harHome, 'factory-proof');
// Never report test failures to Sentry, and never touch the real ~/.har/error-reporting.json.
// HAR_ERROR_REPORTING=0 also covers spawned `dist/` CLIs built locally with a DSN.
delete process.env.HAR_SENTRY_DSN;
process.env.HAR_ERROR_REPORTING = '0';
process.env.HAR_ERROR_REPORTING_CONFIG_PATH = path.join(harHome, 'error-reporting.json');
// Nor read the developer's ~/.har/preferences.json (launch reads commitGate.install, #541).
process.env.HAR_PREFERENCES_PATH = path.join(harHome, 'preferences.json');

// Nor read the developer's global or system git config. CI runners have none (no identity,
// no default branch, no hooksPath), so a test that leans on it passes locally and fails in CI.
// Tests that commit set user.name/user.email in their repo, as CI requires.
const gitConfigGlobal = path.join(harHome, 'gitconfig');
fs.writeFileSync(gitConfigGlobal, '');
process.env.GIT_CONFIG_GLOBAL = gitConfigGlobal;
process.env.GIT_CONFIG_NOSYSTEM = '1';

afterAll(() => {
  fs.rmSync(harHome, { recursive: true, force: true });
  delete process.env.HAR_CONTROL_REGISTRY_PATH;
  delete process.env.HAR_CONTROL_SYNC_SELECTION_PATH;
  delete process.env.HAR_PORTAL_TARGETS_PATH;
  delete process.env.HAR_CREDENTIALS_PATH;
  delete process.env.HAR_DESTINATIONS_DIR;
  delete process.env.HAR_SESSIONS_DIR;
  delete process.env.HAR_OTEL_HOOKS_HOME;
  delete process.env.HAR_FACTORY_PROOF_HOME;
  delete process.env.HAR_AGENT_SETTINGS_HOME;
  delete process.env.HAR_AGENT_HOME;
  delete process.env.HAR_PREFERENCES_PATH;
  delete process.env.GIT_CONFIG_GLOBAL;
  delete process.env.GIT_CONFIG_NOSYSTEM;
});

// Tests run inside coding agents: never let the developer's own agent session
// (ADR 0003) leak into launch / teardown bindings recorded by tests.
for (const name of Object.values(AGENT_SESSION_ENV)) {
  delete process.env[name];
}
