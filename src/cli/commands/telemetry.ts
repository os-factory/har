import inquirer from 'inquirer';
import * as path from 'path';
import type { Argv } from 'yargs';
import {
  describeAgentHookConsent,
  readAgentHookConsent,
  recordAgentHookConsent,
  resolveAgentHookConsent,
  detectExistingHarHooks,
} from '../../core/agent-hook-consent';
import {
  describeAgentSettingsChanges,
  inspectAgentSettings,
  tildePath,
  uninstallAgentHooks,
  type AgentSettingsAgent,
  type AgentSettingsChange,
  type AgentSettingsUninstallResult,
} from '../../core/agent-settings';
import { getControlApiUrl } from '../../core/control-config';
import { ensureRepoRegisteredWithControl, isControlApiReachable } from '../../core/control-sync';
import { resolveHarnessRoot } from '../../harness/manifest';
import {
  buildOtelHooksConfig,
  disableOtelHooksExport,
  ensureOtelHooks,
  getOtelHooksConfigPath,
  getOtelHooksHome,
  inspectTelemetryDrift,
  OTEL_HOOKS_PACKAGE_NAME,
  OTEL_HOOKS_VERSION,
} from '../../core/otel-hooks';
import { installedPrefixPackageVersion } from '../../core/prefix-package';
import { readSlotRegistry } from '../../core/slot-registry';
import {
  DEFAULT_TELEMETRY_LEVEL,
  TELEMETRY_LEVELS,
  TELEMETRY_LEVEL_DESCRIPTIONS,
  describeTelemetryLevel,
  getTelemetryLevel,
  getTelemetryPreferencePath,
  getTelemetrySignals,
  hasTelemetryPreference,
  currentTelemetryLevelOrDefault,
  isTelemetryEnabled,
  readTelemetryPreference,
  writeTelemetryLevel,
  type TelemetryLevel,
} from '../../core/telemetry-config';
import {
  appendTelemetryEnvToFile,
  buildSessionKey,
  buildTelemetryEnvBlock,
} from '../../core/telemetry-env';
import { ensureTelemetryInfrastructure } from '../../core/telemetry-ensure';
import {
  MISSION_CONTROL_DESTINATION,
  appliedRouteNames,
  describeAgentTelemetryRoute,
  planRouteDestinations,
  readAppliedAgentRoute,
  resolveAgentTelemetryRoute,
  routeDestinationNames,
  routeStripsLocalPaths,
  type AgentTelemetryRoute,
} from '../../core/telemetry-route';
import { collectTelemetryHealth } from '../../core/telemetry-health';
import { collectIngestHealth } from '../../core/ingest-health';
import { readTelemetryDestinations } from '../../core/telemetry-destinations';
import { verificationTraceControlUrl } from '../../core/verification-spans';
import { destinationsForSignal } from '../../harness/schema';
import { error, header, info, success, warn } from '../../utils/logging';
import { handleTelemetryFlush, telemetryDestinationCommand } from './telemetry-destination';

function printLevels(current: TelemetryLevel): void {
  info('Levels (each includes the ones below it; recorded in local Mission Control):');
  for (const entry of TELEMETRY_LEVEL_DESCRIPTIONS) {
    const marker = entry.level === current ? '❯' : ' ';
    info(`  ${marker} ${entry.level.padEnd(7)} ${entry.label} — ${entry.detail}`);
  }
  info('Change: har telemetry enable --level <full|outline|usage>   •   har telemetry disable   •   har telemetry uninstall');
  info('A destination gets the text (logs) only when it subscribes to logs: har telemetry destination list.');
}

/** One entry of the agent route as the hook config has it: endpoints only, never a header. */
export interface AgentRouteTarget {
  name: string;
  tracesEndpoint?: string;
  /** Set when this entry receives event records at the current level. */
  logsEndpoint?: string;
  /** Set when this entry receives hook metrics at the current level. */
  metricsEndpoint?: string;
}

/** The route's entries with the endpoints otel-hook sends to at the current level. */
export function agentRouteTargets(route: AgentTelemetryRoute): AgentRouteTarget[] {
  if (route.mode === 'off') return [];
  const byHookName = new Map(planRouteDestinations(route).map((plan) => [plan.name, plan.destination]));
  return (buildOtelHooksConfig({ route }).exporter.destinations ?? []).map((entry) => ({
    name: byHookName.get(entry.name) ?? entry.name,
    ...(entry.tracesEndpoint ? { tracesEndpoint: entry.tracesEndpoint } : {}),
    ...(entry.logsEndpoint ? { logsEndpoint: entry.logsEndpoint } : {}),
    ...(entry.metricsEndpoint ? { metricsEndpoint: entry.metricsEndpoint } : {}),
  }));
}

