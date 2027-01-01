import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import yargs from 'yargs';

// The seven onboarding steps (`har onboard`) and their reuse by
// `har env maintain`, through yargs, in a sandbox HOME, with every terminal
// question answered by a stubbed prompter and the Kerno sign-in stubbed at
// its module seam.

let mockHome = '';
jest.mock('os', () => {
  const actual = jest.requireActual('os');
  return { ...actual, homedir: jest.fn(() => mockHome || actual.homedir()) };
});

const finishCommand = jest.fn(async (_code: number) => undefined);
jest.mock('../../src/cli/finish-command', () => ({
  finishCommand: (code: number) => finishCommand(code),
  finishWithError: (err: unknown) => {
    throw err;
  },
}));

// No clipboard, Docker probe, Mission Control, git-factory or browser from a test.
jest.mock('../../src/utils/clipboard', () => ({
  ...jest.requireActual('../../src/utils/clipboard'),
  copyTextToClipboard: jest.fn(() => ({ ok: false, detail: 'test' })),
}));
jest.mock('../../src/core/docker-status', () => ({
  ...jest.requireActual('../../src/core/docker-status'),
  detectDockerStatus: jest.fn(() => ({
    cliInstalled: true,
    daemonRunning: true,
    version: '27.3.1',
  })),
  warnIfDockerUnavailable: jest.fn(() => null),
}));
jest.mock('../../src/core/control-sync', () => ({
  ...jest.requireActual('../../src/core/control-sync'),
  isControlApiReachable: jest.fn(async () => false),
  ensureRepoRegisteredWithControl: jest.fn(async () => undefined),
}));
jest.mock('../../src/core/proof', () => ({
  ...jest.requireActual('../../src/core/proof'),
  ensureFactoryProof: jest.fn(() => ({ status: 'skipped', reason: 'test' })),
}));
jest.mock('../../src/core/otel-hooks', () => {
  const actual = jest.requireActual('../../src/core/otel-hooks');
  return {
    ...actual,
    ensureOtelHooks: jest.fn(() => {
      const { readAgentHookConsent } = jest.requireActual('../../src/core/agent-hook-consent');
      const consent = readAgentHookConsent();
      return {
        ok: true,
        agentsSetup: [],
        providersSetup: [],
        errors: [],
        route: { mode: 'off' },
        consent,
        settingsChanges: [],
      };
    }),
  };
});
// The browser sign-in of `har kerno connect`: stores a connection the way a completed login does.
const signIns: string[] = [];
// The org each sign-in asked the browser to preselect (`--kerno`), and the one the user picked there.
const signInOrgs: Array<string | undefined> = [];
let pickedOrg: string | undefined;
jest.mock('../../src/core/portal-connect', () => {
  const actual = jest.requireActual('../../src/core/portal-connect');
  return {
    ...actual,
    runPortalConnect: jest.fn(async (input: { portalUrl: string; org?: string }) => {
      signIns.push(input.portalUrl);
      signInOrgs.push(input.org);
      const { connectPortal, listPortalConnections } = jest.requireActual('../../src/core/portal-targets');
      const before = listPortalConnections() as Array<{ workspaceId: string; portalUrl: string }>;
      const result = connectPortal({
        portalUrl: input.portalUrl,
        workspaceId: pickedOrg ?? input.org ?? 'ws-1',
        workspaceSlug: 'acme',
        workspaceName: 'Acme',
        token: 'test-token',
        email: 'dev@example.test',
      });
      const others = before.filter(
        (record) => record.portalUrl !== result.record.portalUrl || record.workspaceId !== result.record.workspaceId,
      );
      return { ...result, others, api: { source: 'none', detail: 'HTTP 404' } };
    }),
  };
});

import { envCommand } from '../../src/cli/commands/env';
import { onboardCommand } from '../../src/cli/commands/onboard';
import { COMMIT_GATE_EXPLANATION, prompter } from '../../src/cli/feature-questions';
import { getHooksStatus } from '../../src/core/hooks';
import { copyTextToClipboard } from '../../src/utils/clipboard';
import { addTelemetryDestination, buildOtlpDestination } from '../../src/core/telemetry-destinations';

const ENV_KEYS = [
  'HOME',
  'HAR_TELEMETRY',
  'HAR_TELEMETRY_CONFIG_PATH',
  'HAR_OTEL_HOOKS_HOME',
  'HAR_AGENT_SETTINGS_HOME',
  'HAR_AGENT_HOME',
  'HAR_DESTINATIONS_DIR',
  'HAR_FACTORY_PROOF_HOME',
  'HAR_CONTROL_DISABLED',
  'HAR_CONTROL_API_URL',
  'HAR_ERROR_REPORTING',
  'HAR_ERROR_REPORTING_CONFIG_PATH',
  'HAR_SENTRY_DSN',
  'HAR_PORTAL_TARGETS_PATH',
  'HAR_CREDENTIALS_PATH',
  'HAR_PORTAL_URL',
  'HAR_PORTAL_TOKEN',
] as const;

let home: string;
const saved: Record<string, string | undefined> = {};
const read = (file: string) => fs.readFileSync(file, 'utf8');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const readJson = (file: string) => JSON.parse(read(file)) as Record<string, any>;
const harHome = () => path.join(home, '.har');
const telemetryJson = () => {
  const file = path.join(harHome(), 'telemetry.json');
  return fs.existsSync(file) ? readJson(file) : {};
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitRepo(): string {
  const repo = fs.mkdtempSync(path.join(home, 'repo-'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'har@test.local');
  git(repo, 'config', 'user.name', 'har');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'remote', 'add', 'origin', 'https://example.test/acme/widget.git');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'true' } }));
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

/** Every file under `dir` (skipping .git objects), with its bytes: a write anywhere changes it. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'objects' || entry.name === 'logs') continue;
        walk(full);
      } else if (entry.isFile()) {
        files[path.relative(dir, full)] = read(full);
      }
    }
  };
  walk(dir);
  return files;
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
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(strip(String(chunk)));
      return true;
    }),
  ];
  try {
    await yargs(args)
      .command(command as never)
      .strict()
      .fail((message, err) => {
        throw err ?? new Error(message);
      })
      .parseAsync();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines.join('\n');
}

const onboard = (repo: string, ...flags: string[]) => run(onboardCommand, ['onboard', '--repo', repo, ...flags]);
const maintain = (repo: string, ...flags: string[]) => run(envCommand, ['env', 'maintain', '--repo', repo, ...flags]);

type Choices = ReadonlyArray<{
  name: string;
  value: string;
  checked?: boolean;
  disabled?: string;
}>;

/** The terminal: answers keyed by question name; an unexpected question fails the test. */
function answer(answers: Record<string, unknown>): {
  asked: string[];
  choices: Record<string, Choices>;
  defaults: Record<string, unknown>;
} {
  const asked: string[] = [];
  const choices: Record<string, Choices> = {};
  const defaults: Record<string, unknown> = {};
  const reply = (name: string) => {
    asked.push(name);
    if (!(name in answers)) throw new Error(`unexpected question: ${name}`);
    const value = answers[name];
    return typeof value === 'function' ? (value as () => unknown)() : value;
  };
  jest.spyOn(prompter, 'interactive').mockReturnValue(true);
  jest.spyOn(prompter, 'select').mockImplementation(async (name, _message, offered, preselected) => {
    choices[name] = offered;
    defaults[name] = preselected;
    return reply(name) as never;
  });
  jest.spyOn(prompter, 'confirm').mockImplementation(async (name) => reply(name) as boolean);
  jest.spyOn(prompter, 'checkbox').mockImplementation(async (name, _message, offered) => {
    choices[name] = offered;
    return reply(name) as never;
  });
  jest.spyOn(prompter, 'number').mockImplementation(async (name) => reply(name) as number);
  jest.spyOn(prompter, 'pause').mockImplementation(async (name) => {
    reply(name);
  });
  return { asked, choices, defaults };
}

