import { AGENT_HOOKS_NOT_INSTALLED_NOTICE } from './agent-hook-consent';
import { describeAgentSettingsChanges } from './agent-settings';
import * as path from 'path';
import { addPlugin, initHarness } from './harness';
import { startControlAndSync } from './control-lifecycle';
import { getControlApiUrl } from './control-config';
import { ensureRepoRegisteredWithControl, isControlApiReachable } from './control-sync';
import { includeInSyncSelection } from './control-sync-selection';
import {
  disableOtelHooksExport,
  ensureOtelHooks,
} from './otel-hooks';
import {
  describeTelemetryLevel,
  writeTelemetryLevel,
  type TelemetryLevel,
} from './telemetry-config';
import { displayPortalTargetLabel, portalConnectionKey } from './portal-targets';
import { ensureTelemetryInfrastructure } from './telemetry-ensure';
import { repositoryKey, resolveRepositoryReference } from './destination-scopes';

/** Kerno matches agent sessions to a repository by its remote URL. */
function hasUrlOrigin(repoPath: string): boolean {
  try {
    return Boolean(repositoryKey(resolveRepositoryReference(repoPath).url));
  } catch {
    return false;
  }
}
import { chooseHqRepositories, hqConnectionForRepository } from './hq-repositories';
import {
  DOCKER_INSTALL_URL,
  detectDockerStatus,
  formatDockerRequirementWarning,
  type DockerStatus,
} from './docker-status';
import {
  buildInitAdaptationPrompt,
  buildMaintainAdaptationPrompt,
  offerAdaptationPromptClipboard,
  printAdaptationPrompt,
  writeAdaptationPrompt,
} from '../harness/adaptation-prompt';
import type { HarnessProfile } from '../harness/generator';
import { harnessExists } from '../harness/parser';
import { describeDetectReasons, type DetectedPlugin } from '../harness/plugin-detect';
import {
  listPluginIds,
  PluginId,
  primaryStageId,
  readPluginManifest,
  normalizePluginStages,
} from '../harness/plugins';
import { applyAgentSlotMax, getAgentSlotRange } from '../harness/stages';
import { divider, info, success, warn } from '../utils/logging';

/** The telemetry depth onboarding asks for — a {@link TelemetryLevel}. */
export type TelemetryChoice = TelemetryLevel;

/** How Mission Control stood at the end of onboarding, for the hand-off. */
export type MissionControlPresence = 'started' | 'already-running' | 'not-started';

/** Hand-off text for Mission Control. `--no-control` still reports a server that is already up. */
export function describeMissionControlStatus(presence: MissionControlPresence, apiUrl: string): string {
  switch (presence) {
    case 'started':
      return `running (${apiUrl})`;
    case 'already-running':
      return `already running (${apiUrl})`;
    case 'not-started':
      return 'not started';
  }
}

export interface PluginChoice {
  id: PluginId;
  label: string;
  description: string;
}

/** Where the docs live; each onboarding step links one page instead of explaining at length. */
export const HAR_DOCS_URL = 'https://harproject.dev/docs';

/**
 * Step 1 of `har onboard`: what HAR is, on one screen. Each line names one
 * idea and the command or page that goes with it.
 */
export const ONBOARDING_WELCOME_LINES: readonly string[] = [
  'HAR gives your coding agents a reproducible place to work, and a record of what they did.',
  '  Slots       har env launch <n> opens an isolated git worktree (its own ports, services and data)',
  '  Verify      har env verify <n> --full runs your stages; har env complete <n> frees the slot, keeps the branch',
  '  Commit gate a pre-commit check that the change being committed passed a full verify',
  '  Proofs      a git note on each verified commit, bound to its work unit, that a reviewer or CI can check',
  '  See it      Mission Control on this machine, or the hosted Kerno portal: runs, proofs, agent sessions and cost',
  `Needs Node.js 20+, git and Docker (${DOCKER_INSTALL_URL}).`,
  `More: ${HAR_DOCS_URL}/getting-started/concepts/`,
];

