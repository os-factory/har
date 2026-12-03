import * as path from 'path';
import inquirer from 'inquirer';
import type { Argv } from 'yargs';
import { finishWithError } from '../finish-command';
import { harnessExists } from '../../harness/parser';
import type { HarnessProfile } from '../../harness/generator';
import { PluginId } from '../../harness/plugins';
import {
  HAR_AGENT_SLOT_MIN,
  HAR_AGENT_SLOT_ONBOARD_MAX,
  getAgentSlotRange,
} from '../../harness/stages';
import {
  resolveErrorReporting,
  writeErrorReportingPreference,
} from '../../core/error-reporting-config';
import { readAgentHookConsent, type AgentHookConsent } from '../../core/agent-hook-consent';
import { detectInstalledAgents, tildePath } from '../../core/agent-settings';
import { FACTORY_PROOF_MODES, type FactoryProofMode } from '../../core/proof';
import {
  describeDockerStatus,
  detectDockerStatus,
  isDockerUsable,
  warnIfDockerUnavailable,
  type DockerStatus,
} from '../../core/docker-status';
import {
  finalizeOnboardingAdaptation,
  listPluginChoices,
  ONBOARDING_GUIDE_STEPS,
  printOnboardingGuide,
  runOnboarding,
  TelemetryChoice,
} from '../../core/onboarding';
import {
  displayPortalTargetLabel,
  getActivePortalConnection,
} from '../../core/portal-targets';
import {
  DEFAULT_TELEMETRY_LEVEL,
  TELEMETRY_LEVELS,
  describeTelemetryLevel,
  hasTelemetryPreference,
  parseTelemetryLevel,
  readTelemetryPreference,
} from '../../core/telemetry-config';
import { divider, header, info, success, warn } from '../../utils/logging';
import { harnessSetupNotes } from '../../core/worktree-untracked';
import {
  HQ_TRAJECTORY_CHOICES,
  TELEMETRY_LEVEL_QUESTION,
  hqTrajectoryQuestion,
  telemetryLevelChoices,
} from '../telemetry-prompts';
import {
  COMMIT_GATE_FLAG_VALUES,
  ERROR_REPORTING_EXPLANATION,
  telemetryExplanation,
  describeErrorReportingLine,
  describeGateLine,
  describeProofLines,
  describeTelemetryLine,
  describeTelemetryNowhereLine,
  printTelemetryState,
  prompter,
  runRepoFeatureQuestions,
  telemetryConsentPending,
  applyTelemetryAnswer,
  type CommitGateFlag,
} from '../feature-questions';
import type { CommitGateState, ProofState } from '../../core/feature-choices';
import { applyAgentIntegrations, resolveOnboardingOptions } from './env';

interface OnboardArgs {
  repo: string;
  yes: boolean;
  profile?: HarnessProfile;
  telemetry?: TelemetryChoice;
  /** Forward the full trajectory to the connected HAR HQ org. */
  hqTrajectory?: boolean;
  control?: boolean;
  plugins?: string | false;
  skipGuide: boolean;
  skipInit: boolean;
  force: boolean;
  cursorRule?: boolean;
  agents?: string | false;
  commitGate?: CommitGateFlag;
  gateMode?: 'block' | 'warn';
  gateScope?: 'worktrees' | 'all';
  proofs?: FactoryProofMode;
  proofsPush?: boolean;
  /** Parallel agent slot max (1–10). */
  agentSlots?: number;
  errorReporting?: 'on' | 'off';
}

function parsePluginsFlag(raw: string | false | undefined): PluginId[] | undefined {
  if (raw === undefined) return undefined;
  if (raw === false) return [];
  const available = listPluginChoices().map((p) => p.id);
  if (raw.trim() === '' || raw === 'none') return [];
  const selected = raw.split(',').map((value) => value.trim()).filter(Boolean);
  const invalid = selected.filter((id) => !available.includes(id as PluginId));
  if (invalid.length > 0) {
    throw new Error(`Unknown plugin(s): ${invalid.join(', ')}. Available: ${available.join(', ')}`);
  }
  return selected as PluginId[];
}