/** Where verification traces go: Mission Control (sent now, or queued until it runs) and each traces destination. */
export function verificationTraceTargets(): string[] {
  let destinations: string[] = [];
  try {
    destinations = destinationsForSignal(readTelemetryDestinations(), 'traces').map((destination) => destination.name);
  } catch {
    destinations = [];
  }
  return [...(verificationTraceControlUrl() !== undefined ? [MISSION_CONTROL_DESTINATION] : []), ...destinations];
}

async function handleStatus(argv: { json: boolean }): Promise<void> {
  const preference = readTelemetryPreference();
  const enabled = isTelemetryEnabled();
  const level = getTelemetryLevel();
  const signals = getTelemetrySignals();
  const drift = inspectTelemetryDrift();
  const apiUrl = getControlApiUrl();
  const reachable = enabled ? await isControlApiReachable(apiUrl) : false;
  const routeDecision = resolveAgentTelemetryRoute(getOtelHooksHome());
  const route = routeDecision.route;
  const applied = readAppliedAgentRoute(getOtelHooksHome());
  const targets = agentRouteTargets(route);
  const wantedNames = routeDestinationNames(route);
  const appliedNames = appliedRouteNames(applied);
  const verification = enabled ? verificationTraceTargets() : [];
  const health = collectTelemetryHealth();
  const ingest = await collectIngestHealth();
  const localPaths = route.mode === 'off' ? null : routeStripsLocalPaths(route) ? 'stripped' : 'kept';
  // Read-only: status records nothing, not even a grandfathered consent.
  const consent = readAgentHookConsent();
  const settingsFiles = inspectAgentSettings();
  const otelHookVersion = installedPrefixPackageVersion(getOtelHooksHome(), OTEL_HOOKS_PACKAGE_NAME);
  // Names and endpoints only: a destination's header values never reach this output.
  const agentTraces = {
    mode: route.mode,
    label: describeAgentTelemetryRoute(route),
    destinations: wantedNames,
    targets,
    /** The route agents use now (from the hooks home), when it differs from the one above until `har telemetry on`. */
    applied: applied ? appliedNames : null,
    ...(routeDecision.hint ? { hint: routeDecision.hint } : {}),
  };
  const payload = {
    enabled,
    level,
    preferenceEnabled: preference.enabled,
    preferenceLevel: preference.level,
    signals,
    hookConfigDrift: drift.mismatches,
    preferencePath: getTelemetryPreferencePath(),
    /** False while nobody chose a level: `level` is then the default, and nothing is stored. */
    preferenceChosen: hasTelemetryPreference(),
    updatedAt: preference.updatedAt ?? null,
    envOverride: process.env.HAR_TELEMETRY ?? null,
    controlApiUrl: apiUrl,
    controlReachable: reachable,
    agentTraces,
    verificationTraces: { destinations: verification },
    localPaths,
    destinationHealth: health,
    /** Records, proofs and evidence: one queue per destination (depth, last success, last error). */
    ingestQueues: ingest,
    otelEndpoint: `${apiUrl.replace(/\/$/, '')}/api/otel`,
    otelHooksHome: getOtelHooksHome(),
    otelHooksConfig: getOtelHooksConfigPath(),
    /** Consent to edit the agents' global settings, and every such file with what HAR has in it. */
    agentHooks: {
      consent,
      otelHook: { installed: otelHookVersion, pinned: OTEL_HOOKS_VERSION },
      files: settingsFiles.map((file) => ({
        agent: file.agent,
        path: file.path,
        exists: file.exists,
        harHookEvents: file.harHookEvents,
        touchedByHar: Boolean(file.touched) || file.harHookEvents.length > 0,
        ...(file.touched
          ? {
              firstTouchedAt: file.touched.firstTouchedAt,
              lastTouchedAt: file.touched.lastTouchedAt,
              backup: file.touched.backup ?? null,
            }
          : {}),
      })),
    },
    levels: TELEMETRY_LEVEL_DESCRIPTIONS.map((entry) => ({ ...entry })),
  };

  if (argv.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  header('har telemetry status');
  const described = describeTelemetryLevel(level);
  info(
    `Level:         ${level} — ${described.label}: ${described.summary}${process.env.HAR_TELEMETRY ? ' (HAR_TELEMETRY override)' : ''}`,
  );
  info(
    `Preference:    ${getTelemetryPreferencePath()}${
      !hasTelemetryPreference()
        ? ` (not chosen yet — reads as ${preference.level}${
            preference.level === DEFAULT_TELEMETRY_LEVEL ? ', the default' : ', kept from an earlier HAR install'
          }; no hook is installed without consent)`
        : preference.updatedAt
          ? ` (updated ${preference.updatedAt})`
          : ''
    }`,
  );
  info(`Mission Control: ${apiUrl} (${reachable ? 'reachable' : 'not reachable'})`);
  const earlierInstall = consent.state === 'unset' ? detectExistingHarHooks() : [];
  info(
    `Agent hooks:   ${
      earlierInstall.length > 0
        ? `not recorded yet — hooks from an earlier HAR found in ${earlierInstall.map(tildePath).join(', ')}; the next launch keeps them`
        : describeAgentHookConsent(consent)
    }`,
  );
  info(
    `otel-hook:     ${otelHookVersion ? `${otelHookVersion}${otelHookVersion === OTEL_HOOKS_VERSION ? '' : ` (HAR pins ${OTEL_HOOKS_VERSION})`}` : 'not installed'}`,
  );
  const touched = settingsFiles.filter((file) => file.touched || file.harHookEvents.length > 0);
  if (touched.length === 0) {
    info('Settings files HAR has touched: none');
  } else {
    info('Settings files HAR has touched:');
    for (const file of touched) {
      const hooks = file.harHookEvents.length > 0 ? `HAR hooks on ${file.harHookEvents.length} event(s)` : 'no HAR hooks now';
      const backup = file.touched?.backup ? `, original at ${tildePath(file.touched.backup)}` : '';
      info(`  ${tildePath(file.path)} (${file.label}): ${hooks}${backup}`);
    }
  }
  info(`Agent traces:  ${agentTraces.label}`);
  const width = Math.max(0, ...targets.map((target) => target.name.length));
  for (const target of targets) {
    const endpoints = [
      ...(target.tracesEndpoint ? [`traces ${target.tracesEndpoint}`] : []),
      ...(target.logsEndpoint ? [`logs ${target.logsEndpoint}`] : []),
      ...(target.metricsEndpoint ? [`metrics ${target.metricsEndpoint}`] : []),
    ];
    info(`  ${target.name.padEnd(width)}  ${endpoints.join(', ')}`);
  }
  if (routeDecision.hint) info(routeDecision.hint);
  if (applied && appliedNames.join(',') !== wantedNames.join(',')) {
    warn(
      `Agents currently send to ${appliedNames.length > 0 ? appliedNames.join(', ') : 'nowhere'} — run har telemetry on to apply the route above.`,
    );
  }
  if (enabled) {
    info(`Verification traces: ${verification.length > 0 ? `→ ${verification.join(', ')}` : 'nowhere'}`);
  }
  if (localPaths === 'kept') {
    info('Local paths:   kept in agent telemetry (every destination opted in with --include-local-paths)');
  } else if (localPaths === 'stripped') {
    info('Local paths:   stripped from agent telemetry');
  }
  if (ingest.destinations.length > 0) {
    info('Records, proofs, evidence:');
    for (const destination of ingest.destinations) {
      if (destination.status === 'warn') warn(`  ${destination.summary}`);
      else info(`  ${destination.summary}`);
    }
    if (ingest.destinations.some((destination) => destination.queue.depth > 0)) {
      info('  Retried on every har command; send now: har telemetry flush');
    }
  }
  if (health.status !== 'skip' || health.notes.length > 0) {
    info(`Destination health:${health.destinations.length === 0 && health.notes.length === 0 ? ' nothing queued' : ''}`);
    for (const destination of health.destinations) {
      if (destination.status === 'warn') warn(`  ${destination.summary}`);
      else info(`  ${destination.summary}`);
    }
    for (const note of health.notes) info(`  ${note}`);
  }
  info(`Hooks home:    ${payload.otelHooksHome}`);

  // Hooks installed + collector down is the failure state worth naming (#328):
  // every agent turn pays the export budget for telemetry nobody receives.
  if (enabled && !reachable && route.mode === 'fanout' && route.missionControl !== undefined) {
    warn(
      'Agent hooks are installed but Mission Control is not reachable — each turn pays the export timeout for telemetry nobody receives.',
    );
    info('Start it with: har control up   •   or stop exporting: har telemetry off');
  }

  // The hook config agents read disagrees with the level: they record
  // something other than what this command just claimed.
  // Without consent HAR wrote no hook config on purpose: that is not drift.
  if (drift.mismatches.length > 0 && (consent.state === 'granted' || earlierInstall.length > 0)) {
    warn(`Agents are not recording at level ${level} — ${drift.configPath} is out of date:`);
    for (const mismatch of drift.mismatches) warn(`  • ${mismatch}`);
    info(`Fix: har telemetry enable --level ${level === 'off' ? DEFAULT_TELEMETRY_LEVEL : level}   (then start a new agent session)`);
  }

  printLevels(level);
}

/** Print HAR's edits of the agents' global settings, diff-style. */
export function printSettingsChanges(changes: AgentSettingsChange[]): void {
  for (const line of describeAgentSettingsChanges(changes)) info(line);
}

const HOOK_AGENTS: readonly AgentSettingsAgent[] = ['claude', 'codex', 'cursor'];

/** `--agents claude,codex`: the agents to hook. Throws on an unknown name. */
export function parseHookAgents(raw: string): AgentSettingsAgent[] {
  const names = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const unknown = names.filter((name) => !(HOOK_AGENTS as readonly string[]).includes(name));
  if (unknown.length > 0) {
    throw new Error(`Unknown agent in --agents: ${unknown.join(', ')}. Use: ${HOOK_AGENTS.join(', ')}`);
  }
  return HOOK_AGENTS.filter((agent) => names.includes(agent));
}

async function handleEnable(argv: { level?: TelemetryLevel; agents?: AgentSettingsAgent[] }): Promise<void> {
  header('har telemetry enable');
  // A machine with hooks from an earlier HAR is recorded as grandfathered first,
  // so an unnamed level keeps what it records (Full when it never stored one).
  resolveAgentHookConsent();
  const level = argv.level ?? currentTelemetryLevelOrDefault();
  // Agents left out during onboarding stay out; --agents adds the ones it
  // names (their exclusion is cleared) and leaves every other agent as it is.
  const skipAgents = argv.agents
    ? (readAgentHookConsent().skipAgents ?? []).filter((agent) => !argv.agents!.includes(agent))
    : undefined;
  recordAgentHookConsent('granted', 'command', skipAgents ? { skipAgents } : {});
  const preference = writeTelemetryLevel(level);
  const described = describeTelemetryLevel(preference.level);
  success(`Telemetry level: ${preference.level} — ${described.label}: ${described.summary}.`);
  if (preference.signals.prompts) {
    warn('Prompt and tool text will leave the agent for local Mission Control (also used as session purpose).');
  }

  const result = await ensureTelemetryInfrastructure({ startIfNeeded: true });
  if (result.message) success(result.message);

  const hooks = ensureOtelHooks({ setupAgents: true });
  if (result.warning) warn(result.warning);
  if (hooks.message) success(hooks.message);
  if (hooks.warning) warn(hooks.warning);
  if (hooks.agentsNotChosen) {
    info(
      `Left out when you set up your agents, so not hooked: ${hooks.agentsNotChosen.join(', ')}. ` +
        `Hook them too: har telemetry enable --agents ${hooks.agentsNotChosen.join(',')}`,
    );
  }
  if (hooks.settingsChanges.length > 0) printSettingsChanges(hooks.settingsChanges);
  else if (hooks.ok) info('Agent settings already up to date — no file changed.');
  if (hooks.route.mode === 'fanout') success(`Agent traces: ${describeAgentTelemetryRoute(hooks.route)}`);
  if (hooks.routeHint) info(hooks.routeHint);
  if (result.otelReady) {
    await ensureRepoRegisteredWithControl(process.cwd(), result.apiUrl);
    info(`OTLP ingest: ${result.apiUrl.replace(/\/$/, '')}/api/otel`);
    info('Usage appears under Mission Control → Worktrees / Usage.');
  }
  info('Turn off: har telemetry disable   •   remove the hooks: har telemetry uninstall');
  info('Agent sessions already running keep their old settings — start a new session to pick this up.');
  printLevels(preference.level);
}

/**
 * The level `har telemetry on` writes: `--level` wins; the older
 * `--prompts` / `--no-prompts` flags map to full / outline. Otherwise the
 * level chosen earlier on this machine, else the default (Outline), as in
 * onboarding.
 */
export function resolveOnLevel(argv: { level?: string; prompts?: boolean }): TelemetryLevel | undefined {
  if (argv.level) return argv.level as TelemetryLevel;
  if (argv.prompts === true) return 'full';
  if (argv.prompts === false) return 'outline';
  return undefined;
}

/** Stop export and record the refusal: nothing exports, and launch never writes the agent settings. */
function stopTelemetry(): void {
  recordAgentHookConsent('declined', 'command');
  writeTelemetryLevel('off');
  try {
    const { settingsChanges } = disableOtelHooksExport();
    printSettingsChanges(settingsChanges);
  } catch (err) {
    warn(`Could not refresh hooks config: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const UNINSTALL_STATUS: Record<AgentSettingsUninstallResult['status'], string> = {
  restored: 'restored byte for byte to its state before HAR',
  deleted: 'deleted (HAR created it and nothing else is in it)',
  cleaned: "HAR's hooks removed, everything else kept",
  unchanged: 'no HAR hooks — unchanged',
  absent: 'not present',
  skipped: 'not valid JSON — left untouched',
};

function printUninstallResults(results: AgentSettingsUninstallResult[]): void {
  for (const result of results) {
    const line = `${tildePath(result.file.path)} (${result.file.label}): ${UNINSTALL_STATUS[result.status]}`;
    if (result.status === 'skipped') {
      warn(line);
      info("  Remove the entries whose command mentions otel-hook by hand.");
    } else if (result.status === 'restored' || result.status === 'deleted' || result.status === 'cleaned') {
      success(line);
    } else {
      info(line);
    }
    for (const diff of result.diff) info(`  ${diff}`);
    if (result.notRestored && Object.keys(result.notRestored).length > 0) {
      info(`  Not restored: env ${Object.keys(result.notRestored).join(', ')}`);
      info(
        "  HAR 1.x set these to send Claude Code's own metrics to Mission Control; HAR 2.0 removed them and reads Claude Code usage from its hooks instead.",
      );
      info('  Putting them back would keep sending telemetry after an uninstall. Add them by hand only if you want that export:');
      for (const [key, value] of Object.entries(result.notRestored)) info(`    ${key}=${value}`);
    }
  }
}

async function handleUninstall(): Promise<void> {
  header('har telemetry uninstall');
  stopTelemetry();
  const results = uninstallAgentHooks();
  printUninstallResults(results);
  const changed = results.some((result) => ['restored', 'deleted', 'cleaned'].includes(result.status));
  if (!changed) info('No agent settings file had HAR hooks.');
  info(`Telemetry is off and HAR will not register hooks again until: har telemetry enable`);
  info(`otel-hook stays under ${tildePath(getOtelHooksHome())}; no agent runs it now.`);
  info('Agent sessions already running keep the hooks they loaded — start a new session.');
  if (results.some((result) => result.status === 'skipped')) process.exitCode = 1;
}

async function handleDisable(argv: { uninstall?: boolean }): Promise<void> {
  header('har telemetry disable');
  stopTelemetry();
  success('Telemetry disabled: hooks export nothing, and Mission Control will not auto-start. Existing usage rows are kept.');
  const installed = inspectAgentSettings().filter((file) => file.harHookEvents.length > 0);
  if (installed.length === 0) return;
  const where = installed.map((file) => tildePath(file.path)).join(', ');
  let uninstall = argv.uninstall;
  if (uninstall === undefined && process.stdin.isTTY && process.stdout.isTTY) {
    const answer = await inquirer.prompt<{ uninstall: boolean }>([
      {
        type: 'confirm',
        name: 'uninstall',
        message: `Also remove HAR's hooks from ${where}? (kept, they stay registered but export nothing)`,
        default: false,
      },
    ]);
    uninstall = answer.uninstall;
  }
  if (uninstall) {
    printUninstallResults(uninstallAgentHooks());
    return;
  }
  info(`HAR's hooks stay registered in ${where} and export nothing. Remove them: har telemetry uninstall`);
}