export interface OnboardOptions {
  repoPath: string;
  profile: HarnessProfile;
  telemetry: TelemetryChoice;
  /**
   * Forward the full trajectory to the connected Kerno org. Applied only when
   * an Kerno connection exists; undefined leaves the org's setting as it is.
   */
  hqTrajectory?: boolean;
  startControl: boolean;
  /** Plugins named explicitly (`--plugins`): installed with their full scaffold. */
  plugins: PluginId[];
  /**
   * Plugins whose tool the repository already uses (#661, `detectPlugins`):
   * added to the verification pipeline with only HAR's side installed.
   */
  detectedPlugins?: DetectedPlugin[];
  /** Do not scaffold `.har/` (even when missing). */
  skipInit?: boolean;
  /** Skip scaffolding when `.har/` already exists (default: true). */
  skipInitIfPresent?: boolean;
  /** Defer writing/copying the adaptation prompt to the caller (default: false). */
  deferAdaptationPrompt?: boolean;
  autoYes?: boolean;
  /** Force overwrite when applying plugins. */
  forcePlugins?: boolean;
  /**
   * Docker status already probed (and reported) by the caller. When omitted,
   * onboarding probes Docker itself and warns when it is unusable.
   */
  docker?: DockerStatus;
  /** Parallel agent slot max to write into `.har/stages.json` after the harness exists. */
  agentSlotsMax?: number;
  /**
   * Runs once `.har/` is scaffolded and its plugins are in, before telemetry,
   * agent hooks and Mission Control: the caller records the repository's
   * answers (gate, proofs, AGENTS.md, skills) and the telemetry consent here,
   * so every later write finds the harness and the consent in place.
   */
  afterScaffold?: () => Promise<void>;
  /**
   * Send this repository to the connected Kerno org at this scope (onboarding's
   * "where": Kerno instead of, or besides, Mission Control). Ignored without a
   * connection.
   */
  hqScope?: 'usage' | 'outline' | 'full';
}

export interface OnboardResult {
  repoPath: string;
  profile: HarnessProfile;
  harnessInitialized: boolean;
  harnessAlreadyPresent: boolean;
  telemetry: TelemetryChoice;
  /** Kerno trajectory forwarding after onboarding; null when not connected to Kerno. */
  hqTrajectory: boolean | null;
  /** The scope this repository is sent to Kerno at, when onboarding added it; null otherwise. */
  hqScope: 'usage' | 'outline' | 'full' | null;
  controlStarted: boolean;
  /** Whether Mission Control is up, including when this run did not start it. */
  controlPresence: MissionControlPresence;
  controlApiUrl: string;
  pluginsApplied: PluginId[];
  pluginWarnings: string[];
  adaptationPromptPath: string | null;
  adaptationPromptCopied: boolean;
  /** Slot range after onboarding when a harness is present. */
  agentSlots: { min: number; max: number } | null;
  /** Docker availability observed during onboarding. */
  docker: DockerStatus;
  /** Warning shown when Docker is missing or the daemon is down. */
  dockerWarning: string | null;
}

export interface OnboardingDeps {
  applyTelemetry?: (choice: TelemetryChoice) => Promise<void>;
  detectDocker?: () => DockerStatus;
  ensureControl?: (options: {
    startControl: boolean;
    telemetry: TelemetryChoice;
    cwd: string;
  }) => Promise<{ started: boolean; presence?: MissionControlPresence; apiUrl: string; warning?: string }>;
  initHarness?: typeof initHarness;
  addPlugin?: typeof addPlugin;
  offerClipboard?: typeof offerAdaptationPromptClipboard;
}

export function listPluginChoices(): PluginChoice[] {
  return listPluginIds().map((id) => {
    try {
      const manifest = readPluginManifest(id);
      const stages = normalizePluginStages(manifest);
      const description =
        typeof stages[0]?.description === 'string'
          ? stages[0].description
          : `Adds stage ${primaryStageId(manifest)}`;
      return {
        id,
        label: `${id} — ${description}`,
        description,
      };
    } catch {
      return { id, label: id, description: id };
    }
  });
}

