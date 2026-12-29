import * as path from 'path';
import type { Argv } from 'yargs';
import { finishCommand, finishWithError } from '../finish-command';
import { harnessExists } from '../../harness/parser';
import type { HarnessProfile } from '../../harness/generator';
import { PluginId } from '../../harness/plugins';
import { canonicalPluginId } from '../../harness/plugin-resolve';
import { detectAgentTargets, recordAgentsAnswered, scaffoldedAgents } from '../../harness/agent-skills';
import {
  HAR_AGENT_SLOT_MIN,
  HAR_AGENT_SLOT_ONBOARD_MAX,
  getAgentSlotRange,
} from '../../harness/stages';
import {
  resolveErrorReporting,
  writeErrorReportingPreference,
} from '../../core/error-reporting-config';
import { readAgentHookConsent, recordSkippedAgents, type AgentHookConsent } from '../../core/agent-hook-consent';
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
  runOnboarding,
  describeMissionControlStatus,
  TelemetryChoice,
  type OnboardResult,
} from '../../core/onboarding';
import { displayPortalTargetLabel, getActivePortalConnection } from '../../core/portal-targets';
import { repositoryRoot } from '../../core/destination-scopes';
import { parseKernoOrgUrl, type KernoOrgTarget } from '../../core/kerno-org-url';
import {
  TELEMETRY_LEVELS,
  currentTelemetryLevelOrDefault,
  describeTelemetryLevel,
  hasTelemetryPreference,
  parseTelemetryLevel,
  readTelemetryPreference,
} from '../../core/telemetry-config';
import chalk from 'chalk';
import { emit, info, success, warn } from '../../utils/logging';
import { reportIgnoredHarnessPaths } from '../ignored-harness';
import { motionAllowed, railArrow, railColor, showBanner } from '../onboarding-rail';
import type { AgentSkillTarget } from '../../harness/schema';
import { harnessSetupNotes } from '../../core/worktree-untracked';
import {
  applyRepoFeatureAnswers,
  applyTelemetryAnswer,
  COMMIT_GATE_FLAG_VALUES,
  ERROR_REPORTING_DOCS_URL,
  ERROR_REPORTING_EXPLANATION,
  describeErrorReportingSummaryLine,
  describeGateLine,
  describeProofLines,
  describeTelemetryLine,
  describeTelemetryNowhereLine,
  describeTelemetryNowhereTodo,
  errorReportingQuestionOpen,
  describeHqWithoutRemote,
  hasUrlRemote,
  prompter,
  say,
  type CommitGateFlag,
} from '../feature-questions';
import {
  KERNO_NEEDS_TELEMETRY,
  ONBOARDING_DEFAULT_TELEMETRY_LEVEL,
  StepScreen,
  agentLabel,
  stepAgents,
  stepGateAndProofs,
  stepRepository,
  stepTelemetry,
  stepWelcome,
  resolveOnboardingPlugins,
  type OnboardingStep,
} from '../onboarding-steps';
import type { CommitGateState, ProofState } from '../../core/feature-choices';
import { applyAgentIntegrations, resolveOnboardingOptions } from './env';
import { HarUsageError } from '../../core/expected-errors';

