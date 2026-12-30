import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import { readAgentHookConsent, describeAgentHookConsent } from '../core/agent-hook-consent';
import { detectInstalledAgents, tildePath, type AgentSettingsAgent } from '../core/agent-settings';
import { detectDockerStatus, isDockerUsable, describeDockerStatus, type DockerStatus } from '../core/docker-status';
import { hqConnectionForRepository, isRepositorySentToHq } from '../core/hq-repositories';
import { readHeadCommit } from '../core/git-head';
import { HAR_DOCS_URL, ONBOARDING_WELCOME_LINES } from '../core/onboarding';
import { HarUsageError } from '../core/expected-errors';
import { describeKernoOrgTarget, kernoConnectionMatches, type KernoOrgTarget } from '../core/kerno-org-url';
import { getHarPackageVersion } from '../core/package-version';
import {
  displayPortalTargetLabel,
  getActivePortalConnection,
  getPortalConnection,
  listPortalConnections,
  portalConnectionKey,
  touchPortalConnection,
  type PortalTargetRecord,
} from '../core/portal-targets';
import {
  DEFAULT_TELEMETRY_LEVEL,
  currentTelemetryLevelOrDefault,
  getTelemetryLevel,
  hasTelemetryPreference,
  preferredTelemetryLevel,
  readTelemetryPreference,
  type TelemetryLevel,
} from '../core/telemetry-config';
import { telemetryHasDestination } from '../core/telemetry-route';
import type { HarnessProfile } from '../harness/generator';
import { AGENT_SKILL_TARGETS, scaffoldedAgents } from '../harness/agent-skills';
import { readManifest } from '../harness/manifest';
import { describeDetectReasons, detectPlugins, type DetectedPlugin } from '../harness/plugin-detect';
import { PluginId } from '../harness/plugins';
import type { AgentSkillTarget } from '../harness/schema';
import { HAR_AGENT_SLOT_MIN, HAR_AGENT_SLOT_ONBOARD_MAX } from '../harness/stages';
import { getVerifyStageIds } from '../harness/verify-line';
import { divider, setLinePrefix, warn } from '../utils/logging';
import { signInToHq } from './commands/kerno';
import {
  askRepoFeatureQuestions,
  describeHqWithoutRemote,
  hasUrlRemote,
  parseTelemetryFlag,
  prompter,
  say,
  TELEMETRY_DOCS_URL,
  TELEMETRY_NOWHERE_TEXT,
  telemetryConsentPending,
  type RepoFeatureAnswers,
  type RepoFeatureOptions,
} from './feature-questions';
import {
  closeNode,
  proofPreviewLines,
  showProofRoute,
  railColor,
  railGutter,
  railHeader,
  showSlotFork,
  showTelemetryLevelPreview,
  showTelemetryRoute,
  type RouteDestination,
} from './onboarding-rail';
import { telemetryLevelChoices } from './telemetry-prompts';

/**
 * The steps of `har onboard`, one screen each, shared with `har env maintain`
 * (which skips the ones already answered). Each step explains itself in at
 * most three lines, shows the current state, asks, and links the docs. No
 * step writes anything: the answers are applied together in the Apply step,
 * except the Kerno browser sign-in, which happens when it is chosen.
 */

export const ONBOARDING_STEP_TITLES = {
  welcome: 'Welcome to HAR',
  repository: 'This repository',
  agents: 'Your agents',
  telemetry: 'Telemetry, a feature for you',
  gate: 'Commit gate and proofs',
  apply: 'Apply',
  crashReports: 'Help us improve HAR',
} as const;
export type OnboardingStep = keyof typeof ONBOARDING_STEP_TITLES;

/** The level onboarding offers when this machine has none yet: the default everywhere (Outline). */
export const ONBOARDING_DEFAULT_TELEMETRY_LEVEL: TelemetryLevel = DEFAULT_TELEMETRY_LEVEL;

/**
 * Step headers. Plain: a blank line and a rule, then `Step n of N — <title>`.
 * On the rail (`har onboard` at a terminal): the step opens a node, its lines
 * run behind a `│` margin, and `end` closes it into a commit with a summary of
 * the answers. Without a terminal (`--yes`, CI) steps are not numbered:
 * nothing is asked.
 */
export class StepScreen {
  private shown = 0;
  private open: OnboardingStep | undefined;
  private opened = 0;
  readonly rail: boolean;
  readonly motion: boolean;

  constructor(
    private readonly steps: readonly OnboardingStep[],
    private readonly numbered: boolean,
    options: { rail?: boolean; motion?: boolean } = {},
  ) {
    this.rail = Boolean(options.rail && numbered);
    this.motion = this.rail && Boolean(options.motion);
  }

  get total(): number {
    return this.steps.length;
  }

  includes(step: OnboardingStep): boolean {
    return this.steps.includes(step);
  }