/** Template defaults for `agentSlots.max` by harness profile. */
export function defaultAgentSlotMaxForProfile(profile: HarnessProfile): number {
  return profile === 'default' ? 5 : 3;
}

export function parseAgentSlotsFlag(raw: number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!Number.isInteger(raw) || raw < HAR_AGENT_SLOT_MIN || raw > HAR_AGENT_SLOT_ONBOARD_MAX) {
    throw new Error(
      `--agent-slots must be an integer from ${HAR_AGENT_SLOT_MIN} to ${HAR_AGENT_SLOT_ONBOARD_MAX}`,
    );
  }
  return raw;
}

function resolveDefaultAgentSlotsMax(
  repoPath: string,
  profile: HarnessProfile,
  alreadyPresent: boolean,
): number {
  if (alreadyPresent) {
    try {
      return getAgentSlotRange(repoPath).max;
    } catch {
      // fall through to profile default
    }
  }
  return defaultAgentSlotMaxForProfile(profile);
}

async function pauseForGuide(autoYes: boolean): Promise<void> {
  if (autoYes || !process.stdin.isTTY || !process.stdout.isTTY) return;
  await inquirer.prompt([
    {
      type: 'input',
      name: 'continue',
      message: 'Press Enter to continue',
    },
  ]);
}

/**
 * Ask once whether crash reports may go to the HAR maintainers. Only builds with a Sentry DSN
 * (the published package) ask; `--error-reporting` answers without a prompt, and `--yes` or a
 * non-interactive run keeps the current state (on unless the user opted out).
 */
export async function resolveErrorReportingChoice(
  args: Pick<OnboardArgs, 'yes' | 'errorReporting'>,
  options: { interactive: boolean; ask?: (current: boolean) => Promise<boolean> },
): Promise<boolean | undefined> {
  const state = resolveErrorReporting();
  if (!state.dsnConfigured) return undefined;
  if (args.errorReporting !== undefined) {
    return writeErrorReportingPreference(args.errorReporting === 'on').enabled;
  }
  if (args.yes || !options.interactive || state.source === 'do-not-track' || state.source === 'env') {
    return state.enabled;
  }
  const ask =
    options.ask ??
    (async (current: boolean) => {
      process.stderr.write('\n');
      for (const line of ERROR_REPORTING_EXPLANATION) info(line);
      return prompter.confirm('errorReporting', 'Send crash reports to the HAR maintainers?', current);
    });
  return writeErrorReportingPreference(await ask(state.enabled)).enabled;
}

/**
 * Mission Control needs Docker — never default to starting it when the engine
 * is unusable (an explicit `--control` still wins over this default).
 */
export function defaultStartControl(telemetry: TelemetryChoice, docker: DockerStatus): boolean {
  return telemetry !== 'off' && isDockerUsable(docker);
}

/**
 * The level onboarding offers by default: the one already chosen on this
 * machine (telemetry is machine-wide, so re-onboarding another repo must not
 * quietly change it), else the default.
 */
export function defaultTelemetryLevel(): TelemetryChoice {
  return hasTelemetryPreference() ? readTelemetryPreference().level : DEFAULT_TELEMETRY_LEVEL;
}

/** `--telemetry` accepts a level, or the older on / on-no-prompts spellings. */
export function coerceTelemetryFlag(raw: unknown): TelemetryChoice | undefined {
  if (raw === undefined) return undefined;
  const level = parseTelemetryLevel(raw);
  if (!level) {
    throw new Error(`Unknown --telemetry value: ${String(raw)}. Use one of: ${TELEMETRY_LEVELS.join(', ')}`);
  }
  return level;
}

export interface OnboardTelemetryChoice {
  telemetry: TelemetryChoice;
  hqTrajectory?: boolean;
}

