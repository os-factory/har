import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import { readAgentHookConsent, describeAgentHookConsent } from '../core/agent-hook-consent';
import { detectInstalledAgents, tildePath, type AgentSettingsAgent } from '../core/agent-settings';
import { detectDockerStatus, isDockerUsable, describeDockerStatus, type DockerStatus } from '../core/docker-status';
import { findRepositoryEntry, resolveRepositoryReference } from '../core/destination-scopes';
import { hqDestination } from '../core/hq-repositories';
import { HAR_DOCS_URL, listPluginChoices, ONBOARDING_WELCOME_LINES } from '../core/onboarding';
import { displayPortalTargetLabel, getActivePortalConnection } from '../core/portal-targets';
import {
  DEFAULT_TELEMETRY_LEVEL,
  currentTelemetryLevelOrDefault,
  getTelemetryLevel,
  hasTelemetryPreference,
  preferredTelemetryLevel,
  readTelemetryPreference,
  type TelemetryLevel,
} from '../core/telemetry-config';
import { readDestinations } from '../core/telemetry-destinations';
import { telemetryHasDestination } from '../core/telemetry-route';
import type { HarnessProfile } from '../harness/generator';
import { AGENT_SKILL_TARGETS, scaffoldedAgents } from '../harness/agent-skills';
import { readManifest } from '../harness/manifest';
import { PluginId } from '../harness/plugins';
import type { AgentSkillTarget } from '../harness/schema';
import { HAR_AGENT_SLOT_MIN, HAR_AGENT_SLOT_ONBOARD_MAX } from '../harness/stages';
import { divider, warn } from '../utils/logging';
import { signInToHq } from './commands/hq';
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
import { telemetryLevelChoices } from './telemetry-prompts';

/**
 * The steps of `har onboard`, one screen each, shared with `har env maintain`
 * (which skips the ones already answered). Each step explains itself in at
 * most three lines, shows the current state, asks, and links the docs. No
 * step writes anything: the answers are applied together in the Apply step,
 * except the HAR HQ browser sign-in, which happens when it is chosen.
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
 * Step headers: a blank line and a rule, then `Step n of N — <title>`.
 * Without a terminal (`--yes`, CI) steps are not numbered: nothing is asked.
 */
export class StepScreen {
  private shown = 0;