  begin(step: OnboardingStep, why: readonly string[] = []): void {
    const index = this.steps.indexOf(step);
    this.shown = index >= 0 ? index + 1 : this.shown + 1;
    const title = ONBOARDING_STEP_TITLES[step];
    const label = this.numbered ? `Step ${this.shown} of ${this.total} — ${title}` : title;
    this.open = step;
    if (this.rail) {
      setLinePrefix('');
      console.error(this.opened++ === 0 ? '' : `  ${railColor.moss('│')}`);
      console.error(railHeader(label, { index: this.shown - 1, total: this.total }));
      setLinePrefix(railGutter());
      say('');
      say(why);
      return;
    }
    console.error('');
    divider();
    console.error(chalk.bold(label));
    say(why);
  }

  /** Close the open step into a commit: its node fills, then `summary`. No-op unless `step` is open. */
  async end(step: OnboardingStep, summary: string): Promise<void> {
    if (!this.rail || this.open !== step) return;
    this.open = undefined;
    say('');
    setLinePrefix('');
    await closeNode(summary, this.motion);
    // Lines between steps stay on the rail.
    setLinePrefix(railGutter());
  }

  /** Leave the rail: later lines get no margin. Safe to call more than once. */
  finish(): void {
    this.open = undefined;
    if (this.rail) setLinePrefix('');
  }
}

// ---------------------------------------------------------------------------
// Step 1 — Welcome
// ---------------------------------------------------------------------------

export async function stepWelcome(screen: StepScreen, options: { interactive: boolean }): Promise<void> {
  screen.begin('welcome');
  say(ONBOARDING_WELCOME_LINES);
  if (options.interactive) await prompter.pause('continue', 'Press Enter to continue');
}

// ---------------------------------------------------------------------------
// Step 2 — This repository
// ---------------------------------------------------------------------------

export interface RepositoryAnswers {
  profile: HarnessProfile;
  agentSlotsMax?: number;
  /** Named with `--plugins`: installed with their full scaffold. */
  plugins: PluginId[];
  /** Tools this repository already uses (#661): their plugins join the verify pipeline. */
  detectedPlugins: DetectedPlugin[];
}

/**
 * The plugins onboarding adds (#661). `--plugins a,b` names them and
 * `--no-plugins` adds none; otherwise each plugin's own `detect` rule decides,
 * from the repository's files. Nothing is asked.
 */
export function resolveOnboardingPlugins(
  repoPath: string,
  options: { flagged?: PluginId[]; willHaveHarness: boolean },
): Pick<RepositoryAnswers, 'plugins' | 'detectedPlugins'> {
  if (options.flagged !== undefined) return { plugins: options.flagged, detectedPlugins: [] };
  if (!options.willHaveHarness) return { plugins: [], detectedPlugins: [] };
  return { plugins: [], detectedPlugins: detectPlugins(repoPath) };
}

/** The lines step 2 shows for the plugins it will add. */
export function describeOnboardingPlugins(answers: Pick<RepositoryAnswers, 'plugins' | 'detectedPlugins'>): string[] {
  const later = 'Add others later: har env add-plugin <id> (list: har env add-plugin --list)';
  if (answers.plugins.length > 0) {
    return [`Verify plugins (from --plugins): ${answers.plugins.join(', ')}`, later];
  }
  if (answers.detectedPlugins.length === 0) {
    return ['Verify plugins: no supported verification tool found in this repository.', later];
  }
  const width = Math.max(...answers.detectedPlugins.map((plugin) => plugin.id.length));
  return [
    'Verification tools found in this repository; their stages join the verify pipeline:',
    ...answers.detectedPlugins.map(
      (plugin) => `  ${plugin.id.padEnd(width)}  → ${plugin.stageIds.join(', ')}  (found: ${describeDetectReasons(plugin.reasons)})`,
    ),
    'Your own config and tests are kept: HAR only adds the stage under .har/.',
    later,
  ];
}

/** A profile the repository's own files suggest: an Xcode project is ios. Else undefined. */
export function detectHarnessProfile(repoPath: string): { profile: HarnessProfile; reason: string } | undefined {
  let entries: string[];
  try {
    entries = fs.readdirSync(repoPath);
  } catch {
    return undefined;
  }
  const xcode = entries.find((name) => name.endsWith('.xcodeproj') || name.endsWith('.xcworkspace'));
  if (xcode) return { profile: 'ios', reason: `${xcode} found` };
  if (entries.includes('Package.swift') && !entries.includes('package.json'))
    return { profile: 'ios', reason: 'Package.swift found' };
  return undefined;
}

const PROFILE_CHOICES: ReadonlyArray<{ name: string; value: HarnessProfile }> = [
  { name: 'default — web / full-stack apps', value: 'default' },
  { name: 'cli — libraries and CLI tools (no PM2)', value: 'cli' },
  { name: 'ios — Xcode / iOS Simulator', value: 'ios' },
];