/**
 * What `har onboard --yes` prints when it turned telemetry on for a machine
 * where nobody had answered: that it did, and how to undo it. Without a
 * terminal (CI, a script, an agent) a warning says so too, since nobody is
 * there to have read the documentation of `--yes`.
 */
export function describeYesTelemetryGrant(level: TelemetryChoice, options: { stdinIsTTY: boolean }): {
  info: string[];
  warn: string[];
} {
  const agents = detectInstalledAgents();
  const where =
    agents.length > 0
      ? agents.map((file) => `${file.label} (${tildePath(file.path)})`).join(', ')
      : 'no coding agent found on this machine yet';
  return {
    info: [
      `Telemetry: on at level ${level}, granted by --yes (not by a question): HAR installs its hooks in ${where}.`,
      'Undo: har telemetry disable (record nothing)   •   har telemetry uninstall (remove the hooks, restore the files)',
    ],
    warn: options.stdinIsTTY
      ? []
      : [
          'No terminal and no --telemetry flag: --yes turned agent telemetry on for this machine. ' +
            'Pass --telemetry off (or a level) to choose explicitly in scripts and CI.',
        ],
  };
}

/**
 * Telemetry consent, asked before anything is installed: HAR writes no hook
 * into an agent's global settings until the user agrees (#641). A
 * `--telemetry` level answers (off declines); `--yes` grants it when nobody
 * answered yet (recorded as `onboard-yes`, and said so) and keeps an earlier
 * answer; a run without a terminal and without the flag records nothing, so
 * no hook is installed.
 */
export async function resolveOnboardTelemetry(
  args: Pick<OnboardArgs, 'yes' | 'telemetry' | 'hqTrajectory'>,
  options: { interactive: boolean; stdinIsTTY?: boolean },
): Promise<OnboardTelemetryChoice> {
  const defaultLevel = defaultTelemetryLevel();
  if (args.telemetry !== undefined) {
    applyTelemetryAnswer({ consent: args.telemetry === 'off' ? 'declined' : 'granted', level: args.telemetry }, 'onboard');
    return { telemetry: args.telemetry, hqTrajectory: args.hqTrajectory };
  }
  const consent = readAgentHookConsent();
  if (args.yes) {
    if (consent.state === 'declined') return { telemetry: 'off', hqTrajectory: args.hqTrajectory };
    const level = defaultLevel === 'off' ? DEFAULT_TELEMETRY_LEVEL : defaultLevel;
    if (consent.state === 'unset') {
      applyTelemetryAnswer({ consent: 'granted', level: defaultLevel === 'off' ? undefined : defaultLevel }, 'onboard-yes');
      const notice = describeYesTelemetryGrant(level, {
        stdinIsTTY: options.stdinIsTTY ?? Boolean(process.stdin.isTTY),
      });
      for (const line of notice.info) info(line);
      for (const line of notice.warn) warn(line);
    }
    return { telemetry: level, hqTrajectory: args.hqTrajectory };
  }
  if (!options.interactive) {
    return { telemetry: consent.state === 'declined' ? 'off' : defaultLevel, hqTrajectory: args.hqTrajectory };
  }
  if (!telemetryConsentPending(consent) && consent.state === 'declined') {
    info('Telemetry: off on this machine (har telemetry enable to turn it on)');
    return { telemetry: 'off', hqTrajectory: args.hqTrajectory };
  }
  process.stderr.write('\n');
  for (const line of telemetryExplanation()) info(line);
  printTelemetryState();
  let granted = consent.state === 'granted' && !telemetryConsentPending(consent);
  if (!granted) {
    granted = await prompter.confirm(
      'telemetry',
      'Let HAR install its telemetry hooks in your agents’ global settings?',
      true,
    );
  }
  if (!granted) {
    applyTelemetryAnswer({ consent: 'declined' }, 'onboard');
    info('Telemetry off: no hook is installed. Turn it on later: har telemetry enable');
    return { telemetry: 'off', hqTrajectory: args.hqTrajectory };
  }
  const level = await prompter.select<TelemetryChoice>(
    'telemetryLevel',
    TELEMETRY_LEVEL_QUESTION,
    telemetryLevelChoices().filter((choice) => choice.value !== 'off'),
    defaultLevel === 'off' ? DEFAULT_TELEMETRY_LEVEL : defaultLevel,
  );
  applyTelemetryAnswer({ consent: 'granted', level }, 'onboard');
  let hqTrajectory = args.hqTrajectory;
  const hqConnection = getActivePortalConnection();
  if (hqConnection && hqTrajectory === undefined && level === 'full') {
    const forward = await prompter.select<'yes' | 'no'>(
      'hqTrajectory',
      hqTrajectoryQuestion(displayPortalTargetLabel(hqConnection)),
      HQ_TRAJECTORY_CHOICES.map((choice) => ({ name: choice.name, value: choice.value ? 'yes' : 'no' })),
      hqConnection.trajectoryForwarding === true ? 'yes' : 'no',
    );
    hqTrajectory = forward === 'yes';
  }
  return { telemetry: level, hqTrajectory };
}

