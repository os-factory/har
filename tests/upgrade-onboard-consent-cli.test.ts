import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import yargs from 'yargs';

// `har env maintain` on a repository last maintained by 1.x and `har onboard`
// on a fresh one (#640, #641, #588): through yargs, in a sandbox HOME, with
// the terminal questions answered by a stubbed prompter.

let mockHome = '';
jest.mock('os', () => {
  const actual = jest.requireActual('os');
  return { ...actual, homedir: jest.fn(() => mockHome || actual.homedir()) };
});

const finishCommand = jest.fn(async (_code: number) => undefined);
jest.mock('../src/cli/finish-command', () => ({
  finishCommand: (code: number) => finishCommand(code),
  finishWithError: (err: unknown) => {
    throw err;
  },
}));

// No clipboard, Docker probe, Mission Control or git-factory from a test.
jest.mock('../src/utils/clipboard', () => ({
  ...jest.requireActual('../src/utils/clipboard'),
  copyTextToClipboard: jest.fn(() => ({ ok: false, detail: 'test' })),
}));
jest.mock('../src/core/docker-status', () => ({
  ...jest.requireActual('../src/core/docker-status'),
  detectDockerStatus: jest.fn(() => ({ state: 'missing' })),
  warnIfDockerUnavailable: jest.fn(() => null),
}));
jest.mock('../src/core/control-sync', () => ({
  ...jest.requireActual('../src/core/control-sync'),
  isControlApiReachable: jest.fn(async () => false),
  ensureRepoRegisteredWithControl: jest.fn(async () => undefined),
}));
jest.mock('../src/core/proof', () => ({
  ...jest.requireActual('../src/core/proof'),
  ensureFactoryProof: jest.fn(() => ({ status: 'skipped', reason: 'test' })),
}));
// The real ensureOtelHooks, so a missing consent provably installs nothing;
// a granted one is stubbed (no otel-hook download) and records when it ran.
const consentWhenHooksRan: unknown[] = [];
jest.mock('../src/core/otel-hooks', () => {
  const actual = jest.requireActual('../src/core/otel-hooks');
  return {
    ...actual,
    ensureOtelHooks: jest.fn((options?: { setupAgents?: boolean }) => {
      const { readAgentHookConsent } = jest.requireActual('../src/core/agent-hook-consent');
      const consent = readAgentHookConsent();
      if (consent.state !== 'granted') return actual.ensureOtelHooks(options);
      consentWhenHooksRan.push(consent);
      return { ok: true, agentsSetup: [], providersSetup: [], errors: [], route: { mode: 'off' }, consent, settingsChanges: [] };
    }),
  };
});

import { envCommand } from '../src/cli/commands/env';
import { onboardCommand } from '../src/cli/commands/onboard';
import { prompter } from '../src/cli/feature-questions';
import { initHarness } from '../src/core/harness';
import { getHarPackageVersion } from '../src/core/package-version';
import { compareHarnessToTemplate } from '../src/harness/drift';
import { runDoctor } from '../src/harness/doctor';
import { writeSlotRegistry } from '../src/core/slot-registry';
import { HAR_SECTION_END, HAR_SECTION_START } from '../src/harness/instruction-files';
import { HarnessManifestSchema } from '../src/harness/schema';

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
] as const;

let home: string;
const saved: Record<string, string | undefined> = {};
const read = (file: string) => fs.readFileSync(file, 'utf8');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const readJson = (file: string) => JSON.parse(read(file)) as Record<string, any>;
const agentFiles = () =>
  ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json'].map((relative) => path.join(home, relative));
const agentBytes = () => agentFiles().map((file) => (fs.existsSync(file) ? read(file) : null));
const telemetryJson = () => {
  const file = path.join(home, '.har', 'telemetry.json');
  return fs.existsSync(file) ? readJson(file) : {};
};
const errorReportingJson = () => {
  const file = path.join(home, '.har', 'error-reporting.json');
  return fs.existsSync(file) ? readJson(file) : {};
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function gitRepo(): string {
  const repo = fs.mkdtempSync(path.join(home, 'repo-'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'har@test.local');
  git(repo, 'config', 'user.name', 'har');
  git(repo, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'true' } }));
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

