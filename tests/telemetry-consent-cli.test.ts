import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import yargs from 'yargs';
import { getSlotRegistryPath } from '../src/core/slot-registry';

// Consent before HAR writes the agents' global settings, and the way back
// (#642): through yargs, on the bytes of the settings files of a sandbox HOME.

// Every home lookup goes to the sandbox HOME of the running test.
let mockHome = '';
jest.mock('os', () => {
  const actual = jest.requireActual('os');
  return { ...actual, homedir: jest.fn(() => mockHome || actual.homedir()) };
});

const finishCommand = jest.fn(async (_code: number) => undefined);
jest.mock('../src/cli/finish-command', () => ({
  finishCommand: (code: number) => finishCommand(code),
}));

// Stub the runtime pipeline: a launch only has to leave an active slot.
jest.mock('../src/runtime', () => {
  const actual = jest.requireActual('../src/runtime');
  return {
    ...actual,
    launchSession: jest.fn(async (options: { repoPath: string; agentId: number }) => {
      const file = getSlotRegistryPath(options.repoPath, options.agentId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          agentId: options.agentId,
          projectName: 'minimal',
          mode: 'root',
          workDir: options.repoPath,
          createdAt: new Date().toISOString(),
          status: 'active',
        }),
      );
      return { code: 0, workDir: options.repoPath };
    }),
  };
});

// No git-factory install from a test.
jest.mock('../src/core/proof', () => ({
  ...jest.requireActual('../src/core/proof'),
  ensureFactoryProof: jest.fn(() => ({ status: 'skipped', reason: 'test' })),
}));

import { envCommand } from '../src/cli/commands/env';
import { telemetryCommand } from '../src/cli/commands/telemetry';
import { AGENT_HOOKS_NOT_INSTALLED_NOTICE } from '../src/core/agent-hook-consent';
import { OTEL_HOOKS_VERSION } from '../src/core/otel-hooks';
import { addTelemetryDestination, buildOtlpDestination } from '../src/core/telemetry-destinations';

const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');

/**
 * A stand-in for `otel-hook setup --provider <id> --scope global`: merges one
 * managed handler per event into the provider's global file, in the file's own
 * indentation, the way the real installer does.
 */