async function promptChoices(
  args: OnboardArgs,
  docker: DockerStatus,
  telemetryChoice: OnboardTelemetryChoice,
): Promise<{
  profile: HarnessProfile;
  telemetry: TelemetryChoice;
  hqTrajectory?: boolean;
  startControl: boolean;
  plugins: PluginId[];
  agentSlotsMax?: number;
}> {
  const flaggedSlots = parseAgentSlotsFlag(args.agentSlots);
  const shouldConfigureSlots = !args.skipInit;
  const { telemetry } = telemetryChoice;

  if (args.yes) {
    return {
      profile: args.profile ?? 'default',
      telemetry,
      hqTrajectory: telemetryChoice.hqTrajectory,
      startControl: args.control ?? defaultStartControl(telemetry, docker),
      plugins: parsePluginsFlag(args.plugins) ?? [],
      agentSlotsMax: shouldConfigureSlots ? flaggedSlots : undefined,
    };
  }

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) {
    if (
      args.telemetry === undefined &&
      args.control === undefined &&
      args.plugins === undefined &&
      args.profile === undefined &&
      args.agentSlots === undefined
    ) {
      throw new Error(
        'Interactive onboarding requires a TTY. Pass --yes or flags (--profile, --telemetry, --control/--no-control, --plugins, --agent-slots).',
      );
    }
    return {
      profile: args.profile ?? 'default',
      telemetry,
      hqTrajectory: telemetryChoice.hqTrajectory,
      startControl: args.control ?? defaultStartControl(telemetry, docker),
      plugins: parsePluginsFlag(args.plugins) ?? [],
      agentSlotsMax: shouldConfigureSlots ? flaggedSlots : undefined,
    };
  }

  const pluginChoices = listPluginChoices();
  const repoPath = path.resolve(args.repo);
  const alreadyPresent = harnessExists(repoPath);
  const needProfile = !alreadyPresent && !args.skipInit && args.profile === undefined;
  const needAgentSlots = shouldConfigureSlots && flaggedSlots === undefined;

  if (needAgentSlots) {
    info(
      'Each parallel slot runs an isolated copy of the stack. The practical limit depends on your machine resources (RAM/CPU) and how expensive the stack is to run (Docker services, databases, frontends, etc.). You can change this later in .har/stages.json.',
    );
  }

  const answers = await inquirer.prompt<{
    profile?: HarnessProfile;
    startControl?: boolean;
    plugins?: PluginId[];
    agentSlotsMax?: number;
  }>([
    {
      type: 'list',
      name: 'profile',
      message: 'Harness profile',
      when: () => needProfile,
      choices: [
        { name: 'default — web / full-stack apps', value: 'default' },
        { name: 'cli — libraries and CLI tools (no PM2)', value: 'cli' },
        { name: 'ios — Xcode / iOS Simulator', value: 'ios' },
      ],
      default: 'default',
    },
    {
      type: 'confirm',
      name: 'startControl',
      message: isDockerUsable(docker)
        ? 'Start Mission Control now?'
        : 'Start Mission Control now? (needs Docker — currently unavailable)',
      when: () => args.control === undefined,
      default: defaultStartControl(telemetry, docker),
    },
    {
      type: 'checkbox',
      name: 'plugins',
      message: 'Optional plugins to install (space to toggle, enter to confirm)',
      when: () => args.plugins === undefined,
      choices: pluginChoices.map((plugin) => ({
        name: plugin.label,
        value: plugin.id,
      })),
    },
    {
      type: 'number',
      name: 'agentSlotsMax',
      message: `How many agents do you want to run in parallel? (${HAR_AGENT_SLOT_MIN}–${HAR_AGENT_SLOT_ONBOARD_MAX})`,
      when: () => needAgentSlots,
      default: (current: { profile?: HarnessProfile }) =>
        resolveDefaultAgentSlotsMax(
          repoPath,
          args.profile ?? current.profile ?? 'default',
          alreadyPresent,
        ),
      validate: (value: number | undefined) => {
        if (
          value === undefined ||
          !Number.isInteger(value) ||
          value < HAR_AGENT_SLOT_MIN ||
          value > HAR_AGENT_SLOT_ONBOARD_MAX
        ) {
          return `Enter an integer from ${HAR_AGENT_SLOT_MIN} to ${HAR_AGENT_SLOT_ONBOARD_MAX}`;
        }
        return true;
      },
    },
  ]);

  const profile = args.profile ?? answers.profile ?? 'default';
  let agentSlotsMax: number | undefined;
  if (shouldConfigureSlots) {
    agentSlotsMax = flaggedSlots ?? answers.agentSlotsMax;
  }

  return {
    profile,
    telemetry,
    hqTrajectory: telemetryChoice.hqTrajectory,
    startControl:
      args.control ?? answers.startControl ?? defaultStartControl(telemetry, docker),
    plugins: parsePluginsFlag(args.plugins) ?? answers.plugins ?? [],
    agentSlotsMax,
  };
}

