import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  applyOnboardingTelemetry,
  describeMissionControlStatus,
  finalizeOnboardingAdaptation,
  listPluginChoices,
  ONBOARDING_WELCOME_LINES,
  runOnboarding,
} from '../src/core/onboarding';
import {
  coerceTelemetryFlag,
  defaultAgentSlotMaxForProfile,
  defaultStartControl,
  defaultTelemetryLevel,
  parseAgentSlotsFlag,
} from '../src/cli/commands/onboard';
import { telemetryLevelChoices } from '../src/cli/telemetry-prompts';
import { DOCKER_INSTALL_URL, type DockerStatus } from '../src/core/docker-status';
import {
  isTelemetryEnabled,
  readTelemetryPreference,
} from '../src/core/telemetry-config';
import { ADAPTATION_PROMPT_FILE } from '../src/harness/adaptation-prompt';

describe('onboarding welcome', () => {
  it('covers slots, verify → complete, the commit gate, proofs and where to see it, on one screen', () => {
    const body = ONBOARDING_WELCOME_LINES.join('\n');
    expect(ONBOARDING_WELCOME_LINES.length).toBeLessThanOrEqual(10);
    expect(body).toContain('har env launch');
    expect(body).toContain('har env verify <n> --full');
    expect(body).toContain('har env complete');
    expect(body).toContain('Commit gate');
    expect(body).toContain('Proofs');
    expect(body).toContain('work unit');
    expect(body).toContain('Mission Control');
    expect(body).toContain('Kerno');
  });

  it('tells the user Docker is required, with a docs link', () => {
    const body = ONBOARDING_WELCOME_LINES.join('\n');
    expect(body).toContain('Docker');
    expect(body).toContain(DOCKER_INSTALL_URL);
    expect(body).toContain('https://harproject.dev/docs/');
  });

  it('lists shipped plugins with descriptions', () => {
    const choices = listPluginChoices();
    const ids = choices.map((c) => c.id);
    expect(ids).toContain('playwright');
    expect(ids).toContain('rocketsim');
    expect(ids).toContain('gitleaks');
    expect(ids).toContain('hadolint');
    expect(ids).toContain('shellcheck');
    expect(ids).toContain('codeql');
    expect(ids).toContain('trivy');
    expect(ids).toContain('osv-scanner');
    expect(ids).toContain('semgrep');
    expect(ids).toContain('sonarcloud');
    expect(ids).toContain('wiz');
    expect(ids).toContain('snyk');
    expect(ids).toContain('gosec');
    expect(ids).toContain('knip');
    expect(ids).toContain('cloudsmith');
    expect(ids).toContain('zap');
    expect(ids).toContain('zizmor');
    expect(ids).toContain('nuclei');
    expect(ids).toContain('bandit');
    expect(ids).toContain('brakeman');
    expect(ids).toContain('opengrep');
    expect(ids).toContain('checkov');
    expect(ids).toContain('grype');
    expect(ids).toContain('trufflehog');
    expect(ids).toContain('actionlint');
    expect(ids).toContain('axe');
    expect(ids).toContain('lighthouse');
    expect(ids).toContain('cypress');
    expect(ids).toContain('ticket-review');
    expect(ids).toContain('qodo');
    expect(ids).toContain('coderabbit');
    expect(choices.every((c) => c.label.includes(c.id))).toBe(true);
  });
});

describe('agent slot onboarding helpers', () => {
  it('uses profile defaults for agentSlots.max', () => {
    expect(defaultAgentSlotMaxForProfile('default')).toBe(5);
    expect(defaultAgentSlotMaxForProfile('cli')).toBe(3);
    expect(defaultAgentSlotMaxForProfile('ios')).toBe(3);
  });

  it('validates --agent-slots bounds', () => {
    expect(parseAgentSlotsFlag(undefined)).toBeUndefined();
    expect(parseAgentSlotsFlag(1)).toBe(1);
    expect(parseAgentSlotsFlag(10)).toBe(10);
    expect(() => parseAgentSlotsFlag(0)).toThrow(/1 to 10/);
    expect(() => parseAgentSlotsFlag(11)).toThrow(/1 to 10/);
    expect(() => parseAgentSlotsFlag(1.5)).toThrow(/1 to 10/);
  });
});