export async function stepRepository(
  screen: StepScreen,
  options: {
    repoPath: string;
    harnessPresent: boolean;
    skipInit: boolean;
    flags: {
      profile?: HarnessProfile;
      agentSlots?: number;
      plugins?: PluginId[];
    };
    willHaveHarness: boolean;
    defaultSlots: (profile: HarnessProfile) => number;
  },
): Promise<RepositoryAnswers> {
  const { flags } = options;
  screen.begin('repository', [
    'How HAR runs this repository: the harness profile it scaffolds, how many agents can work in parallel,',
    'and the verify stages for the tools it already uses.',
  ]);
  let profile = flags.profile ?? 'default';
  if (options.harnessPresent) {
    say('Harness: already in .har/ — kept as it is.');
  } else if (!options.skipInit && flags.profile === undefined) {
    const detected = detectHarnessProfile(options.repoPath);
    profile = await prompter.select<HarnessProfile>(
      'profile',
      `Harness profile${detected ? ` (detected: ${detected.profile}, ${detected.reason})` : ''}`,
      PROFILE_CHOICES,
      detected?.profile ?? 'default',
    );
  }

  let agentSlotsMax = flags.agentSlots;
  if (!options.skipInit && agentSlotsMax === undefined) {
    say([
      'Each slot runs its own copy of your stack: the limit is your machine (RAM, CPU) and how heavy the stack is.',
      'Change it later in .har/stages.json.',
    ]);
    agentSlotsMax = await prompter.number(
      'agentSlotsMax',
      `How many agents in parallel? (${HAR_AGENT_SLOT_MIN}–${HAR_AGENT_SLOT_ONBOARD_MAX})`,
      options.defaultSlots(profile),
      (value) =>
        value !== undefined &&
        Number.isInteger(value) &&
        value >= HAR_AGENT_SLOT_MIN &&
        value <= HAR_AGENT_SLOT_ONBOARD_MAX
          ? true
          : `Enter an integer from ${HAR_AGENT_SLOT_MIN} to ${HAR_AGENT_SLOT_ONBOARD_MAX}`,
    );
    if (screen.rail) await showSlotFork(agentSlotsMax, screen.motion);
  }

  const plugins = resolveOnboardingPlugins(options.repoPath, {
    flagged: flags.plugins,
    willHaveHarness: options.willHaveHarness,
  });
  if (options.willHaveHarness) say(describeOnboardingPlugins(plugins));
  say(`More: ${HAR_DOCS_URL}/guides/profiles/`);
  return {
    profile,
    ...(agentSlotsMax !== undefined ? { agentSlotsMax } : {}),
    ...plugins,
  };
}

// ---------------------------------------------------------------------------
// Step 3 — Your agents
// ---------------------------------------------------------------------------

export interface AgentAnswers {
  /** `--agents` / the preference, or the targets picked here (comma-separated). */
  agents?: string;
  /** false: `--no-agents`. */
  enabled?: boolean;
  /** Installed agents left out: HAR writes no telemetry hook into their settings. */
  skipHookAgents: AgentSettingsAgent[];
  /**
   * True when this run chose the agents (asked, or `--agents`): the Apply step
   * records `skipHookAgents` as the new exclusion. Otherwise the exclusion
   * recorded earlier stands (`skipHookAgents` then shows it).
   */
  chosen: boolean;
  /** The installed agents that will get hooks (for the telemetry step's wording). */
  hookAgents: AgentSettingsAgent[];
}

const AGENT_LABELS: Record<AgentSkillTarget, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
};

const AGENTS_STEP_INTRO = [
  'HAR writes its workflow into AGENTS.md, the agent config file every agent reads: it tells an agent',
  'how to launch, verify and complete a slot on its own.',
];

export function agentLabel(agent: AgentSkillTarget): string {
  return AGENT_LABELS[agent];
}

/**
 * The agents to set up. Interactive and unanswered by a flag: asked, with the
 * agents installed on this machine preselected. Otherwise the flag (or
 * `har preferences`) answers. Onboarding never asks to install HAR skills:
 * the workflow goes into the agent config file (AGENTS.md), and skills stay
 * an explicit `har agents install`.
 */