function printSummary(result: {
  repoPath: string;
  harnessInitialized: boolean;
  harnessAlreadyPresent: boolean;
  telemetry: TelemetryChoice;
  hqTrajectory: boolean | null;
  controlStarted: boolean;
  controlApiUrl: string;
  pluginsApplied: PluginId[];
  adaptationPromptPath: string | null;
  adaptationPromptCopied: boolean;
  agentSlots: { min: number; max: number } | null;
  docker: DockerStatus;
  errorReporting?: boolean;
  gate?: CommitGateState;
  proofs?: ProofState;
  consent: AgentHookConsent;
}): void {
  divider();
  success('Onboarding complete');
  info(`Repository:     ${result.repoPath}`);
  info(
    `Harness:        ${
      result.harnessInitialized
        ? 'scaffolded'
        : result.harnessAlreadyPresent
          ? 'already present'
          : 'skipped'
    }`,
  );
  const level = describeTelemetryLevel(result.telemetry);
  info(`Telemetry level: ${result.telemetry} — ${level.label}: ${level.summary}`);
  info(describeTelemetryLine(result.consent));
  const nowhere = describeTelemetryNowhereLine({
    consent: result.consent,
    level: result.telemetry,
    controlStarted: result.controlStarted,
  });
  if (nowhere) warn(nowhere);
  if (result.gate) info(describeGateLine(result.gate, 'har onboard'));
  if (result.proofs) for (const line of describeProofLines(result.proofs, 'har onboard')) info(line);
  if (result.hqTrajectory !== null) {
    info(
      `HAR HQ:         ${
        result.hqTrajectory && result.telemetry === 'full'
          ? 'this repository: full trajectory'
          : 'this repository: usage and step outline (har hq repos add . --scope full --content raw for the text)'
      }`,
    );
  }
  info(describeErrorReportingLine());
  info(`Docker:         ${describeDockerStatus(result.docker)}`);
  info(
    `Mission Control:${
      result.controlStarted
        ? ` started (${result.controlApiUrl})`
        : ` not started (${result.controlApiUrl})`
    }`,
  );
  info(
    `Plugins:        ${
      result.pluginsApplied.length > 0 ? result.pluginsApplied.join(', ') : 'none'
    }`,
  );
  if (result.agentSlots) {
    info(
      `Agent slots:    ${result.agentSlots.min}–${result.agentSlots.max} parallel (see .har/stages.json)`,
    );
  }
  if (result.adaptationPromptPath) {
    info(`Adapt prompt:   ${result.adaptationPromptPath}`);
    info(
      result.adaptationPromptCopied
        ? 'Clipboard:      copied — paste into your coding agent'
        : 'Clipboard:      open .har/ADAPT-PROMPT.md and paste into your coding agent',
    );
  }
  console.error('');
  console.error('  Next:');
  if (!isDockerUsable(result.docker)) {
    console.error('    Docker:  install / start Docker — required for Mission Control and harness infra');
  }
  console.error('    Adapt:   paste the prompt into your coding agent');
  for (const note of harnessSetupNotes(result.repoPath)) warn(note);
  console.error('    Launch:  har env launch 1');
  console.error('    Verify:  har env verify 1 --full');
  console.error('    Control: har control up   # if you skipped Mission Control');
  console.error('');
}