export async function applyOnboardingTelemetry(
  choice: TelemetryChoice,
  options: { setupHooks?: boolean } = {},
): Promise<void> {
  const setupHooks = options.setupHooks !== false;
  writeTelemetryLevel(choice);

  if (choice === 'off') {
    if (setupHooks) {
      try {
        disableOtelHooksExport();
      } catch (err) {
        warn(`Could not refresh hooks config: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    success('Telemetry disabled');
    return;
  }

  const described = describeTelemetryLevel(choice);
  success(`Telemetry level: ${choice} — ${described.label}: ${described.summary}`);
  if (setupHooks) {
    const hooks = ensureOtelHooks({ setupAgents: true });
    if (hooks.consent?.state === 'unset') info(AGENT_HOOKS_NOT_INSTALLED_NOTICE);
    for (const line of describeAgentSettingsChanges(hooks.settingsChanges)) info(line);
    if (hooks.message) success(hooks.message);
    if (hooks.warning) warn(hooks.warning);
  }
}

/**
 * Apply the Kerno trajectory choice to the onboarded repository: Kerno is
 * opt-in per repository in 2.0, so the choice sets this repository's scope
 * (`full` with raw text, else `outline`). Returns the choice, or null when not
 * logged in to Kerno (nothing to apply) or no choice was made.
 */
export function applyOnboardingHqTrajectory(forward: boolean | undefined, repoPath = '.'): boolean | null {
  const connection = hqConnectionForRepository(repoPath);
  if (!connection || forward === undefined) return null;
  try {
    const reference = resolveRepositoryReference(repoPath);
    chooseHqRepositories(
      [forward ? { reference, scope: 'full', content: 'raw' } : { reference, scope: 'outline' }],
      process.env,
      { org: portalConnectionKey(connection) },
    );
  } catch (err) {
    warn(`Could not update what Kerno receives: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  success(
    forward
      ? `${displayPortalTargetLabel(connection)} receives this repository's full trajectory`
      : `${displayPortalTargetLabel(connection)} receives this repository's usage and step outline only`,
  );
  return forward;
}

/**
 * Send this repository to the connected Kerno org at `scope` — what
 * `har kerno repos add . --scope <scope>` does: its agent telemetry, runs and
 * proofs. Returns the scope, or null when not connected or it failed.
 */
export function applyOnboardingHqScope(scope: 'usage' | 'outline' | 'full', repoPath = '.'): 'usage' | 'outline' | 'full' | null {
  const connection = hqConnectionForRepository(repoPath);
  if (!connection) {
    warn('Kerno: not signed in, so this repository is not sent. Sign in and add it: har kerno connect');
    return null;
  }
  try {
    chooseHqRepositories([{ reference: resolveRepositoryReference(repoPath), scope }], process.env, {
      org: portalConnectionKey(connection),
    });
  } catch (err) {
    warn(`Could not add this repository to Kerno: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  success(
    `${displayPortalTargetLabel(connection)} receives this repository at scope ${scope}: ${
      hasUrlOrigin(repoPath) ? 'agent telemetry, runs and proofs' : 'runs and proofs (agent sessions need a URL origin)'
    }`,
  );
  return scope;
}

export async function defaultEnsureControl(options: {
  startControl: boolean;
  telemetry: TelemetryChoice;
  cwd: string;
}): Promise<{ started: boolean; presence: MissionControlPresence; apiUrl: string; warning?: string }> {
  const apiUrl = getControlApiUrl();

  if (!options.startControl) {
    if (options.telemetry !== 'off') {
      // Keep hooks/preference wired, but do not auto-start Mission Control.
      await ensureTelemetryInfrastructure({ startIfNeeded: false });
    }
    const reachable = await isControlApiReachable(apiUrl);
    if (!reachable) {
      return {
        started: false,
        presence: 'not-started',
        apiUrl,
        ...(options.telemetry !== 'off'
          ? { warning: 'Telemetry is on but Mission Control is not running. Start later with: har control up' }
          : {}),
      };
    }
    // Already running (#614): say so in the hand-off. With telemetry on,
    // register now so OTLP ingest from otel-hook doesn't drop events waiting
    // for the next sync. `--no-control` never widens a saved sync selection.
    if (options.telemetry !== 'off') {
      await ensureRepoRegisteredWithControl(options.cwd, apiUrl);
    }
    return { started: false, presence: 'already-running', apiUrl };
  }

  // Opting in names this repo. A saved selection would otherwise keep
  // excluding it, and every later command would skip the sync (#563).
  // With no saved selection every repo already syncs. Do this before
  // start so the sync that follows startup includes the repo.
  includeInSyncSelection(options.cwd);

  if (options.telemetry !== 'off') {
    const ensured = await ensureTelemetryInfrastructure({ startIfNeeded: true });
    if (ensured.message) success(ensured.message);
    if (ensured.warning) warn(ensured.warning);
    if (ensured.reachable) {
      await ensureRepoRegisteredWithControl(options.cwd, ensured.apiUrl);
    }
    let presence: MissionControlPresence = 'not-started';
    if (ensured.started) presence = 'started';
    else if (ensured.reachable) presence = 'already-running';
    return {
      started: ensured.started || ensured.reachable,
      presence,
      apiUrl: ensured.apiUrl,
      warning: ensured.warning,
    };
  }

  const result = await startControlAndSync({ detach: true, cwd: options.cwd });
  if (result.code !== 0) {
    return {
      started: false,
      presence: 'not-started',
      apiUrl: result.apiUrl,
      warning: 'Failed to start Mission Control (is Docker available?)',
    };
  }
  success(`Mission Control started at ${result.apiUrl}`);
  await ensureRepoRegisteredWithControl(options.cwd, result.apiUrl);
  return { started: true, presence: 'started', apiUrl: result.apiUrl };
}

/**
 * Run the non-interactive parts of onboarding after the CLI has collected choices.
 */
export async function runOnboarding(
  options: OnboardOptions,
  deps: OnboardingDeps = {},
): Promise<OnboardResult> {
  const repoPath = path.resolve(options.repoPath);
  const applyTelemetry = deps.applyTelemetry ?? applyOnboardingTelemetry;
  const ensureControl = deps.ensureControl ?? defaultEnsureControl;
  const init = deps.initHarness ?? initHarness;
  const applyPlugin = deps.addPlugin ?? addPlugin;
  const offerClipboard = deps.offerClipboard ?? offerAdaptationPromptClipboard;
  const probeDocker = deps.detectDocker ?? (() => detectDockerStatus());

  // Docker is a hard requirement — surface it before Mission Control or infra fail.
  const alreadyReported = options.docker !== undefined;
  const docker = options.docker ?? probeDocker();
  const dockerWarning = formatDockerRequirementWarning(docker);
  if (dockerWarning && !alreadyReported) warn(dockerWarning);

  const alreadyPresent = harnessExists(repoPath);
  let harnessInitialized = false;
  const shouldInit =
    !options.skipInit && !(alreadyPresent && options.skipInitIfPresent !== false);

  if (options.skipInit) {
    info('Skipping harness scaffold (--skip-init)');
  } else if (alreadyPresent && options.skipInitIfPresent !== false) {
    info('Harness already present — skipping scaffold');
  } else if (shouldInit) {
    info(`Scaffolding .har/ (profile: ${options.profile})...`);
    const result = await init({
      repoPath,
      profile: options.profile,
      force: alreadyPresent,
    });
    if (!result.validation.pass) {
      warn('Harness has validation errors — review .har/ after adaptation.');
    }
    harnessInitialized = true;
    success('Harness scaffolded');
  }

  let agentSlots: { min: number; max: number } | null = null;
  if (harnessExists(repoPath)) {
    if (options.agentSlotsMax !== undefined) {
      applyAgentSlotMax(repoPath, options.agentSlotsMax);
      info(`Agent slots: 1–${options.agentSlotsMax} parallel (written to .har/stages.json)`);
    }
    try {
      agentSlots = getAgentSlotRange(repoPath);
    } catch {
      agentSlots = null;
    }
  }

  const pluginsApplied: PluginId[] = [];
  const pluginWarnings: string[] = [];

  const detectedPlugins = (options.detectedPlugins ?? []).filter((plugin) => !options.plugins.includes(plugin.id));
  const toInstall: Array<{ id: PluginId; detected?: DetectedPlugin }> = [
    ...options.plugins.map((id) => ({ id })),
    ...detectedPlugins.map((detected) => ({ id: detected.id, detected })),
  ];

  if (toInstall.length > 0) {
    if (!harnessExists(repoPath)) {
      warn('Cannot install plugins without a harness — skipping');
    } else {
      info(`Installing plugins: ${toInstall.map((plugin) => plugin.id).join(', ')}`);
      for (const { id: pluginId, detected } of toInstall) {
        try {
          const result = applyPlugin(repoPath, pluginId, {
            force: options.forcePlugins === true,
            existingTool: detected !== undefined,
          });
          pluginsApplied.push(pluginId);
          success(
            `Plugin ${pluginId} → stage ${result.stageId}${detected ? ` (found: ${describeDetectReasons(detected.reasons)})` : ''}`,
          );
          for (const w of result.warnings) pluginWarnings.push(w);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          pluginWarnings.push(`${pluginId}: ${message}`);
          warn(`Plugin ${pluginId} failed: ${message}`);
        }
      }
    }
  }

  // Writes in dependency order: the harness first, so registering the repository
  // with Mission Control and the hooks find it; then telemetry, Kerno, Mission Control.
  if (options.afterScaffold) await options.afterScaffold();

  await applyTelemetry(options.telemetry);
  const hqTrajectory = applyOnboardingHqTrajectory(options.hqTrajectory, repoPath);
  const hqScope = options.hqScope ? applyOnboardingHqScope(options.hqScope, repoPath) : null;

  const control = await ensureControl({
    startControl: options.startControl,
    telemetry: options.telemetry,
    cwd: repoPath,
  });
  if (control.warning) warn(control.warning);

  let adaptationPromptPath: string | null = null;
  let adaptationPromptCopied = false;

  if (!options.deferAdaptationPrompt && harnessExists(repoPath)) {
    const finalized = await finalizeOnboardingAdaptation({
      repoPath,
      profile: options.profile,
      harnessInitialized,
      autoYes: options.autoYes,
      offerClipboard,
    });
    adaptationPromptPath = finalized.path;
    adaptationPromptCopied = finalized.copied;
  }

  return {
    repoPath,
    profile: options.profile,
    harnessInitialized,
    harnessAlreadyPresent: alreadyPresent,
    telemetry: options.telemetry,
    hqTrajectory,
    hqScope,
    controlStarted: control.started,
    controlPresence: control.presence ?? (control.started ? 'started' : 'not-started'),
    controlApiUrl: control.apiUrl,
    pluginsApplied,
    pluginWarnings,
    adaptationPromptPath,
    adaptationPromptCopied,
    agentSlots,
    docker,
    dockerWarning,
  };
}

/**
 * Write the adaptation prompt to `.har/ADAPT-PROMPT.md` and offer to copy it.
 * `print: false` (onboarding's hand-off) points to the file in one line
 * instead of printing the prompt itself.
 */
export async function finalizeOnboardingAdaptation(options: {
  repoPath: string;
  profile: HarnessProfile;
  harnessInitialized: boolean;
  autoYes?: boolean;
  offerClipboard?: typeof offerAdaptationPromptClipboard;
  print?: boolean;
}): Promise<{ path: string; copied: boolean }> {
  const offerClipboard = options.offerClipboard ?? offerAdaptationPromptClipboard;
  const mode = options.harnessInitialized ? 'init' : 'maintain';
  const prompt =
    mode === 'init'
      ? buildInitAdaptationPrompt(options.repoPath, options.profile)
      : buildMaintainAdaptationPrompt(options.repoPath);
  const filePath = writeAdaptationPrompt(options.repoPath, prompt);

  if (options.print === false) {
    info(
      mode === 'init'
        ? `Adaptation prompt for your coding agent: .har/ADAPT-PROMPT.md (${prompt.split('\n').length} lines)`
        : `Maintenance prompt for your coding agent (optional): .har/ADAPT-PROMPT.md (${prompt.split('\n').length} lines)`,
    );
  } else {
    divider();
    info(
      mode === 'init'
        ? 'Adapt the harness with your coding agent (final step):'
        : 'Optional: paste this maintenance prompt into your coding agent:',
    );
    info('  Also saved to .har/ADAPT-PROMPT.md');
    printAdaptationPrompt(prompt);
  }
  const copied = await offerClipboard(prompt, {
    autoYes: options.autoYes,
    noun: mode === 'init' ? 'adaptation prompt' : 'maintenance prompt',
  });
  return { path: filePath, copied };
}