export async function stepAgents(
  screen: StepScreen,
  options: {
    ask: boolean;
    flags: { agents?: string; enabled?: boolean };
  },
): Promise<AgentAnswers> {
  const installed = detectInstalledAgents().map((file) => file.agent);
  const explicit = typeof options.flags.agents === 'string';
  // Agents left out earlier stay out until someone chooses again.
  const leftOut = installed.filter((agent) => (readAgentHookConsent().skipAgents ?? []).includes(agent));
  const unchosen = { skipHookAgents: leftOut, hookAgents: installed.filter((agent) => !leftOut.includes(agent)), chosen: false };
  if (options.flags.enabled === false) {
    return { enabled: false, ...unchosen };
  }
  if (!options.ask || explicit) {
    const chosen = explicit
      ? AGENT_SKILL_TARGETS.filter((target) =>
          options.flags
            .agents!.split(',')
            .map((part) => part.trim())
            .includes(target),
        )
      : undefined;
    const skip = chosen ? installed.filter((agent) => !chosen.includes(agent)) : undefined;
    return {
      ...(explicit ? { agents: options.flags.agents } : {}),
      ...(skip
        ? { skipHookAgents: skip, hookAgents: installed.filter((agent) => !skip.includes(agent)), chosen: true }
        : unchosen),
    };
  }

  screen.begin('agents', AGENTS_STEP_INTRO);
  const found = detectInstalledAgents();
  say(
    found.length > 0
      ? `Found on this machine: ${found.map((file) => `${file.label} (${tildePath(path.dirname(file.path))})`).join(', ')}`
      : 'No coding agent found on this machine (~/.claude, ~/.codex, ~/.cursor).',
  );
  const targets = await prompter.checkbox<AgentSkillTarget>(
    'agentTargets',
    'Agents to set up (space to toggle, enter to confirm)',
    AGENT_SKILL_TARGETS.map((target) => ({
      name: `${AGENT_LABELS[target]}${installed.includes(target) ? '' : ' (not found here)'}`,
      value: target,
      checked: installed.includes(target) && !leftOut.includes(target),
    })),
  );
  say(`More: ${HAR_DOCS_URL}/guides/agent-integrations/`);
  const skipHookAgents = installed.filter((agent) => !targets.includes(agent));
  return {
    agents: targets.join(','),
    ...(targets.length === 0 ? { enabled: false } : {}),
    skipHookAgents,
    hookAgents: installed.filter((agent) => targets.includes(agent)),
    chosen: true,
  };
}

/**
 * Agents installed on this machine whose "set up this agent"
 * question was never answered for this repository: not scaffolded, not
 * recorded as answered in the manifest, and not left out on this machine.
 * A repository from HAR 1.x, or an agent installed since onboarding.
 */
export function unansweredAgents(repoPath: string): AgentSkillTarget[] {
  const manifest = readManifest(repoPath);
  if (!manifest) return [];
  const settled = new Set<string>([
    ...scaffoldedAgents(repoPath),
    ...(manifest.agentsAnswered ?? []),
    ...(readAgentHookConsent().skipAgents ?? []),
  ]);
  const installed = detectInstalledAgents().map((file) => file.agent);
  return AGENT_SKILL_TARGETS.filter((agent) => installed.includes(agent) && !settled.has(agent));
}

export interface MaintainAgentAnswers {
  /** The agents asked about (recorded as answered for this repository). */
  asked: AgentSkillTarget[];
  /** Those set up: hooked when telemetry is on. */
  chosen: AgentSkillTarget[];
}

/**
 * Onboarding's "Your agents" step, in `har env maintain`: asked only about
 * the agents never answered for this repository (`unansweredAgents`). The
 * agents already set up keep any HAR skills they have; one left out stays
 * out. No skills question: AGENTS.md carries the workflow.
 */
export async function stepMaintainAgents(
  screen: StepScreen,
  options: { repoPath: string; show: boolean },
): Promise<MaintainAgentAnswers | undefined> {
  if (!options.show) return undefined;
  const open = unansweredAgents(options.repoPath);
  if (open.length === 0) return undefined;
  screen.begin('agents', AGENTS_STEP_INTRO);
  const installedFiles = detectInstalledAgents();
  const scaffolded = scaffoldedAgents(options.repoPath);
  const leftOut = readAgentHookConsent().skipAgents ?? [];
  const answered = readManifest(options.repoPath)?.agentsAnswered ?? [];
  const settledLabels = AGENT_SKILL_TARGETS.flatMap((agent) => {
    if (scaffolded.includes(agent)) return [`${AGENT_LABELS[agent]} (HAR skills installed)`];
    if (leftOut.includes(agent)) return [`${AGENT_LABELS[agent]} (left out)`];
    if (answered.includes(agent)) return [`${AGENT_LABELS[agent]} (set up)`];
    return [];
  });
  if (settledLabels.length > 0) say(`Already answered: ${settledLabels.join(', ')}.`);
  say(
    `Found on this machine and not set up for this repository yet: ${open
      .map((agent) => {
        const file = installedFiles.find((entry) => entry.agent === agent);
        return file ? `${AGENT_LABELS[agent]} (${tildePath(path.dirname(file.path))})` : AGENT_LABELS[agent];
      })
      .join(', ')}`,
  );
  const chosen = await prompter.checkbox<AgentSkillTarget>(
    'agentTargets',
    'Agents to set up (space to toggle, enter to confirm)',
    open.map((agent) => ({ name: AGENT_LABELS[agent], value: agent, checked: true })),
  );
  const notChosen = open.filter((agent) => !chosen.includes(agent));
  if (notChosen.length > 0) {
    say(
      `Left out: ${notChosen.map((agent) => AGENT_LABELS[agent]).join(', ')} — no telemetry hooks in its settings (hook it later: har telemetry enable --agents ${notChosen.join(',')}).`,
    );
  }
  say(`More: ${HAR_DOCS_URL}/guides/agent-integrations/`);
  return { asked: open, chosen };
}