describe('applyOnboardingTelemetry', () => {
  const originalEnv = process.env.HAR_TELEMETRY;
  const originalPath = process.env.HAR_TELEMETRY_CONFIG_PATH;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-onboard-tel-'));
    process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmpDir, 'telemetry.json');
    delete process.env.HAR_TELEMETRY;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.HAR_TELEMETRY;
    else process.env.HAR_TELEMETRY = originalEnv;
    if (originalPath === undefined) delete process.env.HAR_TELEMETRY_CONFIG_PATH;
    else process.env.HAR_TELEMETRY_CONFIG_PATH = originalPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stores each level with its full signal set', async () => {
    await applyOnboardingTelemetry('full', { setupHooks: false });
    expect(readTelemetryPreference().level).toBe('full');
    expect(readTelemetryPreference().signals).toEqual({
      metrics: true,
      traces: true,
      logs: true,
      prompts: true,
    });

    await applyOnboardingTelemetry('outline', { setupHooks: false });
    expect(readTelemetryPreference().signals).toEqual({
      metrics: true,
      traces: true,
      logs: true,
      prompts: false,
    });

    await applyOnboardingTelemetry('usage', { setupHooks: false });
    expect(readTelemetryPreference().signals).toEqual({
      metrics: true,
      traces: true,
      logs: false,
      prompts: false,
    });
  });

  it('restores the full signal set over a preference that had dropped logs', async () => {
    fs.writeFileSync(
      process.env.HAR_TELEMETRY_CONFIG_PATH!,
      JSON.stringify({ level: 'usage', signals: { logs: false } }),
    );
    await applyOnboardingTelemetry('full', { setupHooks: false });
    expect(readTelemetryPreference().signals.logs).toBe(true);
  });

  it('disables telemetry', async () => {
    await applyOnboardingTelemetry('full', { setupHooks: false });
    await applyOnboardingTelemetry('off', { setupHooks: false });
    expect(isTelemetryEnabled()).toBe(false);
  });
});

describe('telemetry level defaults and flags', () => {
  const originalPath = process.env.HAR_TELEMETRY_CONFIG_PATH;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-onboard-level-'));
    process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(tmpDir, 'telemetry.json');
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env.HAR_TELEMETRY_CONFIG_PATH;
    else process.env.HAR_TELEMETRY_CONFIG_PATH = originalPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('offers outline on a machine with no choice yet', () => {
    expect(defaultTelemetryLevel()).toBe('outline');
  });

  it('offers the level already chosen on this machine', async () => {
    await applyOnboardingTelemetry('usage', { setupHooks: false });
    expect(defaultTelemetryLevel()).toBe('usage');
  });

  it('accepts levels and the older spellings for --telemetry', () => {
    expect(coerceTelemetryFlag('outline')).toBe('outline');
    expect(coerceTelemetryFlag('on')).toBe('full');
    expect(coerceTelemetryFlag('on-no-prompts')).toBe('outline');
    expect(coerceTelemetryFlag(undefined)).toBeUndefined();
    expect(() => coerceTelemetryFlag('everything')).toThrow(/Unknown --telemetry value/);
  });

  it('offers the four levels, most detailed first', () => {
    expect(telemetryLevelChoices().map((choice) => choice.value)).toEqual([
      'full',
      'outline',
      'usage',
      'off',
    ]);
  });
});

describe('Mission Control hand-off line', () => {
  const apiUrl = 'http://127.0.0.1:3847';

  it('reports a server that is already running when this onboard did not start it', () => {
    expect(describeMissionControlStatus('already-running', apiUrl)).toBe(`already running (${apiUrl})`);
    expect(describeMissionControlStatus('started', apiUrl)).toBe(`running (${apiUrl})`);
    expect(describeMissionControlStatus('not-started', apiUrl)).toBe('not started');
  });
});

const DOCKER_OK: DockerStatus = { cliInstalled: true, daemonRunning: true, version: '27.3.1' };
const DOCKER_MISSING: DockerStatus = { cliInstalled: false, daemonRunning: false };

describe('Mission Control start default', () => {
  it('is on when telemetry is on and Docker is usable', () => {
    expect(defaultStartControl('full', DOCKER_OK)).toBe(true);
    expect(defaultStartControl('usage', DOCKER_OK)).toBe(true);
  });

  it('is off when telemetry is off or Docker is unusable', () => {
    expect(defaultStartControl('off', DOCKER_OK)).toBe(false);
    expect(defaultStartControl('full', DOCKER_MISSING)).toBe(false);
    expect(defaultStartControl('full', { cliInstalled: true, daemonRunning: false })).toBe(false);
  });
});