async function handleWriteEnv(argv: {
  agentId: number;
  repo: string;
  envFile?: string;
  workDir?: string;
  branch?: string;
  suffix?: string;
  sessionKey?: string;
}): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  const harnessRoot = resolveHarnessRoot(repoPath);
  const session = readSlotRegistry(harnessRoot, argv.agentId);
  const workDir = argv.workDir ?? session?.workDir ?? repoPath;
  const branch = argv.branch ?? session?.branch;
  const suffix = argv.suffix ?? session?.suffix;
  const sessionKey =
    argv.sessionKey ??
    buildSessionKey({
      branch,
      agentId: argv.agentId,
      suffix,
      createdAt: session?.createdAt,
    });
  const envFile =
    argv.envFile ??
    path.join(workDir, `.env.agent.${argv.agentId}`);

  const attrs = {
    sessionKey,
    agentId: argv.agentId,
    repoPath,
    workDir,
    branch,
    suffix,
  };

  appendTelemetryEnvToFile(envFile, attrs);

  // Do not write per-session resource attributes into the global
  // ~/.har/otel-hooks/otel_config.json — that file is shared by every Cursor /
  // Claude / Codex hook invocation. A stale session.id / factory.local.* from
  // the last launch made Mission Control drop or mis-attribute IDE activity.
  // Session attribution for OTEL ingest uses workspace / otelhook.workspace.id
  // matching against registered repos and active slots instead.
  if (isTelemetryEnabled()) {
    ensureOtelHooks({ setupAgents: false });
  }

  success(`Wrote session attribution to ${envFile}`);
}