interface OnboardArgs {
  repo: string;
  yes: boolean;
  profile?: HarnessProfile;
  telemetry?: TelemetryChoice;
  /** Forward the full trajectory to the connected Kerno org. */
  kernoTrajectory?: boolean;
  /** Deprecated 2.x name of {@link kernoTrajectory}. */
  hqTrajectory?: boolean;
  /** `--kerno <portal>/<orgId>`: onboarding started from the Kerno portal; send this repository there. */
  kerno?: string;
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
  const selected = raw.split(',').map((value) => canonicalPluginId(value.trim())).filter(Boolean);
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
  return hasTelemetryPreference() ? readTelemetryPreference().level : ONBOARDING_DEFAULT_TELEMETRY_LEVEL;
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

function parseOnboardCommitGate(flag: CommitGateFlag | undefined): 'prompt' | 'always' | 'never' | undefined {
  return flag === 'prompt' || flag === 'always' || flag === 'never' ? flag : undefined;
}

/**
 * `har onboard`: seven steps, one screen each — welcome, this repository,
 * your agents, telemetry, commit gate and proofs, apply, crash reports — then
 * the hand-off. Steps 1–5 only ask: every write happens in step 6 (the Kerno
 * browser sign-in, when chosen in step 4, is the one exception), and the
 * crash-report question comes last, on its own.
 */
/** Said (stderr) when the 2.x `--hq-trajectory` is used: it still works, for now. */
export const HQ_TRAJECTORY_DEPRECATION = '--hq-trajectory is deprecated — HAR HQ is now Kerno: use --kerno-trajectory';

/** `--kerno-trajectory`, else the 2.x `--hq-trajectory` (with a deprecation warning). */
export function kernoTrajectoryFlag(argv: Pick<OnboardArgs, 'kernoTrajectory' | 'hqTrajectory'>): boolean | undefined {
  if (argv.hqTrajectory !== undefined) warn(HQ_TRAJECTORY_DEPRECATION);
  return argv.kernoTrajectory ?? argv.hqTrajectory;
}

/**
 * `--kerno <url>`, checked before step 1 so the portal that sent the user here
 * never waits on a run that cannot finish: the URL parses, telemetry will not be
 * off (Kerno receives agent sessions), and the repository is a git checkout.
 * A repository without a URL remote goes on, with the warning said now.
 */
export function checkKernoPreconditions(
  argv: Pick<OnboardArgs, 'kerno' | 'telemetry' | 'yes'>,
  options: { repoPath: string; interactive: boolean },
): KernoOrgTarget | undefined {
  if (argv.kerno === undefined) return undefined;
  const target = parseKernoOrgUrl(String(argv.kerno));
  const declined = readAgentHookConsent().state === 'declined';
  if (argv.telemetry === 'off' || (argv.telemetry === undefined && (argv.yes || !options.interactive) && declined)) {
    throw new HarUsageError(KERNO_NEEDS_TELEMETRY);
  }
  if (!repositoryRoot(options.repoPath)) {
    throw new HarUsageError(
      `--kerno: ${options.repoPath} is not inside a git repository, and Kerno receives a repository by its git checkout. Run har onboard in the repository (or pass --repo <path>), or git init first.`,
    );
  }
  if (!hasUrlRemote(options.repoPath)) {
    const scope = argv.telemetry ?? currentTelemetryLevelOrDefault();
    warn(describeHqWithoutRemote({ scope, repoPath: options.repoPath }));
  }
  return target;
}

export async function handleOnboard(argv: OnboardArgs): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  const interactive = !argv.yes && prompter.interactive();
  // At a terminal the steps are drawn as a git graph (onboarding-rail.ts); otherwise plain lines.
  const motion = interactive && motionAllowed();
  if (interactive) {
    await showBanner(motion);
    console.error(`  ${railColor.muted(`har onboard — ${repoPath}`)}`);
  } else {
    console.error('');
    console.error(`har onboard — ${repoPath}`);
  }
  let screen: StepScreen | undefined;

