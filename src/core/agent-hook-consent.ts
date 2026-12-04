import * as fs from 'fs';
import { claudeManagedKeysPath } from './claude-native-telemetry';
import { agentSettingsFiles, inspectAgentSettings, tildePath, type AgentSettingsAgent } from './agent-settings';
import { getOtelHooksHome } from './otel-hooks';
import { readTelemetryPreference, writeAgentHooksRecord } from './telemetry-config';

/**
 * Consent to install HAR's telemetry hooks into the global settings of
 * Claude Code (`~/.claude/settings.json`), Codex (`~/.codex/hooks.json`) and
 * Cursor (`~/.cursor/hooks.json`). One answer per machine, stored in
 * `~/.har/telemetry.json` under `agentHooks`.
 *
 * - `granted`: HAR may add and update its hook entries in those files.
 * - `declined`: HAR never writes them.
 * - `unset`: nobody answered yet; HAR does not write them either, and
 *   `har env launch` says how to enable telemetry.
 *
 * Every answer records where it came from (`origin`), so a later flow can
 * tell an explicit choice from an inferred one: a machine that already ran
 * HAR's hooks before consent existed is recorded as `granted` with origin
 * `grandfathered`, and `har env maintain` / `har onboard` can ask again and
 * record the real answer with their own origin.
 */

export const AGENT_HOOK_CONSENT_STATES = ['granted', 'declined', 'unset'] as const;
export type AgentHookConsentState = (typeof AGENT_HOOK_CONSENT_STATES)[number];

/**
 * Who recorded the answer:
 * - `command`: `har telemetry enable|disable|uninstall` (or their old names).
 * - `grandfathered`: inferred from hooks a HAR without consent installed.
 * - `onboard` / `maintain`: the questions in `har onboard` and `har env maintain`,
 *   or their `--telemetry` flag.
 * - `onboard-yes`: `har onboard --yes` took the documented default (on) for a
 *   machine where nobody had answered. Nobody was asked, so a later
 *   interactive `har onboard` / `har env maintain` asks again.
 */
export const AGENT_HOOK_CONSENT_ORIGINS = ['command', 'grandfathered', 'onboard', 'onboard-yes', 'maintain'] as const;
export type AgentHookConsentOrigin = (typeof AGENT_HOOK_CONSENT_ORIGINS)[number];

export interface AgentHookConsent {
  state: AgentHookConsentState;
  origin?: AgentHookConsentOrigin;
  recordedAt?: string;
  /** For `grandfathered`: where HAR's hooks were found. */
  detectedIn?: string[];
  /**
   * Agents the user left out when granting (onboarding's "agents to set up"):
   * HAR writes no hook into their settings. An agent installed later is not
   * in this list, so it gets its hooks like any other.
   */
  skipAgents?: AgentSettingsAgent[];
}

const SETTINGS_AGENTS: readonly AgentSettingsAgent[] = ['claude', 'codex', 'cursor'];
const AGENT_ORDER = SETTINGS_AGENTS;

function isSettingsAgent(value: unknown): value is AgentSettingsAgent {
  return typeof value === 'string' && (SETTINGS_AGENTS as readonly string[]).includes(value);
}

/** The one line `har env launch` prints while consent is unset. */
export const AGENT_HOOKS_NOT_INSTALLED_NOTICE =
  'Telemetry hooks are not installed in Claude Code / Codex / Cursor settings (not enabled on this machine). Enable: har telemetry enable';

function isState(value: unknown): value is 'granted' | 'declined' {
  return value === 'granted' || value === 'declined';
}

function isOrigin(value: unknown): value is AgentHookConsentOrigin {
  return typeof value === 'string' && (AGENT_HOOK_CONSENT_ORIGINS as readonly string[]).includes(value);
}

/** The recorded answer, as stored. Never infers anything and never writes. */
export function readAgentHookConsent(): AgentHookConsent {
  const record = readTelemetryPreference().agentHooks;
  if (!record || !isState(record.consent)) return { state: 'unset' };
  return {
    state: record.consent,
    ...(isOrigin(record.origin) ? { origin: record.origin } : {}),
    ...(typeof record.recordedAt === 'string' ? { recordedAt: record.recordedAt } : {}),
    ...(Array.isArray(record.detectedIn)
      ? { detectedIn: record.detectedIn.filter((item): item is string => typeof item === 'string') }
      : {}),
    ...(Array.isArray(record.skipAgents) && record.skipAgents.some(isSettingsAgent)
      ? { skipAgents: record.skipAgents.filter(isSettingsAgent) }
      : {}),
  };
}