const stagesFile = (repo: string) => path.join(repo, '.har', 'stages.json');
const harnessEnv = (repo: string) => read(path.join(repo, '.har', 'harness.env'));
const preCommitInstalled = (repo: string) => {
  const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
  return fs.existsSync(hook) && read(hook).includes('har');
};

/**
 * A repository as HAR 1.x left it: a harness whose manifest says 1.31.0, the
 * commit gate enabled the way 1.x wrote it (nobody asked), a stale
 * `.har/lib/verify-runner.mjs`, no HAR_FACTORY_PROOF, and a CI workflow that
 * still names a variable 2.0 removed.
 */
async function oneXRepo(gate: Record<string, unknown> = { enabled: true, mode: 'block', scope: 'worktrees' }): Promise<string> {
  const repo = gitRepo();
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await initHarness({ repoPath: repo, profile: 'cli' });
  } finally {
    quiet.mockRestore();
  }
  const manifestPath = path.join(repo, '.har', 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ ...readJson(manifestPath), cliVersion: '1.31.0' }, null, 2));
  const stages = readJson(stagesFile(repo));
  fs.writeFileSync(stagesFile(repo), JSON.stringify({ ...stages, commitGate: gate }, null, 2));
  fs.mkdirSync(path.join(repo, '.har', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.har', 'lib', 'verify-runner.mjs'), '// stock 1.x runner\n');
  fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.github', 'workflows', 'ci.yml'),
    'env:\n  HAR_CLOUD_API_URL: https://example.invalid\n',
  );
  const env = harnessEnv(repo).replace(/^HAR_FACTORY_PROOF=.*\n/m, '');
  fs.writeFileSync(path.join(repo, '.har', 'harness.env'), env);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'har 1.x harness');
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
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(strip(String(chunk)));
      return true;
    }),
  ];
  try {
    await yargs(args)
      .command(command as never)
      .strict()
      // Fail the test with the error instead of letting yargs exit the worker.
      .fail((message, err) => {
        throw err ?? new Error(message);
      })
      .parseAsync();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines.join('\n');
}

const maintain = (repo: string, ...flags: string[]) =>
  run(envCommand, ['env', 'maintain', '--repo', repo, ...flags]);
const onboard = (repo: string, ...flags: string[]) =>
  run(onboardCommand, [
    'onboard',
    '--repo',
    repo,
    '--skip-guide',
    '--profile',
    'cli',
    '--no-control',
    '--no-plugins',
    '--no-agents',
    '--no-cursor-rule',
    '--agent-slots',
    '2',
    ...flags,
  ]);

/** The terminal: answers keyed by question name; an unexpected question fails the test. */
function answer(answers: Record<string, unknown>, opts: { interactive?: boolean } = {}): string[] {
  const asked: string[] = [];
  const reply = (name: string) => {
    asked.push(name);
    if (!(name in answers)) throw new Error(`unexpected question: ${name}`);
    const value = answers[name];
    return typeof value === 'function' ? (value as () => unknown)() : value;
  };
  jest.spyOn(prompter, 'interactive').mockReturnValue(opts.interactive ?? true);
  jest.spyOn(prompter, 'select').mockImplementation(async (name) => reply(name) as never);
  jest.spyOn(prompter, 'confirm').mockImplementation(async (name) => reply(name) as boolean);
  jest.spyOn(prompter, 'checkbox').mockImplementation(async (name) => reply(name) as never);
  return asked;
}

// The real HOME must come out untouched: compare the files the flows could write.
const REAL_HOME = jest.requireActual<typeof os>('os').userInfo().homedir;
const REAL_FILES = [
  '.claude/settings.json',
  '.codex/hooks.json',
  '.cursor/hooks.json',
  '.har/telemetry.json',
  '.har/error-reporting.json',
  '.har/destinations/destinations.json',
  '.gitconfig',
].map((relative) => path.join(REAL_HOME, relative));
const fingerprint = () => REAL_FILES.map((file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null));
const realBefore = fingerprint();

