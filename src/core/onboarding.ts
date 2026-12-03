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
import {
  displayPortalTargetLabel,
  getActivePortalConnection,
} from './portal-targets';
import { ensureTelemetryInfrastructure } from './telemetry-ensure';
import { resolveRepositoryReference } from './destination-scopes';
import { chooseHqRepositories } from './hq-repositories';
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

/** How Mission Control stood at the end of onboarding, for the summary line. */
export type MissionControlPresence = 'started' | 'already-running' | 'not-started';

/** Text after the `Mission Control:` label. `--no-control` still reports a server that is already up. */
export function describeMissionControlStatus(presence: MissionControlPresence, apiUrl: string): string {
  switch (presence) {
    case 'started':
      return ` started (${apiUrl})`;
    case 'already-running':
      return ` already running (${apiUrl})`;
    case 'not-started':
      return ` not started (${apiUrl})`;
  }
}

export interface PluginChoice {
  id: PluginId;
  label: string;
  description: string;
}

/** Short guided tour shown at the start of `har onboard`. */
export const ONBOARDING_GUIDE_STEPS: readonly { title: string; body: string }[] = [
  {
    title: 'What HAR is',
    body: [
      'HAR (Harness) gives coding agents a reproducible environment for your repo:',
      'an editable `.har/` scaffold, isolated git worktree sessions, and a verify → complete loop.',
      'You adapt the scaffold once to your stack; agents then use the same launch/verify/teardown contract.',
    ].join('\n'),
  },
  {
    title: 'What you need',
    body: [
      'Node.js 20+, git, and Docker. Docker is required: Mission Control runs as a container',
      'and harness infra (databases, queues, browsers) starts through Docker Compose from `.har/`.',
      `Install Docker if it is missing (${DOCKER_INSTALL_URL}) and make sure the daemon is running.`,
    ].join('\n'),
  },
  {
    title: 'Sessions and slots',
    body: [
      'Each `har env launch <id>` creates a fresh session worktree from your main checkout HEAD.',
      'Commit `.har/` before that first launch: a worktree only contains what is already on HEAD.',
      'Edit only under the printed work dir — never the main checkout while a slot is active.',
      'Use separate slot ids for parallel tasks. Prefer `complete` / `teardown` before starting unrelated work.',
    ].join('\n'),
  },
  {
    title: 'Verify and finish',
    body: [
      'Quick:  har env verify <id>',
      'Done:   har env verify <id> --full   then   har env complete <id>',
      '`complete` reuses the last matching full validation, frees the slot, and keeps the session branch for a PR. Pass --verify if the tree changed.',
    ].join('\n'),
  },
  {
    title: 'Mission Control and plugins',
    body: [
      'Mission Control is a local dashboard for slots, runs, and agent telemetry — you choose how much is recorded:',
      'usage (tokens, cost), outline (every step, no text) or the full trajectory (prompts, replies, tool output).',
      'Plugins (`har env add-plugin`) add optional verification stages such as Playwright browser-e2e.',
      'After setup, paste the adaptation prompt into your coding agent to tailor `.har/` to this repo.',
    ].join('\n'),
  },
];

export interface OnboardOptions {
  repoPath: string;
  profile: HarnessProfile;
  telemetry: TelemetryChoice;
  /**
   * Forward the full trajectory to the connected HAR HQ org. Applied only when
   * an HQ connection exists; undefined leaves the org's setting as it is.
   */
  hqTrajectory?: boolean;
  startControl: boolean;
  plugins: PluginId[];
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
}

export interface OnboardResult {
  repoPath: string;
  profile: HarnessProfile;
  harnessInitialized: boolean;
  harnessAlreadyPresent: boolean;
  telemetry: TelemetryChoice;
  /** HQ trajectory forwarding after onboarding; null when not connected to HQ. */
  hqTrajectory: boolean | null;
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
  }) => Promise<{
    started: boolean;
    presence?: MissionControlPresence;
    apiUrl: string;
    warning?: string;
  }>;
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

export function printOnboardingGuide(): void {
  divider();
  info('How HAR works');
  divider();
  for (const [index, step] of ONBOARDING_GUIDE_STEPS.entries()) {
    info(`${index + 1}. ${step.title}`);
    for (const line of step.body.split('\n')) {
      info(`   ${line}`);
    }
    info('');
  }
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
    if (hooks.message) success(hooks.message);
    if (hooks.warning) warn(hooks.warning);
  }
}