/**
 * Record an answer. Replaces any earlier one, grandfathered or not. The agents
 * left out (`skipAgents`) are a separate choice: a caller that names them
 * replaces the list (an empty list clears it); one that does not (`har
 * telemetry enable` without `--agents`, `disable`, maintain) keeps it, so a
 * later grant never hooks an agent the user left out.
 */
export function recordAgentHookConsent(
  state: 'granted' | 'declined',
  origin: AgentHookConsentOrigin,
  detail: { detectedIn?: string[]; skipAgents?: readonly AgentSettingsAgent[] } = {},
): AgentHookConsent {
  const skipAgents = (detail.skipAgents ?? readAgentHookConsent().skipAgents ?? []).filter(isSettingsAgent);
  const consent: AgentHookConsent = {
    state,
    origin,
    recordedAt: new Date().toISOString(),
    ...(detail.detectedIn && detail.detectedIn.length > 0 ? { detectedIn: detail.detectedIn } : {}),
    ...(skipAgents.length > 0 ? { skipAgents } : {}),
  };
  writeAgentHooksRecord({
    consent: state,
    origin,
    recordedAt: consent.recordedAt,
    ...(consent.detectedIn ? { detectedIn: consent.detectedIn } : {}),
    ...(consent.skipAgents ? { skipAgents: consent.skipAgents } : {}),
  });
  return consent;
}

/**
 * Change only the agents left out, keeping the recorded answer, its origin
 * and its date. Nothing is written while consent is unset: there is no
 * answer to attach the list to (the repository's manifest still records
 * that the agents question was answered).
 */
export function recordSkippedAgents(skipAgents: readonly AgentSettingsAgent[]): AgentHookConsent {
  const current = readAgentHookConsent();
  if (current.state === 'unset') return current;
  const skip = AGENT_ORDER.filter((agent) => skipAgents.includes(agent));
  const next: AgentHookConsent = {
    state: current.state,
    ...(current.origin ? { origin: current.origin } : {}),
    ...(current.recordedAt ? { recordedAt: current.recordedAt } : {}),
    ...(current.detectedIn ? { detectedIn: current.detectedIn } : {}),
    ...(skip.length > 0 ? { skipAgents: skip } : {}),
  };
  writeAgentHooksRecord({
    consent: next.state,
    ...(next.origin ? { origin: next.origin } : {}),
    ...(next.recordedAt ? { recordedAt: next.recordedAt } : {}),
    ...(next.detectedIn ? { detectedIn: next.detectedIn } : {}),
    ...(next.skipAgents ? { skipAgents: next.skipAgents } : {}),
  });
  return next;
}

/**
 * Where an earlier HAR left its telemetry in the agent settings: files with a
 * HAR hook entry, and the Claude settings when HAR 1.x's `env` block record
 * is still there. Read-only.
 */
export function detectExistingHarHooks(hooksHome = getOtelHooksHome()): string[] {
  const found = inspectAgentSettings()
    .filter((file) => file.harHookEvents.length > 0)
    .map((file) => file.path);
  const claude = agentSettingsFiles()[0].path;
  if (!found.includes(claude) && fs.existsSync(claudeManagedKeysPath(hooksHome))) found.unshift(claude);
  return found;
}

/**
 * The answer that applies now. While unset, a machine where an earlier HAR
 * already installed its hooks counts as granted: that is recorded (origin
 * `grandfathered`) so its telemetry keeps working and a later question can
 * tell it apart from an explicit yes.
 */
export function resolveAgentHookConsent(hooksHome = getOtelHooksHome()): AgentHookConsent {
  const recorded = readAgentHookConsent();
  if (recorded.state !== 'unset') return recorded;
  const detectedIn = detectExistingHarHooks(hooksHome);
  if (detectedIn.length === 0) return recorded;
  return recordAgentHookConsent('granted', 'grandfathered', { detectedIn });
}

/** One line for `har telemetry status`. */
export function describeAgentHookConsent(consent: AgentHookConsent): string {
  if (consent.state === 'unset') return 'not enabled on this machine — hooks are not installed (har telemetry enable)';
  const when = consent.recordedAt ? ` ${consent.recordedAt}` : '';
  if (consent.origin === 'grandfathered') {
    const where = (consent.detectedIn ?? []).map(tildePath).join(', ');
    return `granted (kept from an earlier HAR install${where ? `: hooks found in ${where}` : ''}; recorded${when})`;
  }
  const by =
    consent.origin === 'command'
      ? 'har telemetry'
      : consent.origin === 'onboard-yes'
        ? 'har onboard --yes, without a question'
        : consent.origin
          ? `har ${consent.origin === 'maintain' ? 'env maintain' : consent.origin}`
          : 'unknown';
  return `${consent.state} (by ${by}${when ? `,${when}` : ''})`;
}