afterAll(() => {
  expect(fingerprint()).toEqual(realBefore);
});

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'har-upgrade-home-'));
  mockHome = home;
  expect(os.homedir()).toBe(home);
  process.env.HOME = home;
  delete process.env.HAR_TELEMETRY;
  process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(home, '.har', 'telemetry.json');
  process.env.HAR_AGENT_SETTINGS_HOME = path.join(home, '.har', 'agent-settings');
  process.env.HAR_AGENT_HOME = home;
  process.env.HAR_OTEL_HOOKS_HOME = path.join(home, '.har', 'otel-hooks');
  process.env.HAR_DESTINATIONS_DIR = path.join(home, '.har', 'destinations');
  process.env.HAR_FACTORY_PROOF_HOME = path.join(home, '.har', 'factory-proof');
  process.env.HAR_PORTAL_TARGETS_PATH = path.join(home, '.har', 'portal-targets.json');
  process.env.HAR_CREDENTIALS_PATH = path.join(home, '.har', 'credentials.json');
  process.env.HAR_CONTROL_DISABLED = 'true';
  process.env.HAR_CONTROL_API_URL = 'http://127.0.0.1:9';
  process.env.HAR_ERROR_REPORTING_CONFIG_PATH = path.join(home, '.har', 'error-reporting.json');
  // Crash reports are asked only by builds with a DSN: stand one in, never sent.
  process.env.HAR_SENTRY_DSN = 'https://public@o1.ingest.sentry.io/1';
  delete process.env.HAR_ERROR_REPORTING;
  consentWhenHooksRan.length = 0;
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