  try {
    if (
      !argv.yes &&
      !interactive &&
      argv.telemetry === undefined &&
      argv.control === undefined &&
      argv.plugins === undefined &&
      argv.profile === undefined &&
      argv.agentSlots === undefined &&
      argv.kerno === undefined
    ) {
      throw new HarUsageError(
        'Interactive onboarding requires a TTY. Pass --yes or flags (--profile, --telemetry, --control/--no-control, --kerno, --plugins, --agent-slots).',
      );
    }
    const kerno = checkKernoPreconditions(argv, { repoPath, interactive });
    const onboarding = resolveOnboardingOptions({ ...argv, commitGate: parseOnboardCommitGate(argv.commitGate) });
    const harnessPresent = harnessExists(repoPath);
    const willHaveHarness = harnessPresent || !argv.skipInit;
    const agentsAsked =
      interactive && onboarding.agentSkills.enabled !== false && typeof onboarding.agentSkills.agents !== 'string';
    const crashAsked = errorReportingQuestionOpen({ yes: argv.yes, flag: argv.errorReporting });
    const steps: OnboardingStep[] = [
      ...(argv.skipGuide ? [] : (['welcome'] as const)),
      ...(interactive ? (['repository'] as const) : []),
      ...(agentsAsked ? (['agents'] as const) : []),
      ...(interactive ? (['telemetry'] as const) : []),
      ...(interactive && willHaveHarness ? (['gate'] as const) : []),
      'apply',
      ...(crashAsked ? (['crashReports'] as const) : []),
    ];
    screen = new StepScreen(steps, interactive, { rail: true, motion });

    const docker = detectDockerStatus();
    warnIfDockerUnavailable(docker);

    // 1. Welcome
    if (!argv.skipGuide) {
      await stepWelcome(screen, { interactive });
      await screen.end('welcome', 'slots · verify · commit gate · proofs · Mission Control');
    }

    // 2. This repository
    const flaggedPlugins = parsePluginsFlag(argv.plugins);
    const flaggedSlots = parseAgentSlotsFlag(argv.agentSlots);
    const repository = interactive
      ? await stepRepository(screen, {
          repoPath,
          harnessPresent,
          skipInit: argv.skipInit,
          flags: {
            ...(argv.profile ? { profile: argv.profile } : {}),
            ...(flaggedSlots !== undefined ? { agentSlots: flaggedSlots } : {}),
            ...(flaggedPlugins ? { plugins: flaggedPlugins } : {}),
          },
          willHaveHarness,
          defaultSlots: (profile) => resolveDefaultAgentSlotsMax(repoPath, profile, harnessPresent),
        })
      : {
          profile: argv.profile ?? 'default',
          ...(!argv.skipInit && flaggedSlots !== undefined ? { agentSlotsMax: flaggedSlots } : {}),
          ...resolveOnboardingPlugins(repoPath, { flagged: flaggedPlugins, willHaveHarness }),
        };
    await screen.end('repository', summarizeRepository(repository));

    // 3. Your agents
    const agents = await stepAgents(screen, { ask: agentsAsked, flags: onboarding.agentSkills });
    await screen.end(
      'agents',
      agents.enabled === false || !agents.agents ? 'no agents set up' : agents.agents.split(',').map((agent) => agentLabel(agent as AgentSkillTarget)).join(', '),
    );

    // 4. Telemetry
    const telemetry = await stepTelemetry(screen, {
      repoPath,
      interactive,
      docker,
      hookAgents: agents.hookAgents,
      flags: {
        yes: argv.yes,
        telemetry: argv.telemetry,
        control: argv.control,
        hqTrajectory: kernoTrajectoryFlag(argv),
        ...(kerno ? { kerno } : {}),
      },
      defaultStartControl,
    });
    await screen.end('telemetry', summarizeTelemetry(telemetry));

    // 5. Commit gate and proofs
    const featureOptions = {
      repoPath,
      flow: 'onboard' as const,
      yes: argv.yes,
      flags: argv,
      fresh: !harnessPresent,
      preferredMode: onboarding.commitGate.mode,
      preferredScope: onboarding.commitGate.scope,
      hqChosen: Boolean(telemetry.hqScope),
    };
    const features = willHaveHarness
      ? await stepGateAndProofs(screen, { ...featureOptions, show: interactive })
      : undefined;
    if (features) {
      await screen.end(
        'gate',
        [
          features.gate ? `gate ${features.gate}` : 'gate as chosen earlier',
          features.proofs ? `proofs ${features.proofs}` : 'proofs as chosen earlier',
        ]
          .join(' · ')
          .concat(
            features.proofsPush || features.proofsHq
              ? ` → ${['notes', ...(features.proofsPush ? ['origin'] : []), ...(features.proofsHq ? ['Kerno'] : [])].join(', ')}`
              : '',
          ),
      );
    }

    // 6. Apply: every write, in dependency order.
    screen.begin('apply', interactive ? ['Writing your answers. Nothing was changed before this step.'] : []);
    let gate: CommitGateState | undefined;
    let gateHooksNotInstalled: string | undefined;
    let proofs: ProofState | undefined;
    let integrations: Awaited<ReturnType<typeof applyAgentIntegrations>> | undefined;
    const result = await runOnboarding({
      repoPath,
      docker,
      profile: repository.profile,
      telemetry: telemetry.level,
      hqTrajectory: telemetry.hqTrajectory,
      ...(telemetry.hqScope ? { hqScope: telemetry.hqScope } : {}),
      startControl: telemetry.startControl,
      plugins: repository.plugins,
      detectedPlugins: repository.detectedPlugins,
      skipInit: argv.skipInit,
      deferAdaptationPrompt: true,
      autoYes: argv.yes,
      forcePlugins: argv.force,
      agentSlotsMax: repository.agentSlotsMax,
      afterScaffold: async () => {
        if (harnessExists(repoPath)) {
          if (features) {
            const applied = applyRepoFeatureAnswers(featureOptions, features);
            gate = applied.gate;
            gateHooksNotInstalled = applied.gateHooksNotInstalled;
            proofs = applied.proofs;
          }
          integrations = await applyAgentIntegrations({
            repoPath,
            mode: harnessPresent ? 'maintain' : 'init',
            autoYes: argv.yes,
            force: argv.force,
            cursorRule: onboarding.cursorRule,
            ...(agents.enabled === false
              ? { enabled: false }
              : { agents: agents.agents ?? detectAgentTargets(repoPath).join(',') }),
            // No skills question: refresh only the HAR skills already installed (`har agents install` adds them).
            skills: scaffoldedAgents(repoPath),
            quiet: true,
          });
          describeIntegrations(integrations);
          // Step 3 answered the agents question for this repository: maintain does not ask it again.
          recordAgentsAnswered(repoPath, [...agents.hookAgents, ...agents.skipHookAgents]);
        }
        // Consent before the hooks: nothing writes an agent's settings without it.
        if (telemetry.record) {
          applyTelemetryAnswer(
            {
              consent: telemetry.record.consent,
              ...(telemetry.record.level ? { level: telemetry.record.level } : {}),
              // A choice made in step 3 replaces the earlier exclusion; else it stands.
              ...(agents.chosen ? { skipAgents: agents.skipHookAgents } : {}),
            },
            telemetry.record.origin,
          );
        } else if (agents.chosen) {
          recordSkippedAgents(agents.skipHookAgents);
        }
        if (telemetry.yesGrant) {
          const notice = describeYesTelemetryGrant(telemetry.level, { stdinIsTTY: Boolean(process.stdin.isTTY) });
          for (const line of notice.info) info(line);
          for (const line of notice.warn) warn(line);
        }
      },
    });
    for (const warning of result.pluginWarnings) warn(warning);
    await screen.end(
      'apply',
      [
        result.harnessInitialized ? `.har/ scaffolded (${result.profile})` : result.harnessAlreadyPresent ? '.har/ kept' : 'no harness',
        ...(result.pluginsApplied.length > 0 ? [`plugins: ${result.pluginsApplied.join(', ')}`] : []),
        ...(result.controlPresence === 'started' ? ['Mission Control running'] : []),
        ...(result.controlPresence === 'already-running' ? ['Mission Control already running'] : []),
      ].join(' · '),
    );

    // 7. Help us improve HAR — last, and apart from telemetry.
    const stepScreen = screen;
    const crashReports = await resolveErrorReportingChoice(argv, {
      interactive,
      ask: async (current) => {
        stepScreen.begin('crashReports', ERROR_REPORTING_EXPLANATION);
        say(`More: ${ERROR_REPORTING_DOCS_URL}`);
        return prompter.confirm('errorReporting', 'Send crash reports to the HAR maintainers?', current);
      },
    });
    await screen.end('crashReports', crashReports ? 'crash reports on' : 'crash reports off');

    // Hand-off: the prompt goes to a file (one line here), then the choices and the next steps.
    emit('');
    if (harnessExists(repoPath)) {
      const finalized = await finalizeOnboardingAdaptation({
        repoPath,
        profile: result.profile,
        harnessInitialized: result.harnessInitialized,
        autoYes: argv.yes,
        print: false,
      });
      result.adaptationPromptPath = finalized.path;
      result.adaptationPromptCopied = finalized.copied;
    }
    printHandOff({
      result,
      gate,
      ...(gateHooksNotInstalled ? { gateHooksNotInstalled } : {}),
      proofs,
      integrations,
      agents: agents.hookAgents,
      skippedHookAgents: agents.skipHookAgents,
      consent: readAgentHookConsent(),
      screen,
    });
    if (reportIgnoredHarnessPaths(result.repoPath)) return finishCommand(1);
  } catch (err: unknown) {
    return finishWithError(err);
  } finally {
    screen?.finish();
  }
}