// ---------------------------------------------------------------------------
// Step 4 — Telemetry
// ---------------------------------------------------------------------------

export type HqScope = 'usage' | 'outline' | 'full';

export interface TelemetryAnswers {
  /** An answer to record in the Apply step; undefined keeps what is recorded. */
  record?: {
    consent: 'granted' | 'declined';
    level?: TelemetryLevel;
    origin: 'onboard' | 'onboard-yes' | 'maintain';
  };
  /** The level in effect after this run (off when declined). */
  level: TelemetryLevel;
  startControl: boolean;
  /** Add this repository to Kerno at this scope in the Apply step. */
  hqScope?: HqScope;
  /** `--kerno-trajectory` (2.x: `--hq-trajectory`), passed through. */
  hqTrajectory?: boolean;
  /** `--yes` granted consent nobody had given: say so, with the undo. */
  yesGrant: boolean;
}

/** The level offered: the one chosen on this machine (machine-wide), else Outline. */
export function offeredTelemetryLevel(): TelemetryLevel {
  return preferredTelemetryLevel();
}

const TELEMETRY_WHY = [
  'See what your agents did, step by step, and what it cost.',
  'HAR’s hooks record the sessions of the agents you set up, in every repository on this machine.',
  'Nothing leaves this machine unless you choose Kerno below.',
];

function consentNow(): string {
  const consent = readAgentHookConsent();
  if (consent.state === 'unset') return 'not answered yet — no hooks installed';
  if (consent.origin === 'grandfathered' || consent.origin === 'onboard-yes') {
    return `${describeAgentHookConsent(consent)} — not confirmed yet`;
  }
  return describeAgentHookConsent(consent);
}

/**
 * `har onboard`'s telemetry step: record agent sessions, how much, and where
 * (Mission Control here, else the hosted Kerno portal). Flags answer their own
 * questions; `--yes` grants on a machine nobody answered for (origin
 * `onboard-yes`) and keeps an earlier answer; without a terminal nothing is
 * recorded. The Kerno sign-in, when chosen, is the one thing done right away.
 */
export async function stepTelemetry(
  screen: StepScreen,
  options: {
    repoPath: string;
    interactive: boolean;
    docker: DockerStatus;
    hookAgents: readonly AgentSettingsAgent[];
    flags: {
      yes: boolean;
      telemetry?: TelemetryLevel;
      control?: boolean;
      hqTrajectory?: boolean;
      /** `--kerno <url>`: Kerno is where the sessions go; sign in to this portal and org. */
      kerno?: KernoOrgTarget;
    };
    defaultStartControl: (level: TelemetryLevel, docker: DockerStatus) => boolean;
  },
): Promise<TelemetryAnswers> {
  const { flags, docker } = options;
  const kerno = flags.kerno;
  // Without "where" (--yes, no terminal, --telemetry without one): --kerno still answers it.
  const withoutWhere = async (answers: TelemetryAnswers): Promise<TelemetryAnswers> => {
    if (!kerno) return answers;
    if (answers.level === 'off') throw new HarUsageError(KERNO_NEEDS_TELEMETRY);
    const hqScope = answers.level as HqScope;
    const signedIn = await connectKernoTarget(kerno, options.repoPath);
    sayHqChosen(signedIn.label, hqScope, options.repoPath);
    return { ...answers, hqScope };
  };
  const offered = offeredTelemetryLevel();
  const consent = readAgentHookConsent();
  const base = { hqTrajectory: flags.hqTrajectory, yesGrant: false };

  if (flags.telemetry === undefined && flags.yes) {
    if (consent.state === 'declined') {
      return withoutWhere({ ...base, level: 'off', startControl: flags.control ?? false });
    }
    // Nobody is asked: keep what this machine records (Full on a grandfathered one), else the default.
    const level = currentTelemetryLevelOrDefault();
    return withoutWhere({
      ...base,
      ...(consent.state === 'unset'
        ? {
            record: {
              consent: 'granted',
              level,
              origin: 'onboard-yes',
            } as const,
            yesGrant: true,
          }
        : {}),
      level,
      startControl: flags.control ?? options.defaultStartControl(level, docker),
    });
  }
  if (flags.telemetry === undefined && !options.interactive) {
    const level = consent.state === 'declined' ? 'off' : currentTelemetryLevelOrDefault();
    return withoutWhere({
      ...base,
      level,
      startControl: flags.control ?? options.defaultStartControl(level, docker),
    });
  }

  if (options.interactive) {
    screen.begin('telemetry', TELEMETRY_WHY);
    say(`Now: ${consentNow()}`);
  }

  let level: TelemetryLevel;
  let record: TelemetryAnswers['record'];
  if (flags.telemetry !== undefined) {
    level = flags.telemetry;
    record = {
      consent: level === 'off' ? 'declined' : 'granted',
      level,
      origin: 'onboard',
    };
  } else if (consent.state === 'declined' && !telemetryConsentPending(consent) && !kerno) {
    say('Recording is off on this machine (turn it on: har telemetry enable).');
    return { ...base, level: 'off', startControl: flags.control ?? false };
  } else {
    const alreadyGranted = consent.state === 'granted' && !telemetryConsentPending(consent);
    if (!alreadyGranted) {
      const hooked = options.hookAgents.map((agent) => AGENT_LABELS[agent]);
      if (hooked.length > 0)
        say(`Hooks go into the global settings of: ${hooked.join(', ')} (a backup of each is kept).`);
      const granted = await prompter.confirm('telemetry', 'Record agent sessions?', true);
      if (!granted) {
        if (kerno) throw new HarUsageError(KERNO_NEEDS_TELEMETRY);
        say('Not recorded: no hook is installed. Turn it on later: har telemetry enable');
        return {
          ...base,
          record: { consent: 'declined', origin: 'onboard' },
          level: 'off',
          startControl: flags.control ?? false,
        };
      }
    }
    level = await prompter.select<TelemetryLevel>(
      'telemetryLevel',
      'How much should HAR record?',
      telemetryLevelChoices()
        .filter((choice) => choice.value !== 'off')
        .map((choice) => ({ name: choice.name, value: choice.value })),
      offered,
    );
    record = { consent: 'granted', level, origin: 'onboard' };
    if (screen.rail) {
      say('');
      await showTelemetryLevelPreview(level, screen.motion);
    }
  }
  if (level === 'off' || !options.interactive) {
    return withoutWhere({
      ...base,
      record,
      level,
      startControl: flags.control ?? (level === 'off' ? false : options.defaultStartControl(level, docker)),
    });
  }

  const where = await askTelemetryWhere({
    repoPath: options.repoPath,
    level,
    docker,
    ...(flags.control !== undefined ? { control: flags.control } : {}),
    ...(kerno ? { kerno } : {}),
  });
  const { startControl, hqScope } = where;
  if (screen.rail) {
    say('');
    await showTelemetryRoute(
      options.hookAgents.map((agent) => AGENT_LABELS[agent]),
      telemetryRouteDestinations({ startControl, ...(hqScope ? { hqScope } : {}) }),
      screen.motion,
    );
    say('');
  }
  say(`More: ${TELEMETRY_DOCS_URL}`);
  return {
    ...base,
    record,
    level,
    startControl,
    ...(hqScope ? { hqScope } : {}),
  };
}