// The real HOME must come out untouched.
const REAL_HOME = jest.requireActual<typeof os>('os').userInfo().homedir;
const REAL_FILES = [
  '.claude/settings.json',
  '.codex/hooks.json',
  '.cursor/hooks.json',
  '.har/telemetry.json',
  '.har/error-reporting.json',
  '.har/destinations/destinations.json',
  '.har/portal-targets.json',
  '.har/kerno-orgs.json',
  '.gitconfig',
].map((relative) => path.join(REAL_HOME, relative));
const fingerprint = () => REAL_FILES.map((file) => (fs.existsSync(file) ? read(file) : null));
const realBefore = fingerprint();

afterAll(() => {
  expect(fingerprint()).toEqual(realBefore);
});

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'har-onboard-flow-'));
  mockHome = home;
  expect(os.homedir()).toBe(home);
  process.env.HOME = home;
  delete process.env.HAR_TELEMETRY;
  delete process.env.HAR_PORTAL_TOKEN;
  process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(home, '.har', 'telemetry.json');
  process.env.HAR_AGENT_SETTINGS_HOME = path.join(home, '.har', 'agent-settings');
  process.env.HAR_AGENT_HOME = home;
  process.env.HAR_OTEL_HOOKS_HOME = path.join(home, '.har', 'otel-hooks');
  process.env.HAR_DESTINATIONS_DIR = path.join(home, '.har', 'destinations');
  process.env.HAR_FACTORY_PROOF_HOME = path.join(home, '.har', 'factory-proof');
  process.env.HAR_PORTAL_TARGETS_PATH = path.join(home, '.har', 'portal-targets.json');
  process.env.HAR_CREDENTIALS_PATH = path.join(home, '.har', 'credentials.json');
  process.env.HAR_PORTAL_URL = 'https://hq.example.test';
  process.env.HAR_CONTROL_DISABLED = 'true';
  process.env.HAR_CONTROL_API_URL = 'http://127.0.0.1:9';
  process.env.HAR_ERROR_REPORTING_CONFIG_PATH = path.join(home, '.har', 'error-reporting.json');
  // Crash reports are asked only by builds with a DSN: stand one in, never sent.
  process.env.HAR_SENTRY_DSN = 'https://public@o1.ingest.sentry.io/1';
  delete process.env.HAR_ERROR_REPORTING;
  // Claude Code and Codex are installed on this machine; Cursor is not.
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  signIns.length = 0;
  signInOrgs.length = 0;
  pickedOrg = undefined;
  finishCommand.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  mockHome = '';
  fs.rmSync(home, { recursive: true, force: true });
});

const STEP_HEADERS = [
  'Step 1 of 7 — Welcome to HAR',
  'Step 2 of 7 — This repository',
  'Step 3 of 7 — Your agents',
  'Step 4 of 7 — Telemetry, a feature for you',
  'Step 5 of 7 — Commit gate and proofs',
  'Step 6 of 7 — Apply',
  'Step 7 of 7 — Help us improve HAR',
];