/** Step 2's answers in one line, for the commit the step closes into. */
function summarizeRepository(repository: {
  profile: HarnessProfile;
  agentSlotsMax?: number;
  plugins: PluginId[];
  detectedPlugins: ReadonlyArray<{ id: string }>;
}): string {
  const plugins = repository.plugins.length > 0 ? repository.plugins : repository.detectedPlugins.map((plugin) => plugin.id);
  return [
    `profile ${repository.profile}`,
    ...(repository.agentSlotsMax !== undefined ? [`${repository.agentSlotsMax} slot${repository.agentSlotsMax === 1 ? '' : 's'}`] : []),
    `plugins: ${plugins.length > 0 ? plugins.join(', ') : 'none'}`,
  ].join(' · ');
}

/** Step 4's answers in one line: how much is recorded, and where it goes. */
function summarizeTelemetry(telemetry: { level: TelemetryChoice; startControl: boolean; hqScope?: string }): string {
  if (telemetry.level === 'off') return 'not recorded';
  const where = [...(telemetry.startControl ? ['Mission Control'] : []), ...(telemetry.hqScope ? ['Kerno'] : [])];
  return `${describeTelemetryLevel(telemetry.level).label} → ${where.length > 0 ? where.join(' + ') : 'nowhere yet'}`;
}