export async function handleOnboard(argv: OnboardArgs): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  header('har onboard');
  info(`Repository: ${repoPath}`);

  try {
    if (!argv.skipGuide) {
      printOnboardingGuide();
      await pauseForGuide(argv.yes);
    } else {
      info(`Skipped guide (${ONBOARDING_GUIDE_STEPS.length} steps available without --skip-guide)`);
    }

    const docker = detectDockerStatus();
    warnIfDockerUnavailable(docker);

    // Telemetry consent first: nothing below may write an agent's settings without it.
    const telemetryChoice = await resolveOnboardTelemetry(argv, { interactive: prompter.interactive() });
    const choices = await promptChoices(argv, docker, telemetryChoice);
    const errorReporting = await resolveErrorReportingChoice(argv, {
      interactive: prompter.interactive(),
    });
    const onboarding = resolveOnboardingOptions({
      ...argv,
      commitGate:
        argv.commitGate === 'prompt' || argv.commitGate === 'always' || argv.commitGate === 'never'
          ? argv.commitGate
          : undefined,
    });

    const result = await runOnboarding({
      repoPath,
      docker,
      profile: choices.profile,
      telemetry: choices.telemetry,
      hqTrajectory: choices.hqTrajectory,
      startControl: choices.startControl,
      plugins: choices.plugins,
      skipInit: argv.skipInit,
      deferAdaptationPrompt: true,
      autoYes: argv.yes,
      forcePlugins: argv.force,
      agentSlotsMax: choices.agentSlotsMax,
    });

    let gate: CommitGateState | undefined;
    let proofs: ProofState | undefined;
    if (result.harnessInitialized || harnessExists(repoPath)) {
      const features = await runRepoFeatureQuestions({
        repoPath,
        flow: 'onboard',
        yes: argv.yes,
        flags: argv,
        fresh: result.harnessInitialized,
        preferredMode: onboarding.commitGate.mode,
        preferredScope: onboarding.commitGate.scope,
      });
      gate = features.gate;
      proofs = features.proofs;
      await applyAgentIntegrations({
        repoPath,
        mode: result.harnessInitialized ? 'init' : 'maintain',
        autoYes: argv.yes,
        force: argv.force,
        cursorRule: onboarding.cursorRule,
        ...onboarding.agentSkills,
      });
    }

    if (harnessExists(repoPath)) {
      const finalized = await finalizeOnboardingAdaptation({
        repoPath,
        profile: result.profile,
        harnessInitialized: result.harnessInitialized,
        autoYes: argv.yes,
      });
      result.adaptationPromptPath = finalized.path;
      result.adaptationPromptCopied = finalized.copied;
    }

    for (const warning of result.pluginWarnings) {
      warn(warning);
    }

    printSummary({ ...result, errorReporting, gate, proofs, consent: readAgentHookConsent() });
  } catch (err: unknown) {
    return finishWithError(err);
  }
}