/** The destinations the "where" answers send agent sessions to, for the route drawn under them. */
export function telemetryRouteDestinations(where: { startControl: boolean; hqScope?: HqScope }): RouteDestination[] {
  const destinations: RouteDestination[] = [];
  if (where.startControl) destinations.push({ name: 'Mission Control', detail: 'a dashboard on this machine' });
  if (where.hqScope) {
    const connection = getActivePortalConnection();
    destinations.push({
      name: 'Kerno',
      detail: `${connection ? `${displayPortalTargetLabel(connection)} · ` : ''}scope ${where.hqScope}`,
    });
  }
  if (destinations.length === 0 && telemetryHasDestination()) {
    destinations.push({ name: 'Destinations set up earlier', detail: 'har telemetry destination list' });
  }
  return destinations;
}

/**
 * Where agent sessions go, the same questions in onboarding and maintain:
 * Mission Control on this machine; if declined, the hosted Kerno portal
 * (signing in now, the repository added in the Apply step); if declined too,
 * the "Recorded nowhere yet" warning with its fixes, unless a destination
 * set up earlier already receives them. A `--control` flag answers the first.
 */
async function askTelemetryWhere(options: {
  repoPath: string;
  level: TelemetryLevel;
  docker: DockerStatus;
  control?: boolean;
  /** `--kerno`: Kerno is chosen, nothing asked about it; Mission Control is still asked. */
  kerno?: KernoOrgTarget;
}): Promise<{ startControl: boolean; hqScope?: HqScope }> {
  let startControl = options.control;
  if (startControl === undefined) {
    const usable = isDockerUsable(options.docker);
    startControl = await prompter.confirm(
      'missionControl',
      `Keep them in Mission Control on this machine? (a local dashboard; Docker: ${usable ? describeDockerStatus(options.docker) : 'not available — needed'})`,
      usable,
    );
  }
  let hqScope: HqScope | undefined;
  // The org this repository goes to: the one that receives it already, else the most recent login.
  const connection = hqConnectionForRepository(options.repoPath);
  const sent = isRepositorySentToHq(options.repoPath);
  const hqLevel = options.level as HqScope;
  if (options.kerno) {
    if (options.level === 'off') throw new HarUsageError(KERNO_NEEDS_TELEMETRY);
    const signedIn = await connectKernoTarget(options.kerno, options.repoPath);
    hqScope = hqLevel;
    sayHqChosen(signedIn.label, hqScope, options.repoPath);
  } else if (!startControl) {
    const useHq = await prompter.confirm(
      'hq',
      connection
        ? `Use the hosted Kerno portal instead? (signed in: ${displayPortalTargetLabel(connection)})`
        : 'Use the hosted Kerno portal instead? (signing in opens your browser)',
      Boolean(connection && sent),
    );
    if (useHq) {
      const signedIn = connection
        ? { label: displayPortalTargetLabel(connection) }
        : await signInToHq({ repoPath: options.repoPath });
      if (signedIn) {
        hqScope = hqLevel;
        sayHqChosen(signedIn.label, hqScope, options.repoPath);
        if (!hasUrlRemote(options.repoPath)) warn(describeHqWithoutRemote({ scope: hqScope, repoPath: options.repoPath }));
      }
    }
    if (!hqScope && !telemetryHasDestination()) warn(`Recorded ${TELEMETRY_NOWHERE_TEXT}`);
  } else if (connection) {
    const alsoHq = await prompter.confirm(
      'hq',
      `Also send this repository to Kerno (${displayPortalTargetLabel(connection)})? ${
        hasUrlRemote(options.repoPath) ? 'Its agent telemetry, runs and proofs' : 'Its runs and proofs'
      }, at scope ${hqLevel}`,
      sent,
    );
    if (alsoHq) {
      hqScope = hqLevel;
      if (!hasUrlRemote(options.repoPath)) warn(describeHqWithoutRemote({ scope: hqScope, repoPath: options.repoPath }));
    }
  }
  return { startControl, ...(hqScope ? { hqScope } : {}) };
}