function describeIntegrations(integrations: Awaited<ReturnType<typeof applyAgentIntegrations>>): void {
  if (integrations.agentsMd === 'created') success('AGENTS.md: created with the HAR workflow');
  else if (integrations.agentsMd === 'updated' || integrations.agentsMd === 'appended') success('AGENTS.md: HAR section refreshed');
  if (integrations.cursorRule) success('Cursor rule: .cursor/rules/har-workflow.mdc');
  if (integrations.skills.length > 0) {
    success(
      `HAR skills: ${integrations.skills.map(agentLabel).join(', ')} (/setup-har, /har-wt, /har-maintain, /factory-line)`,
    );
  }
}

const pad = (label: string) => `${label}:`.padEnd(15) + (label.length >= 14 ? ' ' : '');

function printHandOff(input: {
  result: OnboardResult;
  gate?: CommitGateState;
  /** Why the gate's hooks were not installed (refused, or the install failed). */
  gateHooksNotInstalled?: string;
  proofs?: ProofState;
  integrations?: Awaited<ReturnType<typeof applyAgentIntegrations>>;
  agents: readonly string[];
  skippedHookAgents: readonly string[];
  consent: AgentHookConsent;
  screen?: StepScreen;
}): void {
  const { result } = input;
  emit('');
  success('Onboarding complete. Your choices, and the command that changes each:');
  say(
    `  ${pad('Harness')}${
      result.harnessInitialized ? `scaffolded (profile ${result.profile})` : result.harnessAlreadyPresent ? 'already present' : 'skipped'
    }${result.agentSlots ? `, ${result.agentSlots.min}–${result.agentSlots.max} slots` : ''}, plugins: ${
      result.pluginsApplied.length > 0 ? result.pluginsApplied.join(', ') : 'none'
    } (change: .har/stages.json, har env add-plugin <id>)`,
  );
  if (input.integrations) {
    const skills = input.integrations.skills;
    say(
      `  ${pad('Skills')}${skills.length > 0 ? skills.map(agentLabel).join(', ') : 'none'} (change: har agents install|remove --agents claude,codex,cursor)`,
    );
  }
  const level = describeTelemetryLevel(result.telemetry);
  say(`  ${describeTelemetryLine(input.consent)}`);
  if (result.telemetry !== 'off' && input.consent.state === 'granted') {
    say(`  ${pad('Level')}${level.label} — ${level.summary} (change: har telemetry enable --level full|outline|usage)`);
    if (input.skippedHookAgents.length > 0) {
      say(
        `  ${pad('Agent hooks')}not in ${input.skippedHookAgents.join(', ')} (not chosen; hook: har telemetry enable --agents ${input.skippedHookAgents.join(',')})`,
      );
    }
  }
  say(
    `  ${pad('Mission Control')}${describeMissionControlStatus(result.controlPresence, result.controlApiUrl)} (change: har control up | down)`,
  );
  const connection = getActivePortalConnection();
  if (result.hqScope && connection) {
    say(
      `  ${pad('Kerno')}${displayPortalTargetLabel(connection)}: this repository at scope ${result.hqScope} — ${
        hasUrlRemote(result.repoPath) ? 'agent telemetry, runs and proofs' : 'runs and proofs'
      } (change: har kerno repos add . --scope …; stop: har kerno repos remove .)`,
    );
  } else if (result.hqTrajectory !== null) {
    say(
      `  ${pad('Kerno')}${
        result.hqTrajectory && result.telemetry === 'full'
          ? 'this repository: full trajectory'
          : 'this repository: usage and step outline'
      } (change: har kerno repos add . --scope …)`,
    );
  }
  const nowhere = describeTelemetryNowhereLine({
    consent: input.consent,
    level: result.telemetry,
    controlStarted: result.controlPresence !== 'not-started',
    repoPath: result.repoPath,
  });
  if (nowhere) warn(nowhere);
  if (input.gate) say(`  ${describeGateLine(input.gate, 'har env maintain', input.gateHooksNotInstalled)}`);
  if (input.proofs) for (const line of describeProofLines(input.proofs, 'har env maintain')) say(`  ${line}`);
  say(`  ${describeErrorReportingSummaryLine()}`);
  if (!isDockerUsable(result.docker)) say(`  ${pad('Docker')}${describeDockerStatus(result.docker)}`);

  // On the rail, the graph ends in an arrow pointing at the next steps.
  const rail = Boolean(input.screen?.rail);
  input.screen?.finish();
  console.error(rail ? `  ${railColor.moss('│')}` : '');
  console.error(rail ? `${railArrow()} ${chalk.bold('Next:')}` : 'Next:');
  let n = 0;
  const next = (line: string) => console.error(`${rail ? '       ' : '  '}${++n}. ${line}`);
  if (!isDockerUsable(result.docker)) next('Install or start Docker: Mission Control and the harness services need it');
  const notes = harnessSetupNotes(result.repoPath);
  const commitNote = notes.find((note) => note.startsWith('Commit .har/'));
  if (commitNote) next('Commit the harness: git add .har AGENTS.md .gitignore && git commit -m "Add HAR harness" (a slot starts from HEAD; this setup commit has proof level none until a full verify of the same tree adds a note)');
  if (result.adaptationPromptPath) {
    next(
      `Adapt it to this repository with your coding agent: ${
        result.adaptationPromptCopied ? 'the prompt is on your clipboard (and in' : 'paste the prompt in'
      } .har/ADAPT-PROMPT.md${result.adaptationPromptCopied ? ')' : ''}`,
    );
  }
  next('Launch a slot: har env launch 1');
  next('Verify it: har env verify 1 --full');
  const tracesTodo = describeTelemetryNowhereTodo({
    consent: input.consent,
    level: result.telemetry,
    controlStarted: result.controlPresence !== 'not-started',
    repoPath: result.repoPath,
  });
  if (tracesTodo) next(tracesTodo);
  for (const note of notes) if (note !== commitNote) warn(note);
  console.error('');
}
export const onboardCommand = {
  command: 'onboard',
  describe:
    'Set HAR up in a repository, in seven steps: welcome, this repository, your agents, telemetry, commit gate and proofs, apply, crash reports',
  builder: (yargs: Argv) =>
    yargs
      .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
      .option('yes', {
        alias: 'y',
        type: 'boolean',
        default: false,
        describe:
          'Accept defaults without prompting: telemetry on (current level, else outline; an earlier "no" is kept; recorded as granted by --yes, and said so), the detected agents set up through AGENTS.md (no HAR skills), proofs off, commit gate warn, crash reports on, Mission Control when Docker is available, plugins for the verification tools the repository already uses',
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
        hidden: true,
        describe: 'Deprecated 2.x name of --kerno-trajectory',
      })
      .option('kerno-trajectory', {
        type: 'boolean',
        describe:
          'Send this repository to the connected Kerno org with its full trajectory (--no-kerno-trajectory: usage and outline). Interactively, step 4 offers Kerno at the chosen level instead',
      })
      .option('kerno', {
        type: 'string',
        describe:
          'Onboarding started from the Kerno portal: send this repository to that org, the URL the portal shows (https://portal.kerno.io/<orgId>; a bare portal URL: any org). Step 4 does not ask about Kerno; it reuses the current connection when it is that org, else signs in in the browser (also with --yes). Needs a git repository and telemetry above off',
      })
      .option('control', {
        type: 'boolean',
        describe:
          'Start Mission Control, the local dashboard on this machine — requires Docker. --no-control skips it (no server, this repository is not added); interactively, step 4 then offers the hosted Kerno portal instead (with --kerno: that portal, not asked)',
      })
      .option('plugins', {
        type: 'string',
        describe:
          'Comma-separated plugins to install with their full scaffold (e.g. playwright), instead of detecting them; --no-plugins to add none. When omitted, plugins for the tools the repository already uses are added',
      })
      .option('error-reporting', {
        type: 'string',
        choices: ['on', 'off'] as const,
        describe: 'Send crash reports to the HAR maintainers (published builds only; asked last when omitted)',
      })
      .option('agent-slots', {
        type: 'number',
        describe: `Max parallel agent slots to configure in .har/stages.json (${HAR_AGENT_SLOT_MIN}–${HAR_AGENT_SLOT_ONBOARD_MAX})`,
      })
      .option('skip-guide', {
        type: 'boolean',
        default: false,
        describe: 'Skip step 1, the welcome screen',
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
          'Agents to set up for this repository (comma-separated: claude,cursor,codex); --no-agents to skip. HAR skills are not installed: run har agents install',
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
        describe: 'Push factory notes with the repository when a branch is pushed (pre-push hook; --no-proofs-push: local only)',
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