export const onboardCommand = {
  command: 'onboard',
  describe:
    'Interactive first-run guide: how HAR works, telemetry, Mission Control, plugins, adapt prompt',
  builder: (yargs: Argv) =>
    yargs
      .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
      .option('yes', {
        alias: 'y',
        type: 'boolean',
        default: false,
        describe:
          'Accept defaults without prompting: telemetry on (current level, else full; an earlier "no" is kept; recorded as granted by --yes, and said so), proofs off, commit gate warn, crash reports on, Mission Control when Docker is available, no plugins',
      })
      .option('profile', {
        type: 'string',
        choices: ['default', 'cli', 'ios'] as const,
        describe: 'Harness profile when scaffolding (default: default)',
      })
      .option('telemetry', {
        type: 'string',
        describe:
          'Telemetry consent and level: full (prompts, replies, tool I/O) · outline (steps, no text) · usage (tokens, cost) · off (no hooks installed). on = full. Older on-no-prompts still works.',
        coerce: coerceTelemetryFlag,
      })
      .option('hq-trajectory', {
        type: 'boolean',
        describe:
          'Forward the full trajectory to the connected HAR HQ org (asked interactively at level full when connected; off by default)',
      })
      .option('control', {
        type: 'boolean',
        describe: 'Start Mission Control — requires Docker (use --no-control to skip)',
      })
      .option('plugins', {
        type: 'string',
        describe:
          'Comma-separated plugins to install (e.g. playwright); --no-plugins to skip; interactive checkbox when omitted',
      })
      .option('error-reporting', {
        type: 'string',
        choices: ['on', 'off'] as const,
        describe: 'Send anonymous crash reports to the HAR maintainers (published builds only)',
      })
      .option('agent-slots', {
        type: 'number',
        describe: `Max parallel agent slots to configure in .har/stages.json (${HAR_AGENT_SLOT_MIN}–${HAR_AGENT_SLOT_ONBOARD_MAX})`,
      })
      .option('skip-guide', {
        type: 'boolean',
        default: false,
        describe: 'Skip the how-HAR-works introduction',
      })
      .option('skip-init', {
        type: 'boolean',
        default: false,
        describe: 'Do not scaffold .har/ even when missing',
      })
      .option('force', {
        type: 'boolean',
        default: false,
        describe: 'Overwrite existing plugin files when installing',
      })
      .option('cursor-rule', {
        type: 'boolean',
        describe:
          'Create .cursor/rules/har-workflow.mdc without prompting (use --no-cursor-rule to skip)',
      })
      .option('agents', {
        type: 'string',
        describe:
          'Scaffold agent skills for these targets (comma-separated: claude,cursor,codex); --no-agents to skip',
      })
      .option('commit-gate', {
        choices: COMMIT_GATE_FLAG_VALUES,
        describe:
          'Commit gate: off, warn or block (asked when omitted; --yes: warn on a new harness). The older prompt / always / never still work',
      })
      .option('proofs', {
        choices: FACTORY_PROOF_MODES,
        describe: 'Factory proofs: off, notes or notes+trailers (asked when omitted; --yes: off)',
      })
      .option('proofs-push', {
        type: 'boolean',
        describe: 'Push factory notes with the repository: har env complete runs har proof sync (--no-proofs-push: local only)',
      })
      .option('gate-mode', {
        choices: ['block', 'warn'] as const,
        describe: 'Policy for commits without a passing full verification',
      })
      .option('gate-scope', {
        choices: ['worktrees', 'all'] as const,
        describe: 'Apply the commit policy to HAR worktrees or every checkout',
      }),
  handler: (argv: OnboardArgs) => handleOnboard(argv),
};