describe('har onboard: seven steps', () => {
  it('asks in step order, one screen each, and writes nothing before step 6', async () => {
    const repo = gitRepo();
    const repoBefore = snapshot(repo);
    const homeBefore = snapshot(home);
    // Every question before the Apply step checks that nothing was written yet.
    const untouched =
      <T>(value: T) =>
      () => {
        expect(snapshot(repo)).toEqual(repoBefore);
        expect(snapshot(home)).toEqual(homeBefore);
        return value;
      };
    const { asked } = answer({
      continue: untouched(''),
      profile: untouched('cli'),
      agentSlotsMax: untouched(2),
      agentTargets: untouched(['claude', 'codex']),
      telemetry: untouched(true),
      telemetryLevel: untouched('outline'),
      missionControl: untouched(true),
      commitGate: untouched('warn'),
      proofs: untouched('notes'),
      proofStorage: untouched(['push']),
      errorReporting: () => {
        // Asked last: everything else is already written.
        expect(fs.existsSync(path.join(repo, '.har', 'stages.json'))).toBe(true);
        expect(telemetryJson().agentHooks).toMatchObject({
          consent: 'granted',
          origin: 'onboard',
        });
        return true;
      },
    });

    const output = await onboard(repo);

    expect(asked).toEqual([
      'continue',
      'profile',
      'agentSlotsMax',
      'agentTargets',
      'telemetry',
      'telemetryLevel',
      'missionControl',
      'commitGate',
      'proofs',
      'proofStorage',
      'errorReporting',
    ]);
    const positions = STEP_HEADERS.map((title) => output.indexOf(title));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // Crash reports come after every write of the Apply step.
    expect(output.indexOf('Step 7 of 7')).toBeGreaterThan(
      output.indexOf('Commit gate: warn (commitGate in .har/stages.json)'),
    );
    expect(output.indexOf('Step 7 of 7')).toBeGreaterThan(output.indexOf('AGENTS.md: created'));
    // Plugins are detected, never asked (#661): an empty repo has no tool to wire.
    expect(output).toContain('Verify plugins: no supported verification tool found in this repository.');
    // The slot explanation sits with the slot question, after the profile.
    expect(output.indexOf('Each slot runs its own copy of your stack')).toBeGreaterThan(output.indexOf('Step 2 of 7'));
    // No registration attempt before the scaffold existed.
    expect(output).not.toContain('repo registration skipped');
    // The welcome covers proofs, the gate and Kerno.
    expect(output).toContain('Proofs      a git note on each verified commit, bound to its work unit');
  });

  it('adds the plugins for the tools the repository already uses, without asking or touching its setup (#661)', async () => {
    const repo = gitRepo();
    const config = "export default { testDir: './e2e' };\n";
    fs.writeFileSync(path.join(repo, 'playwright.config.ts'), config);
    fs.writeFileSync(path.join(repo, '.gitleaks.toml'), 'title = "acme"\n');
    const pkg = JSON.stringify({ name: 'fixture', devDependencies: { '@playwright/test': '^1.50.0' } });
    fs.writeFileSync(path.join(repo, 'package.json'), pkg);
    const { asked } = answer({
      agentTargets: ['claude'],
      telemetry: false,
      commitGate: 'warn',
      proofs: 'off',
      errorReporting: false,
    });

    const output = await onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2');

    expect(asked).not.toContain('plugins');
    expect(output).toContain('Verification tools found in this repository; their stages join the verify pipeline:');
    expect(output).toMatch(/gitleaks\s+→ secrets-scan\s+\(found: \.gitleaks\.toml\)/);
    expect(output).toMatch(/playwright\s+→ browser-e2e\s+\(found: playwright\.config\.ts, @playwright\/test in package\.json\)/);
    // BE-3857: no verificationStages list — the plugins' stages join the required `verify` line.
    const registry = JSON.parse(fs.readFileSync(path.join(repo, '.har', 'stages.json'), 'utf8')) as {
      verificationStages?: string[];
    };
    expect(registry.verificationStages).toBeUndefined();
    const verifyLine = JSON.parse(fs.readFileSync(path.join(repo, '.har', 'lines', 'verify', 'line.json'), 'utf8')) as {
      gate: { stages: Array<{ id: string; fromStation: string }> };
    };
    expect(verifyLine.gate.stages.map((stage) => `${stage.id}@${stage.fromStation}`)).toEqual(
      expect.arrayContaining(['typecheck@quick', 'unit-tests@full', 'browser-e2e@full', 'secrets-scan@full']),
    );
    const ledger = JSON.parse(fs.readFileSync(path.join(repo, '.har', 'lines.json'), 'utf8')) as {
      lines: Array<{ id: string; required?: { station: string } }>;
    };
    expect(ledger.lines.find((line) => line.id === 'verify')?.required).toEqual({ station: 'full' });
    expect(fs.existsSync(path.join(repo, '.har', 'stages', 'browser-e2e.sh'))).toBe(true);
    // The repository's own setup is kept: no sample tests, config or package.json edits.
    expect(fs.readFileSync(path.join(repo, 'playwright.config.ts'), 'utf8')).toBe(config);
    expect(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).toBe(pkg);
    expect(fs.existsSync(path.join(repo, 'playwright.config.js'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'tests', 'frontend'))).toBe(false);
  });

  it('hands off with each choice and the command that owns it, and never prints the adaptation prompt', async () => {
    const repo = gitRepo();
    answer({
      agentTargets: ['claude'],
      telemetry: true,
      telemetryLevel: 'usage',
      missionControl: true,
      commitGate: 'block',
      proofs: 'notes+trailers',
      proofStorage: ['push'],
      errorReporting: false,
    });

    const output = await onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins');

    expect(output).toContain('Step 1 of 6 — This repository');
    expect(output).not.toContain('Welcome to HAR');
    expect(output).toContain('Adaptation prompt for your coding agent: .har/ADAPT-PROMPT.md');
    expect(output).not.toContain('## Your mission');
    expect(fs.readFileSync(path.join(repo, '.har', 'ADAPT-PROMPT.md'), 'utf8')).toContain('## Your mission');
    expect(output).toContain('(change: har telemetry enable --level full|outline|usage)');
    expect(output).toContain('(change: har env maintain --commit-gate off|warn|block)');
    expect(output).toContain('(change: har env maintain --proofs off|notes|notes+trailers; off: har proof disable)');
    expect(output).toContain('publish now: har proof publish');
    expect(output).toContain('Crash reports: off (change: har error-reporting on)');
    expect(output).not.toContain('har onboard --commit-gate');
    // The rail ends in an arrow pointing at the next steps.
    expect(output).toMatch(/╰──▶ Next:\n {7}1\. Commit the harness: git add \.har AGENTS\.md/);
    // Each step closes into a commit summarizing its answers.
    expect(output).toContain('●  profile cli · 2 slots · plugins: none');
    expect(output).toContain('●  Usage only → Mission Control');
    expect(output).toContain('●  gate block · proofs notes+trailers → notes, origin');
    // The previews: what Usage records, where it goes, and a proof on this repository's own last commit.
    expect(output).toContain('What one agent turn records at Usage only:');
    expect(output).toMatch(/Claude Code\n.*╰─────▶ Mission Control/);
    expect(output).toMatch(/Preview — your last commit once it passes a full verify, with a proof:\n.*● {2}[0-9a-f]{7} {2}init {3}✓ verified/);
    expect(output).toContain('Factory-Attestation: sha256:<digest>');
    // Why proofs matter: CI can check them instead of running the same stages again.
    expect(output).toContain('instead of running the same stages again');
    // Where each proof goes, once storage is chosen; HQ is offered with what it also receives.
    expect(output).toMatch(/each proof\n.*╰──┬──▶ refs\/notes\/factory {2}this machine, always\n.*╰──▶ origin/);
    expect(output).toContain('Kerno gets this repository’s proofs, verify runs, and agent telemetry');
    expect(output).toContain('Launch a slot: har env launch 1');
    expect(output).toContain('Verify it: har env verify 1 --full');
    // Hooks only for the chosen agents: Codex is installed but was left out.
    expect(telemetryJson().agentHooks).toMatchObject({
      consent: 'granted',
      origin: 'onboard',
      skipAgents: ['codex'],
    });
    expect(telemetryJson().level).toBe('usage');
    expect(output).toContain('Agent hooks:   not in codex (not chosen; hook: har telemetry enable --agents codex)');
    // No skills: the workflow is in AGENTS.md, and skills stay an explicit `har agents install`.
    expect(output).toContain('Skills:        none (change: har agents install|remove');
    expect(fs.existsSync(path.join(repo, '.claude', 'skills', 'har-wt', 'SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.codex', 'prompts', 'har-wt.md'))).toBe(false);
    expect(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8')).toContain('har:agent-environment:start');
  });

  it('offers Kerno when Mission Control is declined, and says "recorded nowhere yet" when that is declined too', async () => {
    const repo = gitRepo();
    const { asked } = answer({
      agentTargets: ['claude', 'codex'],
      telemetry: true,
      telemetryLevel: 'outline',
      missionControl: false,
      hq: false,
      commitGate: 'warn',
      proofs: 'notes',
      proofStorage: ['push'],
      errorReporting: true,
    });

    const output = await onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins');

    expect(asked.slice(asked.indexOf('missionControl'), asked.indexOf('missionControl') + 2)).toEqual([
      'missionControl',
      'hq',
    ]);
    expect(signIns).toEqual([]);
    expect(output).toContain('Recorded nowhere yet — Mission Control is not running and no other destination is set.');
    expect(output).toContain('Fix: har control up');
    expect(output).toContain('har kerno connect');
    expect(output).toContain('har telemetry destination add');
    // And the Next list says what to do about it.
    expect(output).toMatch(/\d\. Send the agent sessions somewhere: har control up, or har kerno connect/);
  });

  it('signs in to Kerno when chosen, preselects HQ for proofs, and sends this repository at the chosen level', async () => {
    const repo = gitRepo();
    const homeBefore = snapshot(home);
    const { asked, choices } = answer({
      agentTargets: ['claude', 'codex'],
      telemetry: true,
      telemetryLevel: 'outline',
      missionControl: false,
      hq: true,
      commitGate: 'warn',
      proofs: () => {
        // The sign-in is the only write before the Apply step.
        const written = Object.keys(snapshot(home)).filter((file) => !(file in homeBefore));
        // The login Kerno keeps (and the HQ destination it aligns): nothing else.
        expect(written).toContain('.har/kerno-orgs.json');
        for (const file of written) {
          expect(['.har/kerno-orgs.json', '.har/portal-targets.json', '.har/destinations/destinations.json']).toContain(
            file,
          );
        }
        expect(telemetryJson().agentHooks).toBeUndefined();
        expect(fs.existsSync(path.join(repo, '.har'))).toBe(false);
        return 'notes';
      },
      proofStorage: ['push'],
      errorReporting: true,
    });

    const output = await onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins');

    expect(asked).toContain('hq');
    expect(signIns).toEqual(['https://hq.example.test']);
    expect(output).toContain('Logged in to');
    // Step 5: Kerno already on, from step 4.
    const hqChoice = choices.proofStorage.find((choice) => choice.value === 'hq');
    expect(hqChoice).toMatchObject({
      checked: true,
      disabled: expect.stringContaining('already on'),
    });
    // Apply: this repository goes to HQ at the telemetry level — agent telemetry, runs and proofs.
    const destinations = readJson(path.join(home, '.har', 'destinations', 'destinations.json'));
    const hq = destinations.destinations.find((destination: { preset: string }) => destination.preset === 'hq');
    expect(hq.repositories).toEqual([expect.objectContaining({ scope: 'outline' })]);
    expect(output).toContain('this repository at scope outline');
    expect(output).not.toContain('Recorded nowhere yet');
  });

  it('Kerno chosen for a repository with no URL remote: says at once that agent sessions cannot reach it, and how to fix it', async () => {
    const repo = gitRepo();
    git(repo, 'remote', 'remove', 'origin');
    answer({
      agentTargets: ['claude'],
      telemetry: true,
      telemetryLevel: 'outline',
      missionControl: false,
      hq: true,
      commitGate: 'warn',
      proofs: 'off',
      errorReporting: true,
    });

    const output = await onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins');

    const explanation =
      'Kerno gets this repository’s runs and proofs, but not its agent sessions: sessions are matched to a repository by its remote URL, and this repository has no origin remote. Fix: git remote add origin <url>, then har kerno repos add . --scope outline';
    // At the question, before Apply, and again in the hand-off instead of "nowhere yet".
    expect(output.indexOf(explanation)).toBeGreaterThan(-1);
    expect(output.indexOf(explanation)).toBeLessThan(output.indexOf('— Commit gate and proofs'));
    expect(output).toContain(`Traces go:     ${explanation}`);
    expect(output).not.toContain('Traces go:     nowhere yet');
    expect(output).toContain('will receive this repository at scope outline: its runs and proofs (har kerno repos add');
    expect(output).not.toContain('its agent telemetry, runs and proofs');
    expect(output).toContain('receives this repository at scope outline: runs and proofs (agent sessions need a URL origin)');
    expect(output).toContain('this repository at scope outline — runs and proofs (change:');
    expect(output).toMatch(/\d\. Give this repository a URL origin so Kerno gets its agent sessions: git remote add origin <url>/);
  });

  it('--yes never copies the adaptation prompt to the clipboard and prints its path', async () => {
    const repo = gitRepo();
    answer({});

    const output = await onboard(repo, '--yes', '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins');

    expect(copyTextToClipboard).not.toHaveBeenCalled();
    expect(output).toContain('--yes does not copy to the clipboard: the prompt is in .har/ADAPT-PROMPT.md');
    // Nobody is at a terminal: plain lines, no banner, rail or animation.
    expect(output).not.toContain('│');
    expect(output).not.toContain('╰──▶');
    expect(output).not.toContain('a reproducible place for your agents to work');
    expect(output).toMatch(/Next:\n {2}1\. /);
  });

  it('skips "how much" and "where" when recording is declined', async () => {
    const repo = gitRepo();
    const { asked } = answer({
      agentTargets: ['claude'],
      telemetry: false,
      commitGate: 'off',
      proofs: 'off',
      errorReporting: true,
    });

    await onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins');

    expect(asked).not.toContain('telemetryLevel');
    expect(asked).not.toContain('missionControl');
    expect(asked).not.toContain('hq');
    expect(telemetryJson().agentHooks).toMatchObject({
      consent: 'declined',
      origin: 'onboard',
    });
  });

  it('asks no crash-report question in a build without crash reporting, and numbers six steps', async () => {
    delete process.env.HAR_SENTRY_DSN;
    const repo = gitRepo();
    const { asked } = answer({
      continue: '',
      agentTargets: [],
      telemetry: false,
      commitGate: 'off',
      proofs: 'off',
    });

    const output = await onboard(repo, '--profile', 'cli', '--agent-slots', '2', '--no-plugins');

    expect(asked).not.toContain('errorReporting');
    expect(output).toContain('Step 6 of 6 — Apply');
    expect(output).not.toContain('Help us improve HAR');
  });
});

describe('har onboard --kerno <portal>/<orgId>: onboarding started from the Kerno portal', () => {
  const KERNO = 'https://portal.kerno.test/org-7';
  const hqRepositories = () =>
    readJson(path.join(home, '.har', 'destinations', 'destinations.json')).destinations.find(
      (destination: { preset: string }) => destination.preset === 'hq',
    ).repositories;
  const connectTo = (portalUrl: string, workspaceId: string, workspaceName: string) => {
    const { connectPortal } = jest.requireActual('../../src/core/portal-targets');
    connectPortal({ portalUrl, workspaceId, workspaceName, token: 't' });
  };

  it('asks the level but not "Kerno?", signs in to that portal and org, and sends this repository at that level', async () => {
    const repo = gitRepo();
    const { asked } = answer({
      agentTargets: ['claude'],
      telemetry: true,
      telemetryLevel: 'usage',
      commitGate: 'warn',
      proofs: 'off',
      errorReporting: true,
    });

    const output = await onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins', '--no-control', '--kerno', KERNO);

    expect(asked).toContain('telemetryLevel');
    expect(asked).not.toContain('hq');
    expect(asked).not.toContain('missionControl');
    expect(signIns).toEqual(['https://portal.kerno.test']);
    expect(signInOrgs).toEqual(['org-7']);
    expect(output).toContain('Kerno: signing in to org org-7 @ portal.kerno.test, from --kerno, in the browser.');
    expect(output).toContain('Signing in to Kerno: https://portal.kerno.test (--kerno)');
    expect(output).not.toContain('Another org was chosen');
    expect(hqRepositories()).toEqual([expect.objectContaining({ scope: 'usage' })]);
    expect(output).toContain('this repository at scope usage');
    expect(output).not.toContain('Recorded nowhere yet');
  });

  it('still asks about Mission Control without --control/--no-control', async () => {
    const repo = gitRepo();
    const { asked } = answer({
      agentTargets: ['claude'],
      telemetry: true,
      telemetryLevel: 'outline',
      missionControl: true,
      commitGate: 'warn',
      proofs: 'off',
      errorReporting: true,
    });

    await onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins', '--kerno', KERNO);

    expect(asked).toContain('missionControl');
    expect(asked).not.toContain('hq');
    expect(signInOrgs).toEqual(['org-7']);
    expect(hqRepositories()).toEqual([expect.objectContaining({ scope: 'outline' })]);
  });

  it('reuses the current connection when it is that portal and org, without a sign-in', async () => {
    const repo = gitRepo();
    connectTo('https://portal.kerno.test/har', 'org-7', 'Seven');
    answer({ agentTargets: ['claude'], telemetry: true, telemetryLevel: 'outline', commitGate: 'warn', proofs: 'off', errorReporting: true });

    const output = await onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins', '--no-control', '--kerno', KERNO);

    expect(signIns).toEqual([]);
    expect(output).toContain('Kerno: already signed in to Seven @ portal.kerno.test, from --kerno: using it.');
    expect(hqRepositories()).toEqual([expect.objectContaining({ scope: 'outline' })]);
  });

  it('a bare portal URL reuses a connection to any org of that portal', async () => {
    const repo = gitRepo();
    connectTo('https://portal.kerno.test', 'org-1', 'One');
    answer({});

    await onboard(repo, '--yes', '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins', '--no-control', '--kerno', 'https://portal.kerno.test');

    expect(signIns).toEqual([]);
    expect(hqRepositories()).toEqual([expect.objectContaining({ scope: 'outline' })]);
  });

  it('another org: signs in to it and keeps the org already logged in', async () => {
    const repo = gitRepo();
    connectTo('https://portal.kerno.test', 'org-1', 'One');
    answer({});

    const output = await onboard(repo, '--yes', '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins', '--no-control', '--kerno', KERNO);

    expect(output).toContain('Kerno: signing in to org org-7 @ portal.kerno.test, from --kerno, in the browser.');
    expect(output).toContain('Also logged in to One @ portal.kerno.test: each org keeps its own repositories (har kerno status).');
    expect(output).not.toContain('switching from');
    expect(signInOrgs).toEqual(['org-7']);
    const { listPortalConnections } = jest.requireActual('../../src/core/portal-targets');
    expect((listPortalConnections() as Array<{ workspaceId: string }>).map((record) => record.workspaceId)).toEqual(['org-1', 'org-7']);
  });

  it('--yes (the coding-agent path) signs in and sends this repository at the --telemetry level', async () => {
    const repo = gitRepo();
    answer({});

    const output = await onboard(
      repo,
      '--yes',
      '--skip-guide',
      '--profile',
      'cli',
      '--agent-slots',
      '2',
      '--no-plugins',
      '--no-control',
      '--telemetry',
      'full',
      '--commit-gate',
      'warn',
      '--kerno',
      KERNO,
    );

    expect(signIns).toEqual(['https://portal.kerno.test']);
    expect(signInOrgs).toEqual(['org-7']);
    expect(hqRepositories()).toEqual([expect.objectContaining({ scope: 'full' })]);
    expect(output).toContain('this repository at scope full');
  });

  it('warns, and keeps the result, when another org is picked in the browser', async () => {
    const repo = gitRepo();
    pickedOrg = 'org-9';
    answer({});

    const output = await onboard(repo, '--yes', '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins', '--no-control', '--kerno', KERNO);

    expect(signInOrgs).toEqual(['org-7']);
    expect(output).toContain('Another org was chosen in the browser: signed in to Acme @ portal.kerno.test, not org org-7 from --kerno.');
    expect(hqRepositories()).toEqual([expect.objectContaining({ scope: 'outline' })]);
  });

  it('fails when the sign-in does not complete, before anything is written', async () => {
    const repo = gitRepo();
    const { runPortalConnect } = jest.requireMock('../../src/core/portal-connect');
    (runPortalConnect as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('timed out');
    });
    answer({});

    await expect(
      onboard(repo, '--yes', '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins', '--no-control', '--kerno', KERNO),
    ).rejects.toThrow('Kerno sign-in did not complete: timed out. Nothing was written: run the same command again.');
    expect(fs.existsSync(path.join(repo, '.har'))).toBe(false);
  });

  it('rejects telemetry off before step 1: --telemetry off, or a machine that declined with --yes', async () => {
    const repo = gitRepo();
    answer({});
    const args = ['--skip-guide', '--profile', 'cli', '--no-plugins', '--no-control', '--kerno', KERNO];

    await expect(onboard(repo, '--yes', '--telemetry', 'off', ...args)).rejects.toThrow(
      'Kerno, which needs agent telemetry at level usage or above',
    );
    const { recordAgentHookConsent } = jest.requireActual('../../src/core/agent-hook-consent');
    recordAgentHookConsent('declined', 'command');
    await expect(onboard(repo, '--yes', ...args)).rejects.toThrow('needs agent telemetry at level usage or above');
    expect(signIns).toEqual([]);
    expect(fs.existsSync(path.join(repo, '.har'))).toBe(false);
  });

  it('interactively, a machine that declined is asked again, and declining fails', async () => {
    const repo = gitRepo();
    const { recordAgentHookConsent } = jest.requireActual('../../src/core/agent-hook-consent');
    recordAgentHookConsent('declined', 'command');
    const { asked } = answer({ agentTargets: ['claude'], telemetry: false });

    await expect(
      onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins', '--no-control', '--kerno', KERNO),
    ).rejects.toThrow('needs agent telemetry at level usage or above');
    expect(asked).toContain('telemetry');
    expect(signIns).toEqual([]);
  });

  it('rejects a repository path outside git before step 1', async () => {
    const dir = fs.mkdtempSync(path.join(home, 'not-git-'));
    answer({});

    await expect(onboard(dir, '--yes', '--skip-guide', '--no-control', '--kerno', KERNO)).rejects.toThrow(
      'is not inside a git repository',
    );
    expect(signIns).toEqual([]);
    expect(fs.existsSync(path.join(dir, '.har'))).toBe(false);
  });

  it('rejects a bad URL before step 1', async () => {
    const repo = gitRepo();
    answer({});

    await expect(onboard(repo, '--yes', '--no-control', '--kerno', 'http://portal.kerno.test/org-7')).rejects.toThrow(
      'only a local portal',
    );
    await expect(onboard(repo, '--yes', '--no-control', '--kerno', 'ftp://portal.kerno.test/org-7')).rejects.toThrow(
      'not an http(s) URL',
    );
  });

  it('no URL remote: goes on, and says why agent sessions cannot reach Kerno before step 1', async () => {
    const repo = gitRepo();
    git(repo, 'remote', 'remove', 'origin');
    answer({});

    const output = await onboard(repo, '--yes', '--profile', 'cli', '--agent-slots', '2', '--no-plugins', '--no-control', '--telemetry', 'usage', '--kerno', KERNO);

    const explanation = 'and this repository has no origin remote. Fix: git remote add origin <url>, then har kerno repos add . --scope usage';
    expect(output.indexOf(explanation)).toBeGreaterThan(-1);
    expect(output.indexOf(explanation)).toBeLessThan(output.indexOf('Welcome to HAR'));
    expect(hqRepositories()).toEqual([expect.objectContaining({ scope: 'usage' })]);
  });
});