describe('runOnboarding', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-onboard-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('scaffolds a harness, applies plugins, and finishes with an adapt prompt', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'onboard-fixture', version: '1.0.0' }, null, 2) + '\n',
    );
    const clipboardCalls: string[] = [];
    const result = await runOnboarding(
      {
        repoPath: tmpDir,
        profile: 'cli',
        telemetry: 'off',
        startControl: false,
        plugins: ['playwright'],
        autoYes: true,
      },
      {
        applyTelemetry: async () => {},
        detectDocker: () => DOCKER_OK,
        ensureControl: async () => ({ started: false, apiUrl: 'http://127.0.0.1:3847' }),
        offerClipboard: async (content) => {
          clipboardCalls.push(content);
          return true;
        },
      },
    );

    expect(result.harnessInitialized).toBe(true);
    expect(result.pluginsApplied).toEqual(['playwright']);
    expect(result.agentSlots).toEqual({ min: 1, max: 3 });
    expect(fs.existsSync(path.join(tmpDir, '.har', 'verify.sh'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, '.har', 'stages', 'browser-e2e.sh'))).toBe(true);
    expect(result.adaptationPromptPath).toBe(
      path.join(tmpDir, '.har', ADAPTATION_PROMPT_FILE),
    );
    expect(result.adaptationPromptCopied).toBe(true);
    expect(clipboardCalls).toHaveLength(1);
    expect(clipboardCalls[0]).toContain('AGENTS.md');
  });

  it('installs detected plugins with only their .har/ side, and an explicit plugin with its full scaffold (#661)', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'onboard-detect', version: '1.0.0' }, null, 2) + '\n',
    );
    const result = await runOnboarding(
      {
        repoPath: tmpDir,
        profile: 'cli',
        telemetry: 'off',
        startControl: false,
        plugins: ['playwright'],
        detectedPlugins: [
          { id: 'playwright', stageIds: ['browser-e2e'], reasons: ['playwright.config.ts'] },
          { id: 'gitleaks', stageIds: ['secrets-scan'], reasons: ['.gitleaks.toml'] },
        ],
        deferAdaptationPrompt: true,
        autoYes: true,
      },
      {
        applyTelemetry: async () => {},
        detectDocker: () => DOCKER_OK,
        ensureControl: async () => ({ started: false, apiUrl: 'http://127.0.0.1:3847' }),
      },
    );

    expect(result.pluginsApplied).toEqual(['playwright', 'gitleaks']);
    // Named explicitly: the full scaffold, sample tests included.
    expect(fs.existsSync(path.join(tmpDir, 'playwright.config.js'))).toBe(true);
    // Detected: HAR's side only, the optional .gitleaks.toml is not written.
    expect(fs.existsSync(path.join(tmpDir, '.har', 'stages', 'secrets-scan.sh'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.gitleaks.toml'))).toBe(false);
  });

  it('applies agentSlotsMax to stages.json after scaffold', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'onboard-slots', version: '1.0.0' }, null, 2) + '\n',
    );
    const result = await runOnboarding(
      {
        repoPath: tmpDir,
        profile: 'cli',
        telemetry: 'off',
        startControl: false,
        plugins: [],
        autoYes: true,
        agentSlotsMax: 2,
        deferAdaptationPrompt: true,
      },
      {
        applyTelemetry: async () => {},
        detectDocker: () => DOCKER_OK,
        ensureControl: async () => ({ started: false, apiUrl: 'http://127.0.0.1:3847' }),
      },
    );

    expect(result.harnessInitialized).toBe(true);
    expect(result.agentSlots).toEqual({ min: 1, max: 2 });
    const stages = JSON.parse(fs.readFileSync(path.join(tmpDir, '.har', 'stages.json'), 'utf8'));
    expect(stages.agentSlots).toEqual({ min: 1, max: 2 });
    const env = fs.readFileSync(path.join(tmpDir, '.har', 'harness.env'), 'utf8');
    expect(env).toContain('export HARNESS_AGENT_SLOT_MAX=2');
  });

  it('skips init when harness already exists and still offers a maintain prompt', async () => {
    await runOnboarding(
      {
        repoPath: tmpDir,
        profile: 'cli',
        telemetry: 'off',
        startControl: false,
        plugins: [],
        autoYes: true,
        deferAdaptationPrompt: true,
      },
      {
        applyTelemetry: async () => {},
        detectDocker: () => DOCKER_OK,
        ensureControl: async () => ({ started: false, apiUrl: 'http://127.0.0.1:3847' }),
      },
    );

    const second = await runOnboarding(
      {
        repoPath: tmpDir,
        profile: 'cli',
        telemetry: 'off',
        startControl: false,
        plugins: [],
        autoYes: true,
      },
      {
        applyTelemetry: async () => {},
        detectDocker: () => DOCKER_OK,
        ensureControl: async () => ({ started: false, apiUrl: 'http://127.0.0.1:3847' }),
        offerClipboard: async () => false,
      },
    );

    expect(second.harnessInitialized).toBe(false);
    expect(second.harnessAlreadyPresent).toBe(true);
    expect(fs.readFileSync(second.adaptationPromptPath!, 'utf8')).toContain('already exists');
  });

  it('warns that Docker is required when the engine is unavailable', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await runOnboarding(
        {
          repoPath: tmpDir,
          profile: 'cli',
          telemetry: 'off',
          startControl: false,
          plugins: [],
          skipInit: true,
          autoYes: true,
        },
        {
          applyTelemetry: async () => {},
          detectDocker: () => DOCKER_MISSING,
          ensureControl: async () => ({ started: false, apiUrl: 'http://127.0.0.1:3847' }),
        },
      );

      expect(result.docker).toEqual(DOCKER_MISSING);
      expect(result.dockerWarning).toContain('Docker is required');
      const logged = errors.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).toContain('Docker is required');
    } finally {
      errors.mockRestore();
    }
  });

  it('does not warn twice when the caller already reported Docker status', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await runOnboarding(
        {
          repoPath: tmpDir,
          profile: 'cli',
          telemetry: 'off',
          startControl: false,
          plugins: [],
          skipInit: true,
          autoYes: true,
          docker: DOCKER_MISSING,
        },
        {
          applyTelemetry: async () => {},
          detectDocker: () => {
            throw new Error('should not probe Docker when the caller passed a status');
          },
          ensureControl: async () => ({ started: false, apiUrl: 'http://127.0.0.1:3847' }),
        },
      );

      expect(result.dockerWarning).toContain('Docker is required');
      const logged = errors.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).not.toContain('Docker is required');
    } finally {
      errors.mockRestore();
    }
  });

  it('reports no Docker warning when the engine is usable', async () => {
    const result = await runOnboarding(
      {
        repoPath: tmpDir,
        profile: 'cli',
        telemetry: 'off',
        startControl: false,
        plugins: [],
        skipInit: true,
        autoYes: true,
      },
      {
        applyTelemetry: async () => {},
        detectDocker: () => DOCKER_OK,
        ensureControl: async () => ({ started: false, apiUrl: 'http://127.0.0.1:3847' }),
      },
    );

    expect(result.docker).toEqual(DOCKER_OK);
    expect(result.dockerWarning).toBeNull();
  });

  it('honors skipInit', async () => {
    const result = await runOnboarding(
      {
        repoPath: tmpDir,
        profile: 'cli',
        telemetry: 'off',
        startControl: false,
        plugins: [],
        skipInit: true,
        autoYes: true,
      },
      {
        applyTelemetry: async () => {},
        detectDocker: () => DOCKER_OK,
        ensureControl: async () => ({ started: false, apiUrl: 'http://127.0.0.1:3847' }),
      },
    );

    expect(result.harnessInitialized).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, '.har'))).toBe(false);
    expect(result.adaptationPromptPath).toBeNull();
    expect(result.agentSlots).toBeNull();
  });
});

describe('finalizeOnboardingAdaptation', () => {
  it('writes the init prompt after a fresh scaffold', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-onboard-final-'));
    fs.mkdirSync(path.join(tmpDir, '.har'), { recursive: true });

    const finalized = await finalizeOnboardingAdaptation({
      repoPath: tmpDir,
      profile: 'default',
      harnessInitialized: true,
      autoYes: true,
      offerClipboard: async () => true,
    });

    expect(finalized.copied).toBe(true);
    expect(fs.readFileSync(finalized.path, 'utf8')).toContain('Profile: default');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