  constructor(
    private readonly steps: readonly OnboardingStep[],
    private readonly numbered: boolean,
  ) {}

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
    console.error('');
    divider();
    console.error(chalk.bold(this.numbered ? `Step ${this.shown} of ${this.total} — ${title}` : title));
    say(why);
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
  plugins: PluginId[];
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
    defaultSlots: (profile: HarnessProfile) => number;
  },
): Promise<RepositoryAnswers> {
  const { flags } = options;
  screen.begin('repository', [
    'How HAR runs this repository: the harness profile it scaffolds, how many agents can work in parallel,',
    'and optional verify stages.',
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
  }

  let plugins = flags.plugins;
  if (plugins === undefined) {
    plugins = await prompter.checkbox<PluginId>(
      'plugins',
      'Optional plugins (none by default; space to toggle, enter to confirm)',
      listPluginChoices().map((plugin) => ({
        name: plugin.label,
        value: plugin.id,
      })),
    );
  }
  say(`More: ${HAR_DOCS_URL}/guides/profiles/`);
  return {
    profile,
    ...(agentSlotsMax !== undefined ? { agentSlotsMax } : {}),
    plugins,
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
  /** Skill targets; undefined leaves it to the integrations (maintain refreshes what is there). */
  skills?: AgentSkillTarget[];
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

export function agentLabel(agent: AgentSkillTarget): string {
  return AGENT_LABELS[agent];
}

/**
 * The agents to set up and whether to install HAR's skills. Interactive and
 * unanswered by a flag: asked, with the agents installed on this machine
 * preselected. Otherwise the flag (or `har preferences`) answers, and an
 * unanswered skills question takes the default, yes.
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
      // Skills default to yes: an explicit list installs them for that list, else for what is detected.
      skills: chosen ?? [...AGENT_SKILL_TARGETS],
      ...(skip
        ? { skipHookAgents: skip, hookAgents: installed.filter((agent) => !skip.includes(agent)), chosen: true }
        : unchosen),
    };
  }

  screen.begin('agents', [
    'HAR writes its workflow into AGENTS.md, which every agent reads. HAR skills (/har-wt, /setup-har, …)',
    'let an agent launch, verify and complete a slot on its own.',
  ]);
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
  let skills: AgentSkillTarget[] = [];
  if (targets.length > 0) {
    const codexNote = targets.includes('codex') ? ' (Codex skills are global: ~/.codex/prompts)' : '';
    const install = await prompter.confirm(
      'installSkills',
      `Install HAR skills for ${targets.map((target) => AGENT_LABELS[target]).join(', ')}?${codexNote}`,
      true,
    );
    if (install) skills = targets;
  }
  say(`More: ${HAR_DOCS_URL}/guides/agent-integrations/`);
  const skipHookAgents = installed.filter((agent) => !targets.includes(agent));
  return {
    agents: targets.join(','),
    ...(targets.length === 0 ? { enabled: false } : {}),
    skills,
    skipHookAgents,
    hookAgents: installed.filter((agent) => targets.includes(agent)),
    chosen: true,
  };
}

/**
 * Agents installed on this machine whose "set up / install HAR skills"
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
  /** Those also getting HAR skills now. */
  skills: AgentSkillTarget[];
}

/**
 * Onboarding's "Your agents" step, in `har env maintain`: asked only about
 * the agents never answered for this repository (`unansweredAgents`). The
 * agents already set up keep their skills; one left out stays out.
 */
export async function stepMaintainAgents(
  screen: StepScreen,
  options: { repoPath: string; show: boolean },
): Promise<MaintainAgentAnswers | undefined> {
  if (!options.show) return undefined;
  const open = unansweredAgents(options.repoPath);
  if (open.length === 0) return undefined;
  screen.begin('agents', [
    'HAR writes its workflow into AGENTS.md, which every agent reads. HAR skills (/har-wt, /setup-har, …)',
    'let an agent launch, verify and complete a slot on its own.',
  ]);
  const installedFiles = detectInstalledAgents();
  const scaffolded = scaffoldedAgents(options.repoPath);
  const leftOut = readAgentHookConsent().skipAgents ?? [];
  const settledLabels = [
    ...scaffolded.map((agent) => `${AGENT_LABELS[agent]} (HAR skills installed)`),
    ...AGENT_SKILL_TARGETS.filter((agent) => leftOut.includes(agent) && !scaffolded.includes(agent)).map(
      (agent) => `${AGENT_LABELS[agent]} (left out)`,
    ),
  ];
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
  let skills: AgentSkillTarget[] = [];
  if (chosen.length > 0) {
    const codexNote = chosen.includes('codex') ? ' (Codex skills are global: ~/.codex/prompts)' : '';
    const install = await prompter.confirm(
      'installSkills',
      `Install HAR skills for ${chosen.map((agent) => AGENT_LABELS[agent]).join(', ')}?${codexNote}`,
      true,
    );
    if (install) skills = chosen;
  }
  const notChosen = open.filter((agent) => !chosen.includes(agent));
  if (notChosen.length > 0) {
    say(
      `Left out: ${notChosen.map((agent) => AGENT_LABELS[agent]).join(', ')} — no HAR skills, and no telemetry hooks in its settings (hook it later: har telemetry enable --agents ${notChosen.join(',')}).`,
    );
  }
  say(`More: ${HAR_DOCS_URL}/guides/agent-integrations/`);
  return { asked: open, chosen, skills };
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
  /** Add this repository to HAR HQ at this scope in the Apply step. */
  hqScope?: HqScope;
  /** `--hq-trajectory`, passed through. */
  hqTrajectory?: boolean;
  /** `--yes` granted consent nobody had given: say so, with the undo. */
  yesGrant: boolean;
}

/** The level offered: the one chosen on this machine (machine-wide), else Outline. */
export function offeredTelemetryLevel(): TelemetryLevel {
  return preferredTelemetryLevel();
}

function isRepositorySentToHq(repoPath: string): boolean {
  try {
    const hq = hqDestination(readDestinations().destinations);
    if (!hq) return false;
    const reference = resolveRepositoryReference(repoPath);
    const entry = findRepositoryEntry(hq, {
      ...(reference.path ? { repoPath: reference.path } : {}),
      ...(reference.url ? { repositoryUrl: reference.url } : {}),
    });
    return Boolean(entry && entry.scope !== 'off');
  } catch {
    return false;
  }
}

const TELEMETRY_WHY = [
  'See what your agents did, step by step, and what it cost.',
  'HAR’s hooks record the sessions of the agents you set up, in every repository on this machine.',
  'Nothing leaves this machine unless you choose HAR HQ below.',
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
 * (Mission Control here, else the hosted HAR HQ). Flags answer their own
 * questions; `--yes` grants on a machine nobody answered for (origin
 * `onboard-yes`) and keeps an earlier answer; without a terminal nothing is
 * recorded. The HQ sign-in, when chosen, is the one thing done right away.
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
    };
    defaultStartControl: (level: TelemetryLevel, docker: DockerStatus) => boolean;
  },
): Promise<TelemetryAnswers> {
  const { flags, docker } = options;
  const offered = offeredTelemetryLevel();
  const consent = readAgentHookConsent();
  const base = { hqTrajectory: flags.hqTrajectory, yesGrant: false };

  if (flags.telemetry === undefined && flags.yes) {
    if (consent.state === 'declined') {
      return { ...base, level: 'off', startControl: flags.control ?? false };
    }
    // Nobody is asked: keep what this machine records (Full on a grandfathered one), else the default.
    const level = currentTelemetryLevelOrDefault();
    return {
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
    };
  }
  if (flags.telemetry === undefined && !options.interactive) {
    const level = consent.state === 'declined' ? 'off' : currentTelemetryLevelOrDefault();
    return {
      ...base,
      level,
      startControl: flags.control ?? options.defaultStartControl(level, docker),
    };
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
  } else if (consent.state === 'declined' && !telemetryConsentPending(consent)) {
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
  }
  if (level === 'off' || !options.interactive) {
    return {
      ...base,
      record,
      level,
      startControl: flags.control ?? (level === 'off' ? false : options.defaultStartControl(level, docker)),
    };
  }

  const where = await askTelemetryWhere({
    repoPath: options.repoPath,
    level,
    docker,
    ...(flags.control !== undefined ? { control: flags.control } : {}),
  });
  const { startControl, hqScope } = where;
  say(`More: ${TELEMETRY_DOCS_URL}`);
  return {
    ...base,
    record,
    level,
    startControl,
    ...(hqScope ? { hqScope } : {}),
  };
}