/** Said when `--kerno` meets telemetry off: Kerno receives agent sessions, so it needs them recorded. */
export const KERNO_NEEDS_TELEMETRY =
  '--kerno sends this repository to Kerno, which needs agent telemetry at level usage or above: pass --telemetry usage|outline|full (or turn it on: har telemetry enable)';

function sayHqChosen(label: string, scope: HqScope, repoPath: string): void {
  say(
    `${label} will receive this repository at scope ${scope}: ${
      hasUrlRemote(repoPath) ? 'its agent telemetry, runs and proofs' : 'its runs and proofs'
    } (har kerno repos add . --scope ${scope}, in the Apply step).`,
  );
}

/**
 * `--kerno`: the portal onboarding was started from is where the sessions go.
 * A login already held for that portal (and that org, when the URL names one)
 * is reused; otherwise the browser sign-in runs, preselecting the org, and adds
 * that org next to the ones logged in. Throws when the sign-in does not
 * complete: nothing has been written yet.
 */
export async function connectKernoTarget(target: KernoOrgTarget, repoPath: string): Promise<{ label: string }> {
  // Any org already logged in can be the target: logging in to another adds it, the others stay.
  const connection = listPortalConnections().find((record) => kernoConnectionMatches(record, target));
  if (connection) {
    const label = displayPortalTargetLabel(connection);
    say(`Kerno: already signed in to ${label}, from --kerno: using it.`);
    // The most recent login is the one this repository goes to (unless another org receives it already).
    touchPortalConnection(portalConnectionKey(connection));
    sayRepositoryOwner(repoPath, connection);
    return { label };
  }
  say(`Kerno: signing in to ${describeKernoOrgTarget(target)}, from --kerno, in the browser.`);
  let signedIn: { label: string; org: string } | null;
  try {
    signedIn = await signInToHq({ repoPath, target });
  } catch (err) {
    throw new HarUsageError(
      `Kerno sign-in did not complete: ${err instanceof Error ? err.message : String(err)}. Nothing was written: run the same command again.`,
    );
  }
  if (!signedIn) throw new HarUsageError('Kerno sign-in did not complete. Nothing was written: run the same command again.');
  const signedInConnection = getPortalConnection(signedIn.org);
  if (signedInConnection) sayRepositoryOwner(repoPath, signedInConnection);
  return { label: signedIn.label };
}

/** Said when another org than `target` already receives this repository: it stays there, and how to move it. */
function sayRepositoryOwner(repoPath: string, target: PortalTargetRecord): void {
  const owner = hqConnectionForRepository(repoPath);
  if (!owner || portalConnectionKey(owner) === portalConnectionKey(target) || !isRepositorySentToHq(repoPath)) return;
  warn(
    `This repository already goes to ${displayPortalTargetLabel(owner)} and stays there (a repository goes to one org). To send it to ${displayPortalTargetLabel(target)}: har kerno repos move . --org ${target.alias}`,
  );
}

/**
 * Telemetry is on (consent granted and confirmed, a level above off) and
 * nothing receives it: Mission Control is not set up here, and no
 * destination (Kerno included) is enabled.
 */
export function telemetryRecordedNowhere(): boolean {
  const consent = readAgentHookConsent();
  if (consent.state !== 'granted' || telemetryConsentPending(consent)) return false;
  if (getTelemetryLevel() === 'off') return false;
  return !telemetryHasDestination();
}