function handlePrintEnv(argv: {
  agentId: number;
  repo: string;
  workDir?: string;
  branch?: string;
  suffix?: string;
}): void {
  const repoPath = path.resolve(argv.repo);
  const workDir = argv.workDir ?? repoPath;
  const sessionKey = buildSessionKey({
    branch: argv.branch,
    agentId: argv.agentId,
    suffix: argv.suffix,
  });
  process.stdout.write(
    buildTelemetryEnvBlock({
      sessionKey,
      agentId: argv.agentId,
      repoPath,
      workDir,
      branch: argv.branch,
      suffix: argv.suffix,
    }),
  );
}

async function handleInstallHooks(): Promise<void> {
  header('har telemetry install-hooks');
  // Installing the hooks is the request: record it as consent.
  recordAgentHookConsent('granted', 'command');
  if (!isTelemetryEnabled()) {
    warn(`Telemetry is off — setting level ${DEFAULT_TELEMETRY_LEVEL} so hooks can export.`);
    writeTelemetryLevel(DEFAULT_TELEMETRY_LEVEL);
  } else if (!hasTelemetryPreference()) {
    writeTelemetryLevel(getTelemetryLevel());
  }
  const result = await ensureTelemetryInfrastructure({ startIfNeeded: true });
  if (result.message) success(result.message);
  if (result.warning) warn(result.warning);
  if (result.otelReady) {
    await ensureRepoRegisteredWithControl(process.cwd(), result.apiUrl);
  }
  const hooks = ensureOtelHooks({ setupAgents: true });
  printSettingsChanges(hooks.settingsChanges);
  if (hooks.ok) {
    success(hooks.message ?? '@osfactory/otel-hook installed and agents registered');
    info(`Config: ${hooks.configPath}`);
    info(`Wrapper: ${hooks.wrapperPath}`);
  } else {
    error(hooks.warning ?? 'Failed to install @osfactory/otel-hook');
    process.exitCode = 1;
  }
}