/**
 * Where agent sessions go, the same questions in onboarding and maintain:
 * Mission Control on this machine; if declined, the hosted HAR HQ portal
 * (signing in now, the repository added in the Apply step); if declined too,
 * the "Recorded nowhere yet" warning with its fixes, unless a destination
 * set up earlier already receives them. A `--control` flag answers the first.
 */
async function askTelemetryWhere(options: {
  repoPath: string;
  level: TelemetryLevel;
  docker: DockerStatus;
  control?: boolean;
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
  const connection = getActivePortalConnection();
  const sent = isRepositorySentToHq(options.repoPath);
  const hqLevel = options.level as HqScope;
  if (!startControl) {
    const useHq = await prompter.confirm(
      'hq',
      connection
        ? `Use the hosted HAR HQ portal instead? (signed in: ${displayPortalTargetLabel(connection)})`
        : 'Use the hosted HAR HQ portal instead? (signing in opens your browser)',
      Boolean(connection && sent),
    );
    if (useHq) {
      const signedIn = connection
        ? { label: displayPortalTargetLabel(connection) }
        : await signInToHq({ repoPath: options.repoPath });
      if (signedIn) {
        hqScope = hqLevel;
        say(
          `${signedIn.label} will receive this repository at scope ${hqScope}: ${
            hasUrlRemote(options.repoPath) ? 'its agent telemetry, runs and proofs' : 'its runs and proofs'
          } (har hq repos add . --scope ${hqScope}, in the Apply step).`,
        );
        if (!hasUrlRemote(options.repoPath)) warn(describeHqWithoutRemote({ scope: hqScope, repoPath: options.repoPath }));
      }
    }
    if (!hqScope && !telemetryHasDestination()) warn(`Recorded ${TELEMETRY_NOWHERE_TEXT}`);
  } else if (connection) {
    const alsoHq = await prompter.confirm(
      'hq',
      `Also send this repository to HAR HQ (${displayPortalTargetLabel(connection)})? ${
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

/**
 * Telemetry is on (consent granted and confirmed, a level above off) and
 * nothing receives it: Mission Control is not set up here, and no
 * destination (HAR HQ included) is enabled.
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
  /** Add this repository to HAR HQ at this scope in the Apply step. */
  hqScope?: HqScope;
}

/**
 * The rule: the step runs (with a terminal, without `--yes`) while the
 * consent is open, as before, or when telemetry is on but recorded nowhere
 * (no Mission Control set up here and no destination, HAR HQ included). An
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
  return askRepoFeatureQuestions(options);
}