/**
 * `har env maintain`'s telemetry step: asked only while the consent is open
 * (never answered, inferred from an earlier install, or taken by
 * `har onboard --yes`), and the level only when none was chosen. A flag
 * answers; `--yes` and a run without a terminal keep what is there.
 */
export function maintainTelemetryPending(options: { yes: boolean; flag?: string }): boolean {
  if (options.yes || !prompter.interactive()) return false;
  const flagged = parseTelemetryFlag(options.flag);
  if (flagged) return flagged.consent === 'granted' && (telemetryConsentPending() || telemetryRecordedNowhere());
  return telemetryConsentPending() || telemetryRecordedNowhere();
}

export interface MaintainTelemetryAnswers {
  /** An answer to record in the Apply step; undefined keeps what is recorded. */
  record?: NonNullable<TelemetryAnswers['record']>;
  /** Start Mission Control in the Apply step. */
  startControl: boolean;
  /** Add this repository to Kerno at this scope in the Apply step. */
  hqScope?: HqScope;
}

/**
 * The rule: the step runs (with a terminal, without `--yes`) while the
 * consent is open, as before, or when telemetry is on but recorded nowhere
 * (no Mission Control set up here and no destination, Kerno included). An
 * open consent asks "record?", "how much" (only when no level was chosen),
 * then "where", like onboarding; recorded-nowhere asks only "where". A
 * `--telemetry` flag answers the first two, and "where" is still asked on a
 * terminal when the answer turns recording on with nowhere to send it.
 */
export async function stepMaintainTelemetry(
  screen: StepScreen,
  options: { repoPath: string; yes: boolean; flag?: string },
): Promise<MaintainTelemetryAnswers> {
  const flagged = parseTelemetryFlag(options.flag);
  const flaggedRecord = flagged ? { ...flagged, origin: 'maintain' as const } : undefined;
  if (!maintainTelemetryPending(options)) {
    return { ...(flaggedRecord ? { record: flaggedRecord } : {}), startControl: false };
  }
  const consentOpen = telemetryConsentPending();
  screen.begin('telemetry', TELEMETRY_WHY);
  say(`Now: ${consentNow()}`);

  let record: MaintainTelemetryAnswers['record'] = flaggedRecord;
  if (!record && consentOpen) {
    const granted = await prompter.confirm('telemetry', 'Record agent sessions?', true);
    if (!granted) {
      say('Not recorded: no hook is installed. Turn it on later: har telemetry enable');
      return { record: { consent: 'declined', origin: 'maintain' }, startControl: false };
    }
    let level: TelemetryLevel | undefined;
    if (!hasTelemetryPreference() || readTelemetryPreference().level === 'off') {
      level = await prompter.select<TelemetryLevel>(
        'telemetryLevel',
        'How much should HAR record?',
        telemetryLevelChoices()
          .filter((choice) => choice.value !== 'off')
          .map((choice) => ({ name: choice.name, value: choice.value })),
        ONBOARDING_DEFAULT_TELEMETRY_LEVEL,
      );
    }
    record = { consent: 'granted', ...(level ? { level } : {}), origin: 'maintain' };
  }
  if (!consentOpen && !telemetryHasDestination()) {
    say('Where: nowhere yet — Mission Control is not set up on this machine and no other destination is set.');
  }
  const where = await askTelemetryWhere({
    repoPath: options.repoPath,
    level: record?.level ?? currentTelemetryLevelOrDefault(),
    docker: detectDockerStatus(),
  });
  say(`More: ${TELEMETRY_DOCS_URL}`);
  return { ...(record ? { record } : {}), ...where };
}

// ---------------------------------------------------------------------------
// Step 5 — Commit gate and proofs
// ---------------------------------------------------------------------------

export async function stepGateAndProofs(
  screen: StepScreen,
  options: RepoFeatureOptions & { show: boolean },
): Promise<RepoFeatureAnswers> {
  if (options.show) {
    screen.begin('gate', [
      'Catch unverified commits before they land, and let anyone check later that a commit passed.',
    ]);
  }
  return askRepoFeatureQuestions({
    ...options,
    ...(options.show && screen.rail
      ? {
          proofPreview: proofPreviewFor(options.repoPath),
          proofRoute: (destinations: RouteDestination[]) => showProofRoute(destinations, screen.motion),
        }
      : {}),
  });
}

/** The proof preview for this repository: its last commit and its own verify stages, when it has a harness. */
export function proofPreviewFor(repoPath: string): string[] {
  let stages: string[] = [];
  try {
    if (fs.existsSync(path.join(repoPath, '.har', 'stages.json'))) stages = getVerifyStageIds(repoPath);
  } catch {
    stages = [];
  }
  const commit = readHeadCommit(repoPath);
  return proofPreviewLines({ ...(commit ? { commit } : {}), stages, harVersion: getHarPackageVersion() });
}