describe('har env maintain on a repository last maintained by 1.x', () => {
  it('announces 2.0 with the breaking changes that apply, asks each open question once, records the answers and ends with a checklist', async () => {
    const repo = await oneXRepo();
    const asked = answer({
      commitGate: 'warn',
      proofs: 'notes',
      proofStorage: ['push'],
      telemetry: true,
      telemetryLevel: 'outline',
      missionControl: false,
      hq: false,
      errorReporting: false,
    });

    const output = await maintain(repo);

    expect(output).toContain('HAR 2.0 — this repository was last maintained by HAR 1.31.0');
    expect(output).toContain('.har/lib/verify-runner.mjs: HAR 2.0 runs its packaged stage runner');
    expect(output).toContain('.github/workflows/ci.yml: HAR_CLOUD_API_URL is removed and ignored');
    expect(output).toContain('https://harproject.dev/docs/guides/upgrading-to-2-0/');
    expect(output).toContain('every stage has a 30-minute time limit');
    expect(output).toMatch(
      /Maintain asks once, before it changes anything, about: commit gate .*proofs .*telemetry consent, crash reports/,
    );
    // The open onboarding steps, numbered, each explained in a few lines before it is asked.
    expect(output).toContain('Step 1 of 4 — Telemetry, a feature for you');
    expect(output).toContain('See what your agents did, step by step, and what it cost.');
    expect(output).toContain('Step 2 of 4 — Commit gate and proofs');
    expect(output).toContain('The commit gate checks that the exact change being committed passed a full verify.');
    expect(output).toContain('A proof records that this exact commit passed your full verify, bound to its work unit.');
    expect(output).toContain('Local git notes (refs/notes/factory) are always written.');
    expect(output).toContain('Step 3 of 4 — Apply');
    expect(output).toContain('Step 4 of 4 — Help us improve HAR');
    expect(output).toContain('Sent: the error, its stack trace, the command or tool name, the HAR version and the OS.');
    // "Where" follows "record" and "how much", as in onboarding; both declined: recorded nowhere yet.
    expect(asked).toEqual([
      'telemetry',
      'telemetryLevel',
      'missionControl',
      'hq',
      'commitGate',
      'proofs',
      'proofStorage',
      'errorReporting',
    ]);
    expect(output).toContain('Recorded nowhere yet — Mission Control is not running and no other destination is set.');
    // One rule between the announcement and the first step, not two.
    const rule = '─'.repeat(60);
    const beforeStep = output.slice(0, output.indexOf('Step 1 of 4')).trimEnd().split('\n');
    expect(beforeStep[beforeStep.length - 1]).toBe(rule);
    expect(beforeStep.slice(-3, -1).filter((line) => line === rule)).toEqual([]);
    expect(output).toContain('[ ] Send the agent sessions somewhere: har control up, or har kerno connect');
    // The questions come before the long maintenance prompt.
    expect(output.indexOf('Step 2 of 4')).toBeLessThan(output.indexOf('Maintenance prompt for your coding agent'));

    expect(readJson(stagesFile(repo)).commitGate).toEqual({
      enabled: true,
      mode: 'warn',
      scope: 'worktrees',
      recordedBy: 'maintain',
    });
    expect(harnessEnv(repo)).toMatch(/^HAR_FACTORY_PROOF=notes$/m);
    expect(harnessEnv(repo)).toMatch(/^HAR_FACTORY_PROOF_PUSH=on$/m);
    expect(preCommitInstalled(repo)).toBe(true);
    expect(telemetryJson().agentHooks).toMatchObject({ consent: 'granted', origin: 'maintain' });
    expect(telemetryJson().level).toBe('outline');
    expect(errorReportingJson().enabled).toBe(false);

    expect(output).toContain('Commit gate:   warn, hooks installed (change: har env maintain --commit-gate off|warn|block)');
    expect(output).toContain('Proof notes:   pushed with the repository when a branch is pushed');
    expect(output).toMatch(/Checklist:\n.*\[ \] Commit the updated harness/);
    expect(output).toContain('[ ] Update .github/workflows/ci.yml');
    expect(output).toContain('[ ] Push the notes you already have: har proof sync');
  });

  it('asks nothing on a later run, and changes none of the recorded answers', async () => {
    const repo = await oneXRepo();
    answer({ commitGate: 'block', proofs: 'off', telemetry: false, errorReporting: true });
    await maintain(repo);
    jest.restoreAllMocks();
    const stagesBefore = readJson(stagesFile(repo)).commitGate;
    const envBefore = harnessEnv(repo);
    const telemetryBefore = telemetryJson().agentHooks;

    const asked = answer({});
    const output = await maintain(repo);

    expect(asked).toEqual([]);
    expect(output).not.toContain('HAR 2.0 — this repository');
    expect(output).not.toContain('Checklist:');
    expect(readJson(stagesFile(repo)).commitGate).toEqual(stagesBefore);
    expect(harnessEnv(repo)).toBe(envBefore);
    expect(telemetryJson().agentHooks).toEqual(telemetryBefore);
    expect(output).toContain('Commit gate:   block, hooks installed');
    expect(output).toContain('Proofs:        off (change: har env maintain --proofs off|notes|notes+trailers)');
    expect(output).toMatch(/Telemetry: +declined \(by har env maintain/);
  });

  it('--yes keeps every state, turns nothing new on, and prints one line per feature', async () => {
    const repo = await oneXRepo();
    const stagesBefore = read(stagesFile(repo));
    const agentsBefore = agentBytes();
    const asked = answer({});

    const output = await maintain(repo, '--yes');

    expect(asked).toEqual([]);
    expect(output).toContain('HAR 2.0 — this repository was last maintained by HAR 1.31.0');
    expect(output).toContain('Not chosen yet (kept as they are; --yes asks nothing)');
    expect(JSON.parse(read(stagesFile(repo))).commitGate).toEqual(JSON.parse(stagesBefore).commitGate);
    expect(harnessEnv(repo)).not.toMatch(/^HAR_FACTORY_PROOF/m);
    expect(preCommitInstalled(repo)).toBe(false);
    expect(telemetryJson().agentHooks).toBeUndefined();
    expect(errorReportingJson().enabled).toBeUndefined();
    expect(agentBytes()).toEqual(agentsBefore);
    // Nothing enforces "block" without the gate hooks: the line says so instead of "block".
    expect(output).toContain(
      'Commit gate:   not chosen yet — .har/stages.json says block, but the gate hooks are not installed, so nothing is checked (choose: har env maintain --commit-gate off|warn|block)',
    );
    expect(output).toContain('Proofs:        off — not chosen yet');
    expect(output).toContain('Telemetry:     not answered yet — no hooks installed (change: har telemetry enable)');
    // Not asked under --yes: one line in the summary carries the notice instead of a banner.
    expect(output).toContain(
      'Crash reports: on (default, not asked) — sent: the error, its stack trace, the command, the HAR version and the OS; never arguments, file contents or prompts (change: har error-reporting off)',
    );
    expect(output).not.toContain('HAR sends anonymous crash reports');
    expect(output).toContain('--yes kept every feature as it was and turned on nothing new');
  });

  it('explicit flags answer without asking, even at a terminal', async () => {
    const repo = await oneXRepo();
    const asked = answer({});

    const output = await maintain(
      repo,
      '--commit-gate',
      'block',
      '--proofs',
      'notes+trailers',
      '--no-proofs-push',
      '--telemetry',
      'off',
      '--error-reporting',
      'on',
    );

    expect(asked).toEqual([]);
    // The announcement lists no question the flags already answer.
    expect(output).toContain('HAR 2.0 — this repository was last maintained by HAR 1.31.0');
    expect(output).not.toContain('asks once about');
    expect(readJson(stagesFile(repo)).commitGate).toMatchObject({ enabled: true, mode: 'block', recordedBy: 'maintain' });
    expect(harnessEnv(repo)).toMatch(/^HAR_FACTORY_PROOF=notes\+trailers$/m);
    expect(harnessEnv(repo)).toMatch(/^HAR_FACTORY_PROOF_PUSH=off$/m);
    expect(preCommitInstalled(repo)).toBe(true);
    expect(fs.existsSync(path.join(repo, '.git', 'hooks', 'commit-msg'))).toBe(true);
    expect(telemetryJson().agentHooks).toMatchObject({ consent: 'declined', origin: 'maintain' });
    expect(telemetryJson().level).toBe('off');
    expect(errorReportingJson().enabled).toBe(true);
  });

  it('never re-enables a commit gate the user turned off, with or without --yes', async () => {
    const repo = await oneXRepo({ enabled: false, mode: 'block', scope: 'worktrees' });
    const before = read(stagesFile(repo));

    answer({ proofs: 'off', telemetry: false, errorReporting: true });
    await maintain(repo);
    jest.restoreAllMocks();
    answer({});
    await maintain(repo, '--yes');
    await maintain(repo, '--finalize', '--yes');

    expect(JSON.parse(read(stagesFile(repo))).commitGate).toEqual(JSON.parse(before).commitGate);
    expect(preCommitInstalled(repo)).toBe(false);
  });

  it('--yes keeps a committed gate exactly as configured (mode warn, scope all) and names removed HAR_* variables still set', async () => {
    const repo = await oneXRepo({ enabled: true, mode: 'warn', scope: 'all' });
    const before = JSON.parse(read(stagesFile(repo))).commitGate;
    process.env.HAR_SYNC_OVERLAP_MS = '60000';
    // A slot launched by 1.x exports this removed variable too.
    const sessionKey = process.env.HAR_SESSION_KEY;
    delete process.env.HAR_SESSION_KEY;
    try {
      answer({});
      const output = await maintain(repo, '--yes');
      expect(output).toContain('Set in this environment and ignored by 2.0: HAR_SYNC_OVERLAP_MS');
      expect(output).toContain('Remove HAR_SYNC_OVERLAP_MS from your shell profile or CI');
    } finally {
      delete process.env.HAR_SYNC_OVERLAP_MS;
      if (sessionKey !== undefined) process.env.HAR_SESSION_KEY = sessionKey;
    }
    expect(JSON.parse(read(stagesFile(repo))).commitGate).toEqual(before);
    expect(before).toEqual({ enabled: true, mode: 'warn', scope: 'all' });
    await maintain(repo, '--yes', '--finalize');
    expect(JSON.parse(read(stagesFile(repo))).commitGate).toEqual(before);
  });

  it('never reinstalls hooks the user removed (gate still enabled in stages.json) under --yes', async () => {
    const repo = await oneXRepo();
    await maintain(repo, '--commit-gate', 'never', '--yes');
    expect(preCommitInstalled(repo)).toBe(false);
    const output = await maintain(repo, '--yes');
    expect(preCommitInstalled(repo)).toBe(false);
    expect(output).not.toContain('Installed HAR pre-commit and post-commit hooks');
  });

  it('does not create a Cursor rule on --yes when there is none', async () => {
    const repo = await oneXRepo();
    fs.mkdirSync(path.join(repo, '.cursor'), { recursive: true });
    answer({});
    await maintain(repo, '--yes');
    expect(fs.existsSync(path.join(repo, '.cursor', 'rules', 'har-workflow.mdc'))).toBe(false);
  });
});

describe('har env maintain --finalize and plain runs (#588, #560)', () => {
  it('--finalize at a terminal asks nothing and refreshes no hook or integration', async () => {
    const repo = await oneXRepo();
    answer({});
    await maintain(repo, '--commit-gate', 'warn', '--yes');
    expect(preCommitInstalled(repo)).toBe(true);
    fs.mkdirSync(path.join(repo, '.cursor', 'rules'), { recursive: true });
    const rule = path.join(repo, '.cursor', 'rules', 'har-workflow.mdc');
    fs.writeFileSync(rule, 'my own rule\n');
    jest.restoreAllMocks();

    const asked = answer({});
    const output = await maintain(repo, '--finalize');

    expect(asked).toEqual([]);
    expect(output).not.toContain('Installed HAR pre-commit and post-commit hooks');
    expect(output).not.toContain('HAR will:');
    expect(read(rule)).toBe('my own rule\n');
    expect(output).toContain('--finalize only records the adaptation');
  });

  it('--finalize without --summary keeps the recorded summary and createdAt', async () => {
    const repo = await oneXRepo();
    answer({});
    await maintain(repo, '--finalize', '--yes', '--summary', 'Adapted for this repo');
    const first = readJson(path.join(repo, '.har', 'manifest.json'));

    await maintain(repo, '--finalize', '--yes');

    const second = readJson(path.join(repo, '.har', 'manifest.json'));
    expect(second.adaptationSummary).toBe('Adapted for this repo');
    expect(second.createdAt).toBe(first.createdAt);
  });

  it('a plain maintain on a current harness leaves manifest.json untouched', async () => {
    const repo = await oneXRepo();
    answer({});
    await maintain(repo, '--yes');
    const before = read(path.join(repo, '.har', 'manifest.json'));

    await maintain(repo, '--yes');

    expect(read(path.join(repo, '.har', 'manifest.json'))).toBe(before);
  });

  it('maintain twice leaves manifest.json (schema key order) and AGENTS.md unchanged, even a section without blank lines at its markers', async () => {
    const repo = await oneXRepo();
    answer({});
    await maintain(repo, '--finalize', '--yes', '--summary', 'Adapted for this repo');
    const manifestPath = path.join(repo, '.har', 'manifest.json');
    const agentsPath = path.join(repo, 'AGENTS.md');
    const manifest = readJson(manifestPath);
    expect(Object.keys(manifest)).toEqual(
      Object.keys(HarnessManifestSchema.shape).filter((key) => key in manifest),
    );
    expect(Object.keys(manifest.fileChecksums)).toEqual(Object.keys(manifest.fileChecksums).sort());
    // A formatter dropped the blank lines inside the managed markers.
    const tight = read(agentsPath)
      .replace(`${HAR_SECTION_START}\n\n`, `${HAR_SECTION_START}\n`)
      .replace(`\n\n${HAR_SECTION_END}`, `\n${HAR_SECTION_END}`);
    expect(tight).not.toBe(read(agentsPath));
    fs.writeFileSync(agentsPath, tight);

    await maintain(repo, '--yes');
    const once = { manifest: read(manifestPath), agents: read(agentsPath) };
    await maintain(repo, '--yes');

    expect(read(manifestPath)).toBe(once.manifest);
    expect(read(agentsPath)).toBe(once.agents);
    expect(once.agents).toBe(tight);
    await maintain(repo, '--finalize', '--yes');
    expect(read(agentsPath)).toBe(tight);
  });

  it('feature answers recorded by a --finalize run are not drift on the next run', async () => {
    const repo = await oneXRepo();
    answer({});
    await maintain(repo, '--finalize', '--yes', '--commit-gate', 'warn', '--proofs', 'notes+trailers', '--no-proofs-push');

    expect(harnessEnv(repo)).toMatch(/^HAR_FACTORY_PROOF=notes\+trailers$/m);
    expect(readJson(stagesFile(repo)).commitGate).toMatchObject({ mode: 'warn', recordedBy: 'maintain' });
    const drift = compareHarnessToTemplate(repo);
    expect(drift.userAdapted).toEqual([]);
    expect(drift.conflict).toEqual([]);
    for (const file of ['harness.env', 'stages.json']) {
      expect(drift.files.find((f) => f.file === file)?.status).toBe('unchanged');
    }
  });
});

describe('har env maintain right after an upgrade, with slots still running', () => {
  const occupy = (repo: string, agentId: number, status: 'active' | 'starting' | 'completed' = 'active') =>
    writeSlotRegistry(repo, {
      agentId,
      projectName: 'fixture',
      mode: 'root',
      workDir: repo,
      status,
      notifyControl: false,
    });

  it('warns once, under --yes, naming each occupied slot and the old → new version', async () => {
    const repo = await oneXRepo();
    occupy(repo, 1);
    occupy(repo, 2, 'completed');
    answer({});

    const output = await maintain(repo, '--yes');

    expect(output).toContain(`HAR upgraded 1.31.0 → ${getHarPackageVersion()} with 1 slot still running:`);
    expect(output).toContain(`slot 1 (active) — ${repo}`);
    expect(output).not.toContain('slot 2 (');
    expect(output).toContain('`har env teardown <id>` + `har env launch <id>`');
    expect(output).toContain('`har env verify <id> --full`');
    expect(output).toContain('`har mcp`');
    // Versions match from now on: the next run says nothing.
    expect(await maintain(repo, '--yes')).not.toContain('HAR upgraded');
  });

  it('says nothing when no slot is running', async () => {
    const repo = await oneXRepo();
    occupy(repo, 1, 'completed');
    answer({});
    expect(await maintain(repo, '--yes')).not.toContain('HAR upgraded');
  });

  it('doctor warns (and passes) while the CLI is newer than the harness writer and a slot runs', async () => {
    const repo = await oneXRepo();
    occupy(repo, 1, 'starting');

    const report = runDoctor(repo);

    expect(report.ok).toBe(true);
    const finding = report.findings.find((f) => f.check === 'cli-version');
    expect(finding).toMatchObject({ severity: 'warning' });
    expect(finding?.message).toContain('slot 1 (starting)');
    expect(finding?.remedy).toContain('har env launch <id>');
    expect(report.checks.find((c) => c.id === 'cli-version')?.status).toBe('warn');
  });
});

describe('har onboard', () => {
  it('asks for telemetry consent before writing any agent settings, and a "no" installs nothing', async () => {
    const repo = gitRepo();
    const before = agentBytes();
    const asked = answer({
      telemetry: () => {
        // Asked before anything touched the agents' global settings.
        expect(agentBytes()).toEqual(before);
        expect(telemetryJson().agentHooks).toBeUndefined();
        return false;
      },
      commitGate: 'warn',
      proofs: 'notes',
      proofStorage: [],
      errorReporting: true,
    });

    const output = await onboard(repo);

    expect(asked).toEqual(['telemetry', 'commitGate', 'proofs', 'proofStorage', 'errorReporting']);
    expect(output).toContain('See what your agents did, step by step, and what it cost.');
    expect(output).toContain('Now: not answered yet — no hooks installed');
    expect(agentBytes()).toEqual(before);
    expect(consentWhenHooksRan).toEqual([]);
    expect(telemetryJson().agentHooks).toMatchObject({ consent: 'declined', origin: 'onboard' });
    expect(readJson(stagesFile(repo)).commitGate).toMatchObject({ enabled: true, mode: 'warn', recordedBy: 'onboard' });
    expect(harnessEnv(repo)).toMatch(/^HAR_FACTORY_PROOF=notes$/m);
    expect(harnessEnv(repo)).toMatch(/^HAR_FACTORY_PROOF_PUSH=off$/m);
    expect(output).toContain('Proof notes:   local only');
  });

  it('a "yes" records consent (origin onboard) before the hooks are set up, then asks the level', async () => {
    const repo = gitRepo();
    // --no-control declines Mission Control, so step 4 offers Kerno instead: no.
    answer({ telemetry: true, telemetryLevel: 'outline', hq: false, commitGate: 'off', proofs: 'off', errorReporting: true });

    await onboard(repo);

    expect(telemetryJson().agentHooks).toMatchObject({ consent: 'granted', origin: 'onboard' });
    expect(telemetryJson().level).toBe('outline');
    expect(consentWhenHooksRan.length).toBeGreaterThan(0);
    expect(consentWhenHooksRan[0]).toMatchObject({ state: 'granted', origin: 'onboard' });
    expect(readJson(stagesFile(repo)).commitGate).toMatchObject({ enabled: false, recordedBy: 'onboard' });
    expect(preCommitInstalled(repo)).toBe(false);
  });

  it('without a terminal and without --telemetry, records no consent and writes no agent settings', async () => {
    const repo = gitRepo();
    const before = agentBytes();
    answer({}, { interactive: false });

    await onboard(repo);

    expect(agentBytes()).toEqual(before);
    expect(consentWhenHooksRan).toEqual([]);
    expect(telemetryJson().agentHooks).toBeUndefined();
  });

  it('--yes applies the documented defaults: telemetry on at Outline, proofs off, gate warn, crash reports on', async () => {
    const repo = gitRepo();
    const asked = answer({});

    const output = await onboard(repo, '--yes');

    expect(asked).toEqual([]);
    // Nobody was asked: the consent says --yes gave it, and the output says so with the undo.
    expect(telemetryJson().agentHooks).toMatchObject({ consent: 'granted', origin: 'onboard-yes' });
    expect(telemetryJson().level).toBe('outline');
    expect(output).toContain('granted by --yes (not by a question)');
    expect(output).toContain('Undo: har telemetry disable');
    // No terminal on stdin and no --telemetry: a warning says --yes chose for this machine.
    expect(output).toContain('No terminal and no --telemetry flag: --yes turned agent telemetry on');
    expect(output).toContain('Telemetry:     granted (by har onboard --yes, without a question');
    expect(consentWhenHooksRan[0]).toMatchObject({ state: 'granted' });
    expect(readJson(stagesFile(repo)).commitGate).toMatchObject({ enabled: true, mode: 'warn', recordedBy: 'onboard' });
    expect(harnessEnv(repo)).toMatch(/^HAR_FACTORY_PROOF=off$/m);
    expect(preCommitInstalled(repo)).toBe(true);
    expect(errorReportingJson().enabled).toBeUndefined();
    expect(output).toContain('Commit gate:   warn, hooks installed (change: har env maintain --commit-gate off|warn|block)');
    expect(output).toContain('Proofs:        off (change: har env maintain --proofs off|notes|notes+trailers)');
    expect(output).toContain('Crash reports: on (default, not asked)');
  });

  it('--yes on a machine whose hooks predate levels keeps recording Full', async () => {
    const repo = gitRepo();
    fs.mkdirSync(path.join(home, '.har'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.har', 'telemetry.json'),
      JSON.stringify({ agentHooks: { consent: 'granted', origin: 'grandfathered', recordedAt: 'x' } }),
    );
    answer({});

    await onboard(repo, '--yes');

    expect(telemetryJson().level).toBe('full');
  });

  it('--yes keeps a telemetry "no" given earlier', async () => {
    const repo = gitRepo();
    fs.mkdirSync(path.join(home, '.har'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.har', 'telemetry.json'),
      JSON.stringify({ enabled: false, level: 'off', agentHooks: { consent: 'declined', origin: 'command', recordedAt: 'x' } }),
    );
    const before = agentBytes();
    answer({});

    await onboard(repo, '--yes');

    expect(telemetryJson().agentHooks).toMatchObject({ consent: 'declined', origin: 'command' });
    expect(agentBytes()).toEqual(before);
    expect(consentWhenHooksRan).toEqual([]);
  });

  it('--telemetry off declines and --commit-gate / --proofs answer without asking', async () => {
    const repo = gitRepo();
    const asked = answer({ errorReporting: true });

    await onboard(repo, '--telemetry', 'off', '--commit-gate', 'block', '--proofs', 'notes', '--proofs-push');

    expect(asked).toEqual(['errorReporting']);
    expect(telemetryJson().agentHooks).toMatchObject({ consent: 'declined', origin: 'onboard' });
    expect(readJson(stagesFile(repo)).commitGate).toMatchObject({ enabled: true, mode: 'block', recordedBy: 'onboard' });
    expect(harnessEnv(repo)).toMatch(/^HAR_FACTORY_PROOF_PUSH=on$/m);
  });
});