describe('har env maintain reuses the steps and skips the answered ones', () => {
  /**
   * A repository onboarded with every step answered. Mission Control cannot
   * run in a test (HAR_CONTROL_DISABLED), so unless `destination` is false an
   * OTLP collector receives the traces: telemetry then goes somewhere.
   */
  async function onboarded(options: { destination?: boolean } = {}): Promise<string> {
    const repo = gitRepo();
    answer({
      agentTargets: ['claude'],
      telemetry: true,
      telemetryLevel: 'outline',
      missionControl: true,
      commitGate: 'warn',
      proofs: 'notes',
      proofStorage: [],
      errorReporting: true,
    });
    await onboard(repo, '--skip-guide', '--profile', 'cli', '--agent-slots', '2', '--no-plugins');
    jest.restoreAllMocks();
    if (options.destination !== false) {
      addTelemetryDestination(buildOtlpDestination({ name: 'collector', endpoint: 'http://127.0.0.1:9/otlp' }));
    }
    git(repo, 'add', '-A');
    git(repo, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'har');
    return repo;
  }

  it('asks nothing and numbers no step once onboarding answered everything', async () => {
    const repo = await onboarded();
    const { asked } = answer({});

    const output = await maintain(repo);

    expect(asked).toEqual([]);
    expect(output).not.toMatch(/Step \d of \d/);
  });

  it('asks only the open steps, in onboarding order, before the maintenance prompt', async () => {
    const repo = await onboarded();
    // Forget the crash-report answer and the telemetry consent: those two steps are open again.
    fs.rmSync(path.join(home, '.har', 'error-reporting.json'), { force: true });
    const telemetry = telemetryJson();
    delete telemetry.agentHooks;
    fs.writeFileSync(path.join(home, '.har', 'telemetry.json'), JSON.stringify(telemetry));
    const { asked } = answer({ telemetry: true, missionControl: true, errorReporting: true });

    const output = await maintain(repo);

    // The level was chosen already, so it is not asked again; the gate and proofs neither.
    // "Where" follows "record", as in onboarding.
    expect(asked).toEqual(['telemetry', 'missionControl', 'errorReporting']);
    expect(output).toContain('Step 1 of 3 — Telemetry, a feature for you');
    expect(output).toContain('Step 2 of 3 — Apply');
    expect(output).toContain('Step 3 of 3 — Help us improve HAR');
    expect(output).not.toContain('Commit gate and proofs');
    expect(output.indexOf('Step 3 of 3')).toBeLessThan(output.indexOf('Maintenance prompt for your coding agent'));
    expect(telemetryJson().agentHooks).toMatchObject({
      consent: 'granted',
      origin: 'maintain',
    });
  });

  it('--yes asks nothing and turns nothing new on, even with telemetry recorded nowhere', async () => {
    const repo = await onboarded({ destination: false });
    fs.rmSync(path.join(home, '.har', 'error-reporting.json'), { force: true });
    const { asked } = answer({});

    const output = await maintain(repo, '--yes');

    expect(asked).toEqual([]);
    // Crash reports stay at their default; only "the notice was shown" is recorded, by the summary line.
    expect(readJson(path.join(home, '.har', 'error-reporting.json')).enabled).toBeUndefined();
    expect(output).toContain('Crash reports: on (default, not asked) — sent: the error, its stack trace');
    // --yes never copies to the clipboard: the path is printed instead.
    expect(output).toContain('--yes does not copy to the clipboard: the prompt is in .har/ADAPT-PROMPT.md');
    expect(copyTextToClipboard).not.toHaveBeenCalled();
  });

  it('saves the maintenance prompt to a file and prints its path, length and purpose, not the prompt', async () => {
    const repo = await onboarded();
    answer({ adaptationPromptClipboard: false });

    const output = await maintain(repo);

    const prompt = fs.readFileSync(path.join(repo, '.har', 'ADAPT-PROMPT.md'), 'utf8');
    expect(output).toMatch(
      new RegExp(`Maintenance prompt for your coding agent: \\.har/ADAPT-PROMPT\\.md \\(${prompt.split('\n').length} lines\\) — it reviews`),
    );
    const body = prompt.split('\n').filter((line) => line.trim().length > 40);
    expect(body.length).toBeGreaterThan(0);
    for (const line of body) expect(output).not.toContain(line);
  });

  it('asks "Your agents" only about an agent installed since onboarding, then never again', async () => {
    const repo = await onboarded();
    // Cursor arrives after onboarding (Claude Code chosen, Codex left out then).
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    const { asked, choices } = answer({ agentTargets: ['cursor'] });

    const output = await maintain(repo);

    // No skills question: the workflow is in AGENTS.md.
    expect(asked).toEqual(['agentTargets']);
    expect(choices.agentTargets).toEqual([{ name: 'Cursor', value: 'cursor', checked: true }]);
    expect(output).toContain('Step 1 of 2 — Your agents');
    expect(output).toContain('Already answered: Claude Code (set up), Codex (left out).');
    expect(output).toContain('Agents:        set up cursor (workflow in AGENTS.md)');
    expect(fs.existsSync(path.join(repo, '.cursor', 'commands', 'har-wt.md'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.claude', 'skills', 'har-wt', 'SKILL.md'))).toBe(false);
    expect(readJson(path.join(repo, '.har', 'manifest.json')).agentsAnswered).toEqual(
      expect.arrayContaining(['claude', 'codex', 'cursor']),
    );
    expect(telemetryJson().agentHooks.skipAgents).toEqual(['codex']);

    jest.restoreAllMocks();
    const again = answer({});
    await maintain(repo);
    expect(again.asked).toEqual([]);
  });

  it('asks "Your agents" on a repository that never answered it, and leaves out the agent not chosen', async () => {
    const repo = await onboarded();
    // As HAR 1.x left it: no agent answer recorded.
    const manifestPath = path.join(repo, '.har', 'manifest.json');
    const manifest = readJson(manifestPath);
    delete manifest.agentsAnswered;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const telemetry = telemetryJson();
    delete telemetry.agentHooks.skipAgents;
    fs.writeFileSync(path.join(home, '.har', 'telemetry.json'), JSON.stringify(telemetry));
    const { asked, choices } = answer({ agentTargets: ['claude'] });

    const output = await maintain(repo);

    expect(asked).toEqual(['agentTargets']);
    expect(choices.agentTargets.map((choice: { value: string }) => choice.value)).toEqual(['claude', 'codex']);
    expect(output).toContain('Left out: Codex — no telemetry hooks in its settings');
    expect(fs.existsSync(path.join(home, '.codex', 'prompts', 'har-wt.md'))).toBe(false);
    expect(telemetryJson().agentHooks).toMatchObject({ consent: 'granted', origin: 'onboard', skipAgents: ['codex'] });

    jest.restoreAllMocks();
    const yes = answer({});
    await maintain(repo, '--yes');
    expect(yes.asked).toEqual([]);
  });

  it('--yes does not ask "Your agents" and keeps the skills that exist', async () => {
    const repo = await onboarded();
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    const { asked } = answer({});

    const output = await maintain(repo, '--yes');

    expect(asked).toEqual([]);
    expect(fs.existsSync(path.join(repo, '.cursor', 'commands', 'har-wt.md'))).toBe(false);
    expect(output).toContain('--yes kept every feature as it was');
  });

  it('Kerno chosen for a repository without a URL remote: says sessions cannot reach it, and does not ask again', async () => {
    const repo = await onboarded({ destination: false });
    git(repo, 'remote', 'set-url', 'origin', path.join(home, 'elsewhere.git'));
    const { asked } = answer({ missionControl: false, hq: true });

    const output = await maintain(repo);

    expect(asked).toEqual(['missionControl', 'hq']);
    const explanation =
      'Kerno gets this repository’s runs and proofs, but not its agent sessions: sessions are matched to a repository by its remote URL, and this repository’s origin is a local path, not a URL. Fix: git remote set-url origin <url>, then har kerno repos add . --scope outline';
    expect(output).toContain(explanation);
    expect(output).toContain(`Traces go:     ${explanation}`);
    expect(output).not.toContain('Traces go:     nowhere yet');

    jest.restoreAllMocks();
    const again = answer({});
    const second = await maintain(repo);
    expect(again.asked).toEqual([]);
    expect(second).toContain(`Traces go:     ${explanation}`);
    expect(output).toContain('will receive this repository at scope outline: its runs and proofs (har kerno repos add');
    expect(output).not.toContain('its agent telemetry, runs and proofs');
    expect(second).toContain(
      '[ ] Give this repository a URL origin so Kerno gets its agent sessions: git remote add origin <url> (or git remote set-url origin <url>), then har kerno repos add . --scope outline',
    );
  });

  it('telemetry on but recorded nowhere: asks only "where", offers Kerno, and sends this repository there', async () => {
    const repo = await onboarded({ destination: false });
    const consentBefore = telemetryJson().agentHooks;
    const { asked } = answer({ missionControl: false, hq: true });

    const output = await maintain(repo);

    // Consent and level stand: only the where-questions are asked.
    expect(asked).toEqual(['missionControl', 'hq']);
    expect(output).toContain('Step 1 of 2 — Telemetry, a feature for you');
    expect(output).toContain('Step 2 of 2 — Apply');
    expect(output).toContain('Where: nowhere yet');
    expect(output.indexOf('Step 2 of 2')).toBeLessThan(output.indexOf('Maintenance prompt for your coding agent'));
    expect(signIns).toEqual(['https://hq.example.test']);
    const destinations = readJson(path.join(home, '.har', 'destinations', 'destinations.json'));
    const hq = destinations.destinations.find((destination: { preset: string }) => destination.preset === 'hq');
    expect(hq.repositories).toEqual([expect.objectContaining({ scope: 'outline' })]);
    expect(output).toContain('receives this repository at scope outline');
    expect(output).not.toContain('Recorded nowhere yet');
    expect(telemetryJson().agentHooks).toEqual(consentBefore);
  });

  it('telemetry on but recorded nowhere: declining both says "recorded nowhere yet" with the fixes', async () => {
    const repo = await onboarded({ destination: false });
    const { asked } = answer({ missionControl: false, hq: false });

    const output = await maintain(repo);

    expect(asked).toEqual(['missionControl', 'hq']);
    expect(signIns).toEqual([]);
    expect(output).toContain('Recorded nowhere yet — Mission Control is not running and no other destination is set.');
    expect(output).toContain('Traces go:     nowhere yet');
    expect(output).toContain('har kerno connect');
    expect(output).toContain('Checklist:');
    expect(output).toContain('[ ] Send the agent sessions somewhere: har control up, or har kerno connect');
  });

  it('preselects the gate mode .har/stages.json records when its hooks are not installed, and off when nothing is', async () => {
    const repo = await onboarded();
    const stagesPath = path.join(repo, '.har', 'stages.json');
    const stages = readJson(stagesPath);
    // As a 1.x harness leaves it: block configured, not recorded, no gate hooks.
    stages.commitGate = { enabled: true, mode: 'block', scope: 'worktrees' };
    fs.writeFileSync(stagesPath, JSON.stringify(stages, null, 2));
    fs.rmSync(path.join(repo, '.git', 'hooks', 'pre-commit'), { force: true });
    const first = answer({ commitGate: 'block' });
    await maintain(repo);
    expect(first.asked).toEqual(['commitGate']);
    expect(first.defaults.commitGate).toBe('block');

    jest.restoreAllMocks();
    delete stages.commitGate;
    fs.writeFileSync(stagesPath, JSON.stringify(stages, null, 2));
    fs.rmSync(path.join(repo, '.git', 'hooks', 'pre-commit'), { force: true });
    const second = answer({ commitGate: 'off' });
    await maintain(repo);
    expect(second.defaults.commitGate).toBe('off');
  });

  /** As a fresh clone sees it: the gate recorded in .har/stages.json, no hooks in this clone (#656). */
  function recordGateWithoutHooks(repo: string, gate: Record<string, unknown>): void {
    const stagesPath = path.join(repo, '.har', 'stages.json');
    const stages = readJson(stagesPath);
    stages.commitGate = gate;
    fs.writeFileSync(stagesPath, JSON.stringify(stages, null, 2));
    for (const hook of ['pre-commit', 'post-commit', 'commit-msg']) {
      fs.rmSync(path.join(repo, '.git', 'hooks', hook), { force: true });
    }
    expect(getHooksStatus(repo).preCommitInstalled).toBe(false);
  }
  const RECORDED_BLOCK = { enabled: true, mode: 'block', scope: 'worktrees', recordedBy: 'onboard' };

  it('the gate explanation says warn and block install a pre-commit hook in this clone (#656)', () => {
    expect(COMMIT_GATE_EXPLANATION.join('\n')).toContain(
      "warn and block install a git pre-commit hook (and a post-commit hook) in this clone's hooks directory",
    );
    expect(COMMIT_GATE_EXPLANATION.join('\n')).toContain('An existing hook keeps its content: HAR adds a marked block.');
  });

  it('maintain installs the hooks of a gate chosen earlier, without asking again, and says so (#656)', async () => {
    const repo = await onboarded();
    recordGateWithoutHooks(repo, RECORDED_BLOCK);
    const { asked } = answer({});

    const output = await maintain(repo);

    expect(asked).toEqual([]);
    expect(getHooksStatus(repo)).toMatchObject({ preCommitInstalled: true, postCommitInstalled: true });
    expect(output).toContain('Commit gate: block (chosen earlier) — installing its hooks in this clone');
    expect(output).toContain('Commit gate:   block, hooks installed');
    expect(output).not.toContain('hooks are not installed');
  });

  it('onboarding a repository whose gate was chosen earlier installs its hooks in this clone (#656)', async () => {
    const repo = await onboarded();
    recordGateWithoutHooks(repo, RECORDED_BLOCK);

    const output = await onboard(repo, '--yes', '--skip-guide', '--no-plugins');

    expect(getHooksStatus(repo)).toMatchObject({ preCommitInstalled: true, postCommitInstalled: true });
    expect(readJson(path.join(repo, '.har', 'stages.json')).commitGate).toEqual(RECORDED_BLOCK);
    expect(output).toContain('Commit gate:   block, hooks installed');
  });

  it('--commit-gate never keeps the gate and installs nothing; the hand-off says why (#656)', async () => {
    const repo = await onboarded();
    recordGateWithoutHooks(repo, RECORDED_BLOCK);

    const output = await onboard(repo, '--yes', '--skip-guide', '--no-plugins', '--commit-gate', 'never');

    expect(getHooksStatus(repo)).toMatchObject({ preCommitInstalled: false, postCommitInstalled: false });
    expect(output).toContain('Commit gate:   block, hooks not installed (--commit-gate never), so nothing is checked');
  });

  it('a gate recorded off installs no hooks (#656)', async () => {
    const repo = await onboarded();
    recordGateWithoutHooks(repo, { ...RECORDED_BLOCK, enabled: false });
    const { asked } = answer({});

    await maintain(repo);

    expect(asked).toEqual([]);
    expect(getHooksStatus(repo)).toMatchObject({ preCommitInstalled: false, postCommitInstalled: false });
  });

  it('with core.hooksPath set, finishes with the managed-hooks pointer and does not claim the hooks are installed (#656)', async () => {
    const repo = await onboarded();
    recordGateWithoutHooks(repo, RECORDED_BLOCK);
    fs.mkdirSync(path.join(repo, '.husky', '_'), { recursive: true });
    git(repo, 'config', 'core.hooksPath', '.husky/_');
    const { asked } = answer({});

    const output = await maintain(repo);

    expect(asked).toEqual([]);
    expect(output).toContain('har hooks install --managed');
    expect(output).not.toContain('Commit gate:   block, hooks installed');
    expect(output).toContain('Commit gate:   block, hooks not installed (core.hooksPath is ".husky/_"');
  });

  it('maintain --finalize does not install the hooks of a gate chosen earlier (#588)', async () => {
    const repo = await onboarded();
    recordGateWithoutHooks(repo, RECORDED_BLOCK);
    answer({});

    await maintain(repo, '--finalize');

    expect(getHooksStatus(repo).preCommitInstalled).toBe(false);
  });

  it('does not ask "where" when telemetry is off', async () => {
    const repo = await onboarded({ destination: false });
    const telemetry = telemetryJson();
    telemetry.agentHooks = { consent: 'declined', origin: 'command', recordedAt: new Date().toISOString() };
    telemetry.level = 'off';
    telemetry.enabled = false;
    fs.writeFileSync(path.join(home, '.har', 'telemetry.json'), JSON.stringify(telemetry));
    const { asked } = answer({});

    const output = await maintain(repo);

    expect(asked).toEqual([]);
    expect(output).not.toContain('Telemetry, a feature for you');
  });

  // #734: maintain writes proof settings to the checkout it runs in; HAR reads
  // them from the main checkout, so the worktree's file is the one changed and
  // the main checkout stays clean until the change lands there.
  const tilde = (file: string) => `~/${path.relative(home, file)}`;

  it('maintain in a linked worktree writes proof settings to the worktree harness.env and leaves the main checkout clean (#734)', async () => {
    const repo = await onboarded();
    const mainEnv = path.join(repo, '.har', 'harness.env');
    const mainBefore = read(mainEnv);
    const wt = path.join(fs.mkdtempSync(path.join(home, 'wt-')), 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'slot', wt);
    const { asked } = answer({});

    const output = await maintain(wt, '--yes', '--proofs', 'notes+trailers');

    expect(asked).toEqual([]);
    expect(read(path.join(wt, '.har', 'harness.env'))).toMatch(/^HAR_FACTORY_PROOF=notes\+trailers$/m);
    expect(read(mainEnv)).toBe(mainBefore);
    expect(output).toContain(
      `Wrote ${tilde(wt)}/.har/harness.env; HAR reads this setting from the main checkout (${tilde(mainEnv)}), so it takes effect once it is in the main checkout`,
    );
    // Reading still comes from the main checkout: the summary line shows the old value.
    expect(output).toContain('Proofs:        notes (change:');
  });

  it('maintain in a nested harness of a linked worktree writes that harness.env and leaves the main checkout clean (#734)', async () => {
    const repo = await onboarded();
    // A second harness in docs/, as this repository has.
    fs.cpSync(path.join(repo, '.har'), path.join(repo, 'docs', '.har'), {
      recursive: true,
      filter: (source) => !/[\\/]\.har[\\/](runs|slots|work-units|work-attempts|validation-bindings)$/.test(source),
    });
    git(repo, 'add', '-A');
    git(repo, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'docs harness');
    const mainEnv = path.join(repo, 'docs', '.har', 'harness.env');
    const worktreeRootEnv = path.join(repo, '.har', 'harness.env');
    const mainDocBefore = read(mainEnv);
    const mainRootBefore = read(worktreeRootEnv);
    const wt = path.join(fs.mkdtempSync(path.join(home, 'wt-')), 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'slot', wt);
    const wtDocs = path.join(wt, 'docs');
    const { asked } = answer({});

    const output = await maintain(wtDocs, '--yes', '--proofs', 'notes+trailers');

    expect(asked).toEqual([]);
    expect(read(path.join(wtDocs, '.har', 'harness.env'))).toMatch(/^HAR_FACTORY_PROOF=notes\+trailers$/m);
    expect(read(mainEnv)).toBe(mainDocBefore);
    expect(read(worktreeRootEnv)).toBe(mainRootBefore);
    expect(output).toContain(
      `Wrote ${tilde(wtDocs)}/.har/harness.env; HAR reads this setting from the main checkout (${tilde(mainEnv)}), so it takes effect once it is in the main checkout`,
    );
  });
});