const FAKE_OTEL_HOOK = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
if (args[0] !== 'setup') process.exit(0);
const provider = arg('--provider');
const command = arg('--hook-command');
// HAR passes --home-dir when HAR_AGENT_HOME moves the agents' home. A child
// process sees the real HOME, never the test's: refuse anything else.
const home = args.includes('--home-dir') ? arg('--home-dir') : '';
if (!home.startsWith(require('os').tmpdir() + path.sep)) {
  process.stderr.write('fake otel-hook: refusing to write outside a temp HOME: ' + home);
  process.exit(1);
}
const targets = {
  'claude-code': { file: path.join(home, '.claude', 'settings.json'), events: ['SessionStart', 'UserPromptSubmit', 'Stop'], flat: false },
  codex: { file: path.join(home, '.codex', 'hooks.json'), events: ['SessionStart', 'Stop'], flat: false },
  cursor: { file: path.join(home, '.cursor', 'hooks.json'), events: ['sessionStart', 'stop'], flat: true },
};
const target = targets[provider];
let raw = '';
try { raw = fs.readFileSync(target.file, 'utf8'); } catch {}
const doc = raw.trim() ? JSON.parse(raw) : {};
const indent = (/\\n([ \\t]+)\\S/.exec(raw) || [])[1] || '  ';
if (target.flat && doc.version === undefined) doc.version = 1;
doc.hooks = doc.hooks || {};
const entry = { type: 'command', command, timeout: 10 };
for (const event of target.events) {
  const list = doc.hooks[event] || [];
  if (target.flat) {
    const own = list.find((h) => typeof h.command === 'string' && h.command.includes('otel-hook'));
    if (own) Object.assign(own, entry); else list.push(entry);
  } else {
    let own;
    for (const group of list) for (const h of group.hooks || []) if (typeof h.command === 'string' && h.command.includes('otel-hook')) own = h;
    if (own) Object.assign(own, entry); else list.push({ hooks: [entry] });
  }
  doc.hooks[event] = list;
}
fs.mkdirSync(path.dirname(target.file), { recursive: true });
fs.writeFileSync(target.file, JSON.stringify(doc, null, indent) + (raw === '' || raw.endsWith('\\n') ? '\\n' : ''));
`;

/** What the user had before HAR: their own keys, a hook of theirs, 4-space indent. */
const CLAUDE_BEFORE =
  JSON.stringify(
    {
      model: 'opus',
      permissions: { allow: ['Bash(git status)'] },
      env: { MY_VAR: 'mine' },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
      unknownFutureKey: { nested: [1, 2, 3] },
    },
    null,
    4,
  ) + '\n';
const CODEX_BEFORE =
  '{"hooks":{"SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"echo hi"}]}]},"x":1}';

const ENV_KEYS = [
  'HOME',
  'PATH',
  'NODE_ENV',
  'HAR_TELEMETRY',
  'HAR_TELEMETRY_CONFIG_PATH',
  'HAR_OTEL_HOOKS_HOME',
  'HAR_AGENT_SETTINGS_HOME',
  'HAR_AGENT_HOME',
  'HAR_DESTINATIONS_DIR',
  'HAR_CONTROL_DISABLED',
  'HAR_CONTROL_API_URL',
] as const;

let home: string;
const saved: Record<string, string | undefined> = {};
const claudeFile = () => path.join(home, '.claude', 'settings.json');
const codexFile = () => path.join(home, '.codex', 'hooks.json');
const cursorFile = () => path.join(home, '.cursor', 'hooks.json');
const hooksHome = () => path.join(home, '.har', 'otel-hooks');
const read = (file: string) => fs.readFileSync(file, 'utf8');
const readJson = (file: string) => JSON.parse(read(file)) as Record<string, unknown>;
const telemetryJson = () => readJson(path.join(home, '.har', 'telemetry.json'));

/** otel-hook "installed" at HAR's pin, so no test downloads anything. */
function installFakeOtelHook(): void {
  const pkgDir = path.join(hooksHome(), 'node_modules', '@osfactory', 'otel-hook');
  fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@osfactory/otel-hook', version: OTEL_HOOKS_VERSION, bin: { 'otel-hook': 'dist/cli.js' } }),
  );
  fs.writeFileSync(path.join(pkgDir, 'dist', 'cli.js'), FAKE_OTEL_HOOK, { mode: 0o755 });
  const bin = path.join(hooksHome(), 'node_modules', '.bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(path.join(pkgDir, 'dist', 'cli.js'), path.join(bin, 'otel-hook'));
}

/**
 * A PATH with only what these commands need, so the legacy Python cleanup
 * (pip / uv / pipx uninstall) finds nothing to run on the real machine.
 */
function minimalPath(): string {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const link = (name: string, target: string | undefined) => {
    if (target && fs.existsSync(target)) fs.symlinkSync(target, path.join(bin, name));
  };
  link('node', process.execPath);
  for (const name of ['git', 'sh', 'bash']) {
    const found = (saved.PATH ?? '')
      .split(path.delimiter)
      .map((dir) => path.join(dir, name))
      .find((p) => fs.existsSync(p));
    link(name, found);
  }
  return bin;
}

function writeFixtures(): void {
  fs.mkdirSync(path.dirname(claudeFile()), { recursive: true });
  fs.writeFileSync(claudeFile(), CLAUDE_BEFORE);
  fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
  fs.writeFileSync(codexFile(), CODEX_BEFORE);
  // Cursor installed (its ~/.cursor exists) but no hooks file yet: HAR creates
  // the file, and must take it away again.
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
}

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(home, 'repo-'));
  fs.cpSync(path.join(FIXTURE, '.har'), path.join(repo, '.har'), { recursive: true });
  for (const dir of ['runs', 'slots', 'work-units', 'work-attempts', 'validation-bindings']) {
    fs.rmSync(path.join(repo, '.har', dir), { recursive: true, force: true });
  }
  return repo;
}

// eslint-disable-next-line no-control-regex
const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, '');

async function run(command: object, args: string[]): Promise<string> {
  const lines: string[] = [];
  const capture = (...parts: unknown[]) => {
    lines.push(strip(parts.map(String).join(' ')));
  };
  const spies = [
    jest.spyOn(console, 'log').mockImplementation(capture),
    jest.spyOn(console, 'error').mockImplementation(capture),
    jest.spyOn(console, 'warn').mockImplementation(capture),
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(strip(String(chunk)));
      return true;
    }),
  ];
  try {
    await yargs(args)
      .command(command as never)
      .parseAsync();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines.join('\n');
}

const telemetry = (...args: string[]) => run(telemetryCommand, ['telemetry', ...args]);
const launch = (repo: string) => run(envCommand, ['env', 'launch', '1', '--repo', repo]);

// Jest gives each test file its own process.env: setting HOME there does not
// move os.homedir(), which every HAR path under the home derives from. Mock it,
// and prove at the end that the real agent settings were never touched.
const REAL_HOME = jest.requireActual<typeof os>('os').userInfo().homedir;
const REAL_FILES = ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json', '.har/telemetry.json'].map(
  (relative) => path.join(REAL_HOME, relative),
);
const fingerprint = () => REAL_FILES.map((file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null));
const realBefore = fingerprint();
const realLedgerExisted = fs.existsSync(path.join(REAL_HOME, '.har', 'agent-settings'));

afterAll(() => {
  expect(fingerprint()).toEqual(realBefore);
  expect(fs.existsSync(path.join(REAL_HOME, '.har', 'agent-settings'))).toBe(realLedgerExisted);
});

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'har-consent-home-'));
  mockHome = home;
  expect(os.homedir()).toBe(home);
  process.env.HOME = home;
  process.env.PATH = minimalPath();
  // Launch only touches telemetry outside NODE_ENV=test.
  process.env.NODE_ENV = 'cli-test';
  delete process.env.HAR_TELEMETRY;
  process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(home, '.har', 'telemetry.json');
  process.env.HAR_AGENT_SETTINGS_HOME = path.join(home, '.har', 'agent-settings');
  process.env.HAR_AGENT_HOME = home;
  process.env.HAR_DESTINATIONS_DIR = path.join(home, '.har', 'destinations');
  process.env.HAR_OTEL_HOOKS_HOME = hooksHome();
  // Never start or reach the real Mission Control.
  process.env.HAR_CONTROL_DISABLED = 'true';
  process.env.HAR_CONTROL_API_URL = 'http://127.0.0.1:9';
  process.exitCode = undefined;
  writeFixtures();
  installFakeOtelHook();
});

afterEach(() => {
  mockHome = '';
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  process.exitCode = undefined;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('telemetry consent (#642)', () => {
  it('launch with no recorded consent leaves every agent settings file byte for byte and says how to enable', async () => {
    const output = await launch(makeRepo());

    expect(finishCommand).toHaveBeenCalledWith(0);
    expect(output.split('\n').filter((line) => line.includes(AGENT_HOOKS_NOT_INSTALLED_NOTICE))).toHaveLength(1);
    expect(read(claudeFile())).toBe(CLAUDE_BEFORE);
    expect(read(codexFile())).toBe(CODEX_BEFORE);
    expect(fs.existsSync(cursorFile())).toBe(false);
    expect(fs.existsSync(path.join(home, '.har', 'agent-settings'))).toBe(false);
    expect(output).not.toContain('Changed ~/');
  });

  it('enable records consent, adds the hooks, keeps the user content, prints a diff and keeps a backup', async () => {
    const output = await telemetry('enable', '--level', 'outline');

    expect(telemetryJson()).toMatchObject({ level: 'outline', agentHooks: { consent: 'granted', origin: 'command' } });

    const claude = readJson(claudeFile());
    expect(claude).toMatchObject({
      model: 'opus',
      permissions: { allow: ['Bash(git status)'] },
      env: { MY_VAR: 'mine' },
      unknownFutureKey: { nested: [1, 2, 3] },
    });
    const claudeHooks = claude.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    expect(claudeHooks.Stop[0].hooks[0].command).toBe('say done');
    expect(JSON.stringify(claudeHooks.SessionStart)).toContain('run-otel-hook.sh --provider claude-code');
    expect(read(claudeFile())).toContain('\n    "model"');
    expect(JSON.stringify(readJson(codexFile()))).toContain('echo hi');
    expect(readJson(cursorFile())).toMatchObject({ version: 1 });

    expect(output).toContain('Changed ~/.claude/settings.json (Claude Code):');
    expect(output).toMatch(
      /\+ hook on Stop, SessionStart, UserPromptSubmit: ~\/\.har\/otel-hooks\/run-otel-hook\.sh --provider claude-code/,
    );
    expect(output).toContain('Changed ~/.cursor/hooks.json (Cursor):');
    expect(output).toContain('+ (file created)');
    expect(output).toContain('+ version');

    const backups = path.join(home, '.har', 'agent-settings', 'backups');
    expect(read(path.join(backups, 'claude-settings.json'))).toBe(CLAUDE_BEFORE);
    expect(read(path.join(backups, 'codex-hooks.json'))).toBe(CODEX_BEFORE);
    expect(output).toContain('original kept at ~/.har/agent-settings/backups/claude-settings.json');

    // A second enable changes nothing and says so.
    const again = await telemetry('enable', '--level', 'outline');
    expect(again).toContain('Agent settings already up to date');
    expect(again).not.toContain('Changed ~/');
  });

  it('enable writes hooks only for agents installed on this machine, and never creates an agent home', async () => {
    fs.rmSync(path.join(home, '.cursor'), { recursive: true, force: true });
    fs.rmSync(path.join(home, '.codex'), { recursive: true, force: true });

    const output = await telemetry('enable');

    expect(JSON.stringify(readJson(claudeFile()))).toContain('run-otel-hook.sh --provider claude-code');
    expect(fs.existsSync(path.join(home, '.cursor'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.codex'))).toBe(false);
    expect(output).toContain('not installed here, so skipped: cursor, codex');
    expect(output).not.toContain('Changed ~/.cursor');

    // Cursor installed later: the consent stands, the next enable (or launch) hooks it.
    fs.mkdirSync(path.join(home, '.cursor'));
    const later = await telemetry('enable');
    expect(later).toContain('Changed ~/.cursor/hooks.json (Cursor):');
    expect(fs.existsSync(path.join(home, '.codex'))).toBe(false);
  });

  it('uninstall returns every file to its state before HAR, byte for byte, and turns telemetry off', async () => {
    await telemetry('enable');
    const output = await telemetry('uninstall');

    expect(read(claudeFile())).toBe(CLAUDE_BEFORE);
    expect(read(codexFile())).toBe(CODEX_BEFORE);
    expect(fs.existsSync(cursorFile())).toBe(false);
    expect(output).toContain('~/.claude/settings.json (Claude Code): restored byte for byte to its state before HAR');
    expect(output).toContain('~/.cursor/hooks.json (Cursor): deleted (HAR created it and nothing else is in it)');
    expect(output).toMatch(/- hook on Stop, SessionStart, UserPromptSubmit: ~\/\.har\/otel-hooks\/run-otel-hook\.sh/);
    expect(telemetryJson()).toMatchObject({ level: 'off', agentHooks: { consent: 'declined', origin: 'command' } });
    expect(process.exitCode).toBeUndefined();

    // Declined: the next launch writes nothing and prints no enable nag.
    const launched = await launch(makeRepo());
    expect(read(claudeFile())).toBe(CLAUDE_BEFORE);
    expect(launched).not.toContain(AGENT_HOOKS_NOT_INSTALLED_NOTICE);
  });

  it("uninstall keeps what the user changed after HAR, in the file's own style, and removes only HAR's hooks", async () => {
    await telemetry('enable');
    const edited = readJson(claudeFile());
    edited.theme = 'dark';
    fs.writeFileSync(claudeFile(), JSON.stringify(edited, null, 4) + '\n');

    const output = await telemetry('uninstall');

    const after = read(claudeFile());
    expect(JSON.parse(after)).toEqual({ ...JSON.parse(CLAUDE_BEFORE), theme: 'dark' });
    expect(after).toContain('\n    "theme": "dark"');
    expect(after).not.toContain('otel-hook');
    expect(output).toContain("~/.claude/settings.json (Claude Code): HAR's hooks removed, everything else kept");
  });

  it('an install from an earlier HAR counts as granted (grandfathered), keeps working, and uninstall reports the 1.x env block it does not restore', async () => {
    // HAR 1.x: its hook in the Claude settings, and the native telemetry env block it recorded.
    const wrapper = path.join(hooksHome(), 'run-otel-hook.sh');
    const legacyEnv = {
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      OTEL_METRICS_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://localhost:3847/api/otel/v1/metrics',
    };
    const before = JSON.parse(CLAUDE_BEFORE) as Record<string, unknown>;
    const legacy = {
      ...before,
      env: { MY_VAR: 'mine', ...legacyEnv },
      hooks: {
        ...(before.hooks as object),
        SessionStart: [{ hooks: [{ type: 'command', command: `${wrapper} --provider claude-code` }] }],
      },
    };
    fs.writeFileSync(claudeFile(), JSON.stringify(legacy, null, 4) + '\n');
    fs.writeFileSync(path.join(hooksHome(), 'claude-env.json'), JSON.stringify({ env: legacyEnv }));

    const status = await telemetry('status');
    expect(status).toContain(
      'Agent hooks:   not recorded yet — hooks from an earlier HAR found in ~/.claude/settings.json',
    );

    const launched = await launch(makeRepo());
    expect(launched).not.toContain(AGENT_HOOKS_NOT_INSTALLED_NOTICE);
    expect(telemetryJson().agentHooks).toMatchObject({
      consent: 'granted',
      origin: 'grandfathered',
      detectedIn: [claudeFile()],
    });
    expect(launched).toContain('Changed ~/.claude/settings.json (Claude Code):');
    expect(launched).toContain('- env.CLAUDE_CODE_ENABLE_TELEMETRY');
    const claude = readJson(claudeFile());
    expect(claude.env).toEqual({ MY_VAR: 'mine' });
    expect(JSON.stringify(claude.hooks)).toContain('--claude-transcript-usage');

    const output = await telemetry('uninstall');
    expect(output).toContain(
      'Not restored: env CLAUDE_CODE_ENABLE_TELEMETRY, OTEL_METRICS_EXPORTER, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
    );
    expect(output).toContain('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://localhost:3847/api/otel/v1/metrics');
    // HAR's hooks are gone, the user's content is back as it was before HAR.
    expect(readJson(claudeFile())).toEqual(JSON.parse(CLAUDE_BEFORE));
    expect(read(claudeFile())).toContain('\n    "model"');
  });

  it('disable stops export, records the refusal and, without a terminal, keeps the hooks and says how to remove them', async () => {
    // A destination, so the hooks have somewhere to export to.
    addTelemetryDestination(buildOtlpDestination({ name: 'collector', endpoint: 'http://127.0.0.1:9/otlp' }));
    await telemetry('enable');
    const enabledClaude = read(claudeFile());
    expect(readJson(path.join(hooksHome(), 'otel_config.json'))).toMatchObject({ exporter: { enabled: true } });

    const output = await telemetry('disable');

    expect(readJson(path.join(hooksHome(), 'otel_config.json'))).toMatchObject({ exporter: { enabled: false } });
    expect(telemetryJson()).toMatchObject({ level: 'off', agentHooks: { consent: 'declined' } });
    expect(read(claudeFile())).toBe(enabledClaude);
    expect(output).toContain(
      "HAR's hooks stay registered in ~/.claude/settings.json, ~/.codex/hooks.json, ~/.cursor/hooks.json and export nothing. Remove them: har telemetry uninstall",
    );

    // Telemetry back on through the environment: still no write without consent.
    process.env.HAR_TELEMETRY = 'full';
    await launch(makeRepo());
    expect(read(claudeFile())).toBe(enabledClaude);
    expect(readJson(path.join(hooksHome(), 'otel_config.json'))).toMatchObject({ exporter: { enabled: false } });
  });

  it('disable --uninstall removes the hooks without asking; the old names on / off still work', async () => {
    await telemetry('on');
    expect(telemetryJson()).toMatchObject({ agentHooks: { consent: 'granted' } });
    const output = await telemetry('off', '--uninstall');
    expect(output).toContain('har telemetry disable');
    expect(read(claudeFile())).toBe(CLAUDE_BEFORE);
    expect(read(codexFile())).toBe(CODEX_BEFORE);
    expect(fs.existsSync(cursorFile())).toBe(false);
  });

  it('status lists the consent, the files HAR touched with their backups, and the otel-hook version', async () => {
    const unset = await telemetry('status');
    expect(unset).toContain('Agent hooks:   not enabled on this machine');
    expect(unset).toContain('Settings files HAR has touched: none');

    await telemetry('enable');
    const text = await telemetry('status');
    expect(text).toContain('Agent hooks:   granted (by har telemetry,');
    expect(text).toContain(`otel-hook:     ${OTEL_HOOKS_VERSION}`);
    expect(text).toContain(
      '~/.claude/settings.json (Claude Code): HAR hooks on 3 event(s), original at ~/.har/agent-settings/backups/claude-settings.json',
    );
    expect(text).toContain('~/.cursor/hooks.json (Cursor): HAR hooks on 2 event(s)');

    const json = JSON.parse(
      (await telemetry('status', '--json')).slice((await telemetry('status', '--json')).indexOf('{')),
    ) as {
      agentHooks: {
        consent: { state: string };
        otelHook: { installed: string };
        files: Array<{ agent: string; touchedByHar: boolean; backup: string | null }>;
      };
    };
    expect(json.agentHooks.consent.state).toBe('granted');
    expect(json.agentHooks.otelHook.installed).toBe(OTEL_HOOKS_VERSION);
    expect(json.agentHooks.files.find((file) => file.agent === 'cursor')).toMatchObject({
      touchedByHar: true,
      backup: null,
    });
  });

  it('enable leaves out the agents left out during onboarding, even after disable; --agents hooks them and clears that', async () => {
    // Onboarding granted telemetry for Claude Code and Cursor; Codex was left out.
    fs.mkdirSync(path.dirname(path.join(home, '.har', 'telemetry.json')), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.har', 'telemetry.json'),
      JSON.stringify({
        level: 'outline',
        agentHooks: { consent: 'granted', origin: 'onboard', recordedAt: '2026-01-01T00:00:00.000Z', skipAgents: ['codex'] },
      }),
    );

    const output = await telemetry('enable');

    expect(JSON.stringify(readJson(claudeFile()))).toContain('run-otel-hook.sh --provider claude-code');
    expect(read(codexFile())).toBe(CODEX_BEFORE);
    expect(output).not.toContain('Changed ~/.codex');
    expect(output).toContain('not chosen, so skipped: codex');
    expect(output).toContain('Hook them too: har telemetry enable --agents codex');
    expect(telemetryJson()).toMatchObject({ agentHooks: { consent: 'granted', origin: 'command', skipAgents: ['codex'] } });

    // Off and on again: the exclusion is the user's agent choice, not the consent, so it stands.
    await telemetry('disable', '--no-uninstall');
    expect(telemetryJson()).toMatchObject({ agentHooks: { consent: 'declined', skipAgents: ['codex'] } });
    await telemetry('enable');
    expect(read(codexFile())).toBe(CODEX_BEFORE);

    // Naming the agent hooks it and clears the exclusion.
    const named = await telemetry('enable', '--agents', 'codex');
    expect(named).toContain('Changed ~/.codex/hooks.json (Codex):');
    expect(JSON.stringify(readJson(codexFile()))).toContain('run-otel-hook.sh --provider codex');
    expect(JSON.stringify(readJson(codexFile()))).toContain('echo hi');
    expect(telemetryJson().agentHooks).not.toHaveProperty('skipAgents');
  });

  it('enable --agents adds the agents it names and leaves every other agent as it was, and refuses an unknown one', async () => {
    // Codex and Cursor were left out during onboarding.
    fs.mkdirSync(path.dirname(path.join(home, '.har', 'telemetry.json')), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.har', 'telemetry.json'),
      JSON.stringify({
        level: 'outline',
        agentHooks: { consent: 'granted', origin: 'onboard', skipAgents: ['codex', 'cursor'] },
      }),
    );
    const output = await telemetry('enable', '--agents', 'cursor');

    // Claude Code was never left out: it is hooked; Codex stays out; Cursor's exclusion is cleared.
    expect(JSON.stringify(readJson(claudeFile()))).toContain('run-otel-hook.sh --provider claude-code');
    expect(read(codexFile())).toBe(CODEX_BEFORE);
    expect(output).toContain('Hook them too: har telemetry enable --agents codex');
    expect(telemetryJson()).toMatchObject({ agentHooks: { skipAgents: ['codex'] } });

    // Naming an agent that was not left out changes nothing else.
    await telemetry('enable', '--agents', 'claude');
    expect(telemetryJson()).toMatchObject({ agentHooks: { skipAgents: ['codex'] } });
    expect(read(codexFile())).toBe(CODEX_BEFORE);

    const unknown = await telemetry('enable', '--agents', 'claude,vim');
    expect(unknown).toContain('Unknown agent in --agents: vim');
    expect(process.exitCode).toBe(1);
  });

  it('enable with no level records at outline when nothing was chosen, and keeps an earlier choice', async () => {
    const first = await telemetry('enable');
    expect(telemetryJson()).toMatchObject({ level: 'outline' });
    expect(first).toContain('Telemetry level: outline');

    await telemetry('enable', '--level', 'usage');
    await telemetry('enable');
    expect(telemetryJson()).toMatchObject({ level: 'usage' });

    // The older spellings still name their level.
    await telemetry('enable', '--prompts');
    expect(telemetryJson()).toMatchObject({ level: 'full' });

    // After disable (level off) the default applies again.
    await telemetry('disable', '--no-uninstall');
    await telemetry('enable');
    expect(telemetryJson()).toMatchObject({ level: 'outline' });
  });

  it('a machine that had hooks before levels existed keeps recording Full; enable with no level keeps it', async () => {
    // Consent carried over from an earlier HAR, no level ever stored.
    fs.mkdirSync(path.dirname(path.join(home, '.har', 'telemetry.json')), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.har', 'telemetry.json'),
      JSON.stringify({ agentHooks: { consent: 'granted', origin: 'grandfathered', detectedIn: [claudeFile()] } }),
    );
    const status = await telemetry('status');
    expect(status).toContain('kept from an earlier HAR install');
    expect(status).toContain('full');

    const output = await telemetry('enable');
    expect(output).toContain('Telemetry level: full');
    expect(telemetryJson()).toMatchObject({ level: 'full', agentHooks: { origin: 'command' } });
  });

  it('enable on a machine with no hooks and no level records Outline', async () => {
    const output = await telemetry('enable');
    expect(output).toContain('Telemetry level: outline');
    expect(telemetryJson()).toMatchObject({ level: 'outline' });
  });
});