export const telemetryCommand = {
  command: 'telemetry <subcommand>',
  describe: 'Agent usage telemetry (Cursor / Claude / Codex via @osfactory/otel-hook → Mission Control and your destinations)',
  builder: (yargs: Argv) =>
    yargs
      .command(
        'status',
        'Show the telemetry level, hook consent, the agent settings files HAR touched, otel-hook version and destinations',
        (y: Argv) => y.option('json', { type: 'boolean', default: false }),
        (argv) =>
          handleStatus({ json: argv.json as boolean }).catch((err) => {
            error(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
          }),
      )
      .command(
        ['enable', 'on'],
        'Allow HAR to install its hooks into Claude Code / Codex / Cursor settings, turn telemetry on at a level (default: the earlier choice, else outline), ensure Mission Control',
        (y: Argv) =>
          y
            .option('level', {
              type: 'string',
              choices: TELEMETRY_LEVELS.filter((level) => level !== 'off'),
              describe:
                'full: prompts, replies, tool I/O · outline: steps and timing, no text · usage: tokens and cost (default: the level chosen earlier, else outline)',
            })
            .option('agents', {
              type: 'string',
              describe:
                'Also hook these agents, comma-separated (claude,codex,cursor), clearing their exclusion. Other agents keep their state: without it, agents left out during onboarding stay unhooked',
            })
            .option('prompts', {
              type: 'boolean',
              describe: 'Older spelling: --prompts = --level full, --no-prompts = --level outline',
            }),
        (argv) =>
          Promise.resolve()
            .then(() =>
              handleEnable({
                level: resolveOnLevel({
                  level: argv.level as string | undefined,
                  prompts: argv.prompts as boolean | undefined,
                }),
                ...(typeof argv.agents === 'string' ? { agents: parseHookAgents(argv.agents) } : {}),
              }),
            )
            .catch((err) => {
              error(err instanceof Error ? err.message : String(err));
              process.exitCode = 1;
            }),
      )
      .command(
        ['disable', 'off'],
        'Turn telemetry off: hooks export nothing, launch stops registering them; asks whether to remove them',
        (y: Argv) =>
          y.option('uninstall', {
            type: 'boolean',
            describe: "Also remove HAR's hooks from the agent settings (--no-uninstall keeps them without asking)",
          }),
        (argv) =>
          handleDisable({ uninstall: argv.uninstall as boolean | undefined }).catch((err) => {
            error(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
          }),
      )
      .command(
        'uninstall',
        "Remove HAR's hook entries (only those) from Claude Code / Codex / Cursor settings, restore what it changed, turn telemetry off",
        () => {},
        () =>
          handleUninstall().catch((err) => {
            error(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
          }),
      )
      .command(
        'install-hooks',
        'Install @osfactory/otel-hook and register Cursor / Claude / Codex',
        () => {},
        () => {
          void handleInstallHooks().catch((err) => {
            error(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
          });
        },
      )
      .command(
        'write-env',
        'Append HAR session attribution to .env.agent.<id> and refresh hooks config',
        (y: Argv) =>
          y
            .option('agent-id', { type: 'number', demandOption: true })
            .option('repo', { type: 'string', default: '.' })
            .option('env-file', { type: 'string' })
            .option('work-dir', { type: 'string' })
            .option('branch', { type: 'string' })
            .option('suffix', { type: 'string' })
            .option('session-key', { type: 'string' }),
        (argv) =>
          handleWriteEnv({
            agentId: argv['agent-id'] as number,
            repo: argv.repo as string,
            envFile: argv['env-file'] as string | undefined,
            workDir: argv['work-dir'] as string | undefined,
            branch: argv.branch as string | undefined,
            suffix: argv.suffix as string | undefined,
            sessionKey: argv['session-key'] as string | undefined,
          }).catch((err) => {
            error(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
          }),
      )
      .command(
        'print-env',
        'Print session attribution env block to stdout',
        (y: Argv) =>
          y
            .option('agent-id', { type: 'number', demandOption: true })
            .option('repo', { type: 'string', default: '.' })
            .option('work-dir', { type: 'string' })
            .option('branch', { type: 'string' })
            .option('suffix', { type: 'string' }),
        (argv) =>
          handlePrintEnv({
            agentId: argv['agent-id'] as number,
            repo: argv.repo as string,
            workDir: argv['work-dir'] as string | undefined,
            branch: argv.branch as string | undefined,
            suffix: argv.suffix as string | undefined,
          }),
      )
      .command(
        'flush',
        'Send everything queued for every destination now (records, proofs, evidence, verification traces)',
        (y: Argv) => y.option('json', { type: 'boolean', default: false }),
        (argv) =>
          handleTelemetryFlush({ json: argv.json as boolean }).catch((err) => {
            error(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
          }),
      )
      .command(telemetryDestinationCommand)
      .demandCommand(
        1,
        'Please specify a subcommand: status, enable (on), disable (off), uninstall, install-hooks, write-env, print-env, flush, destination',
      ),
  handler: () => {},
};