/**
 * Apply the HQ trajectory choice to the onboarded repository: HAR HQ is
 * opt-in per repository in 2.0, so the choice sets this repository's scope
 * (`full` with raw text, else `outline`). Returns the choice, or null when not
 * logged in to HAR HQ (nothing to apply) or no choice was made.
 */
export function applyOnboardingHqTrajectory(forward: boolean | undefined, repoPath = '.'): boolean | null {
  const connection = getActivePortalConnection();
  if (!connection || forward === undefined) return null;
  try {
    const reference = resolveRepositoryReference(repoPath);
    chooseHqRepositories([
      forward ? { reference, scope: 'full', content: 'raw' } : { reference, scope: 'outline' },
    ]);
  } catch (err) {
    warn(`Could not update what HAR HQ receives: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  success(
    forward
      ? `${displayPortalTargetLabel(connection)} receives this repository's full trajectory`
      : `${displayPortalTargetLabel(connection)} receives this repository's usage and step outline only`,
  );
  return forward;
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
          ? {
              warning:
                'Telemetry is on but Mission Control is not running. Start later with: har control up',
            }
          : {}),
      };
    }
    // Already running. With telemetry on, register now so OTLP ingest from
    // otel-hook doesn't drop events waiting for the next sync. --no-control
    // does not add the repo to a saved sync selection.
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
    const running = ensured.started || ensured.reachable;
    let presence: MissionControlPresence = 'not-started';
    if (ensured.started) presence = 'started';
    else if (ensured.reachable) presence = 'already-running';
    return {
      started: running,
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

  await applyTelemetry(options.telemetry);
  const hqTrajectory = applyOnboardingHqTrajectory(options.hqTrajectory, repoPath);

  const control = await ensureControl({
    startControl: options.startControl,
    telemetry: options.telemetry,
    cwd: repoPath,
  });
  if (control.warning) warn(control.warning);

  const alreadyPresent = harnessExists(repoPath);
  let harnessInitialized = false;
  const shouldInit =
    !options.skipInit && !(alreadyPresent && options.skipInitIfPresent !== false);

  if (options.skipInit) {
    info('Skipping harness scaffold (--skip-init)');
  } else if (alreadyPresent && options.skipInitIfPresent !== false) {
    info('Harness already present — skipping scaffold');
  } else if (shouldInit) {
    divider();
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

  if (options.plugins.length > 0) {
    if (!harnessExists(repoPath)) {
      warn('Cannot install plugins without a harness — skipping');
    } else {
      divider();
      info(`Installing plugins: ${options.plugins.join(', ')}`);
      for (const pluginId of options.plugins) {
        try {
          const result = applyPlugin(repoPath, pluginId, {
            force: options.forcePlugins === true,
          });
          pluginsApplied.push(pluginId);
          success(`Plugin ${pluginId} → stage ${result.stageId}`);
          for (const w of result.warnings) pluginWarnings.push(w);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          pluginWarnings.push(`${pluginId}: ${message}`);
          warn(`Plugin ${pluginId} failed: ${message}`);
        }
      }
    }
  }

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

/** Write, print, and optionally copy the adaptation prompt (final onboarding step). */
export async function finalizeOnboardingAdaptation(options: {
  repoPath: string;
  profile: HarnessProfile;
  harnessInitialized: boolean;
  autoYes?: boolean;
  offerClipboard?: typeof offerAdaptationPromptClipboard;
}): Promise<{ path: string; copied: boolean }> {
  const offerClipboard = options.offerClipboard ?? offerAdaptationPromptClipboard;
  const mode = options.harnessInitialized ? 'init' : 'maintain';
  const prompt =
    mode === 'init'
      ? buildInitAdaptationPrompt(options.repoPath, options.profile)
      : buildMaintainAdaptationPrompt(options.repoPath);
  const filePath = writeAdaptationPrompt(options.repoPath, prompt);

  divider();
  info(
    mode === 'init'
      ? 'Adapt the harness with your coding agent (final step):'
      : 'Optional: paste this maintenance prompt into your coding agent:',
  );
  info('  Also saved to .har/ADAPT-PROMPT.md');
  printAdaptationPrompt(prompt);
  const copied = await offerClipboard(prompt, { autoYes: options.autoYes });
  return { path: filePath, copied };
}
