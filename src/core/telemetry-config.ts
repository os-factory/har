import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseBoolean } from '../utils/parse-boolean';

/**
 * How much agent activity HAR records, from nothing to the full trajectory.
 * Each level includes everything below it. The level is the one stored
 * choice; every exporter switch (`TelemetrySignals`) is derived from it, so a
 * preference can never ask for prompts while disabling the channel that
 * carries them.
 */
export const TELEMETRY_LEVELS = ['off', 'usage', 'outline', 'full'] as const;
export type TelemetryLevel = (typeof TELEMETRY_LEVELS)[number];

/**
 * The level offered when a choice is made now: onboarding, `har env maintain`
 * asking an open consent, `har telemetry enable` on a machine without HAR's
 * hooks, and a machine with no choice yet. Outline: every step and its
 * timing, no text. A machine whose hooks an earlier HAR installed and that
 * never stored a level keeps reading as `full`, as it always did
 * (`GRANDFATHERED_TELEMETRY_LEVEL`).
 */
export const DEFAULT_TELEMETRY_LEVEL: TelemetryLevel = 'outline';

/** The level of a machine with hooks from an earlier HAR (consent `grandfathered`) and no stored level. */
export const GRANDFATHERED_TELEMETRY_LEVEL: TelemetryLevel = 'full';

/** The level a file with no stored level reads as: Full on a grandfathered machine, else the default. */
function unchosenLevel(stored: StoredPreferenceFile | undefined): TelemetryLevel {
  const hooks = stored?.agentHooks;
  const grandfathered =
    typeof hooks === 'object' && hooks !== null && !Array.isArray(hooks) &&
    (hooks as Record<string, unknown>).origin === 'grandfathered' &&
    (hooks as Record<string, unknown>).consent === 'granted';
  return grandfathered ? GRANDFATHERED_TELEMETRY_LEVEL : DEFAULT_TELEMETRY_LEVEL;
}

/**
 * Exporter switches, all derived from the level. Every agent signal comes from
 * @osfactory/otel-hook (ADR 0005 section 5): HAR turns no agent's native
 * telemetry on.
 * - `metrics`: otel-hook token metrics (`gen_ai.client.token.usage`).
 * - `traces`: otel-hook spans — one per prompt, generation and tool call. The
 *   generation spans carry each turn's tokens, which is where receivers book
 *   usage from, so the hook runs from Usage up.
 * - `logs`: otel-hook event records (session, prompt, tool, subagent,
 *   generation): the agent trajectory. They are the only channel that carries text.
 * - `prompts`: the text itself — prompts, agent replies, tool inputs and outputs.
 */
export interface TelemetrySignals {
  metrics: boolean;
  logs: boolean;
  prompts: boolean;
  traces: boolean;
}

export interface TelemetryPreference {
  enabled: boolean;
  level: TelemetryLevel;
  signals: TelemetrySignals;
  portalTrajectory?: boolean;
  /**
   * The recorded answer to "may HAR install hooks into the global settings of
   * Claude Code, Codex and Cursor" (see `agent-hook-consent.ts`). Stored here
   * as written; that module validates it.
   */
  agentHooks?: Record<string, unknown>;
  updatedAt?: string;
}

const LEVEL_SIGNALS: Record<TelemetryLevel, TelemetrySignals> = {
  off: { metrics: false, traces: false, logs: false, prompts: false },
  usage: { metrics: true, traces: true, logs: false, prompts: false },
  outline: { metrics: true, traces: true, logs: true, prompts: false },
  full: { metrics: true, traces: true, logs: true, prompts: true },
};

export interface TelemetryLevelDescription {
  level: TelemetryLevel;
  label: string;
  summary: string;
  detail: string;
}

/** User-facing wording for each level, most detailed first — shared by onboarding and `har telemetry`. */
export const TELEMETRY_LEVEL_DESCRIPTIONS: readonly TelemetryLevelDescription[] = [
  {
    level: 'full',
    label: 'Full trajectory',
    summary: 'prompts, agent replies, tool inputs and outputs',
    detail:
      "Everything in Outline plus the text: your prompts, the agent's replies and each tool call's input and output.",
  },
  {
    level: 'outline',
    label: 'Outline',
    summary: 'every step and its timing, no text',
    detail:
      'Usage plus the trajectory: one row per prompt, generation, tool call and subagent with its timing and outcome — no prompt or tool text.',
  },
  {
    level: 'usage',
    label: 'Usage only',
    summary: 'tokens and cost',
    detail:
      'Tokens per turn and per subagent from the agent hook, priced by the receiver. No trajectory and no text.',
  },
  {
    level: 'off',
    label: 'Off',
    summary: 'record nothing',
    detail: 'No agent telemetry is recorded. Runs, slots and verification still sync.',
  },
];

export function describeTelemetryLevel(level: TelemetryLevel): TelemetryLevelDescription {
  return TELEMETRY_LEVEL_DESCRIPTIONS.find((entry) => entry.level === level)!;
}

export function isTelemetryLevel(value: unknown): value is TelemetryLevel {
  return typeof value === 'string' && (TELEMETRY_LEVELS as readonly string[]).includes(value);
}

/** Exporter switches for a level. */
export function signalsForLevel(level: TelemetryLevel): TelemetrySignals {
  return { ...LEVEL_SIGNALS[level] };
}

/** True when `level` records at least as much as `minimum`. */
export function levelIncludes(level: TelemetryLevel, minimum: TelemetryLevel): boolean {
  return TELEMETRY_LEVELS.indexOf(level) >= TELEMETRY_LEVELS.indexOf(minimum);
}

/**
 * Accept a level, plus the spellings older flags used: `on` meant everything,
 * `on-no-prompts` meant everything but the text.
 */
export function parseTelemetryLevel(raw: unknown): TelemetryLevel | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  if (isTelemetryLevel(value)) return value;
  if (value === 'on') return 'full';
  if (value === 'on-no-prompts') return 'outline';
  return undefined;
}

/**
 * The level a pre-level preference file meant. Missing signals defaulted to on.
 * `prompts: true` always meant "record the text" — so a file that also turned
 * `logs` off (which silently dropped all text) is read as `full`.
 */
function levelFromLegacySignals(
  enabled: boolean,
  signals: Partial<TelemetrySignals> | undefined,
): TelemetryLevel {
  if (!enabled) return 'off';
  if (signals?.prompts !== false) return 'full';
  if (signals?.traces !== false || signals?.logs !== false) return 'outline';
  return signals?.metrics !== false ? 'usage' : 'off';
}

function getPreferencePath(): string {
  if (process.env.HAR_TELEMETRY_CONFIG_PATH) {
    return path.resolve(process.env.HAR_TELEMETRY_CONFIG_PATH);
  }
  return path.join(os.homedir(), '.har', 'telemetry.json');
}

function preferenceFor(
  level: TelemetryLevel,
  rest: Pick<TelemetryPreference, 'portalTrajectory' | 'agentHooks' | 'updatedAt'> = {},
): TelemetryPreference {
  return {
    enabled: level !== 'off',
    level,
    signals: signalsForLevel(level),
    ...(rest.portalTrajectory ? { portalTrajectory: true } : {}),
    ...(rest.agentHooks ? { agentHooks: rest.agentHooks } : {}),
    ...(rest.updatedAt ? { updatedAt: rest.updatedAt } : {}),
  };
}

type StoredPreferenceFile = {
  enabled?: unknown;
  level?: unknown;
  signals?: Partial<TelemetrySignals>;
  portalTrajectory?: unknown;
  agentHooks?: unknown;
  updatedAt?: unknown;
};

/** The preference file as stored, or undefined when there is none (or it does not parse). */
function readStoredFile(): StoredPreferenceFile | undefined {
  const preferencePath = getPreferencePath();
  try {
    if (!fs.existsSync(preferencePath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(preferencePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as StoredPreferenceFile) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a stored file holds a level choice (a level, or the older `enabled` / `signals`). */
function storesLevel(stored: StoredPreferenceFile | undefined): boolean {
  return (
    stored !== undefined &&
    (isTelemetryLevel(stored.level) ||
      typeof stored.enabled === 'boolean' ||
      (typeof stored.signals === 'object' && stored.signals !== null))
  );
}

/**
 * The preference in effect. While nobody chose a level (no file, or a file
 * holding only the agent-hook consent), the level reads as the default:
 * nothing is persisted for it, and `hasTelemetryPreference()` stays false.
 */
export function readTelemetryPreference(): TelemetryPreference {
  const parsed = readStoredFile();
  if (!parsed) return preferenceFor(DEFAULT_TELEMETRY_LEVEL);
  const level = isTelemetryLevel(parsed.level)
    ? parsed.level
    : storesLevel(parsed)
      ? levelFromLegacySignals(parsed.enabled !== false, parsed.signals)
      : unchosenLevel(parsed);
  return preferenceFor(level, {
    portalTrajectory: parsed.portalTrajectory === true,
    agentHooks:
      parsed.agentHooks && typeof parsed.agentHooks === 'object' && !Array.isArray(parsed.agentHooks)
        ? (parsed.agentHooks as Record<string, unknown>)
        : undefined,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
  });
}

function persist(preference: TelemetryPreference): TelemetryPreference {
  const preferencePath = getPreferencePath();
  fs.mkdirSync(path.dirname(preferencePath), { recursive: true });
  fs.writeFileSync(preferencePath, JSON.stringify(preference, null, 2) + '\n');
  return preference;
}

/**
 * Store fields other than the level. While no level was chosen the file gets
 * only those fields, never `enabled` / `level` / `signals`: recording the
 * hook consent (or a grandfathered one) is no telemetry choice.
 */
function persistKeepingLevel(
  rest: Pick<TelemetryPreference, 'portalTrajectory' | 'agentHooks' | 'updatedAt'>,
): TelemetryPreference {
  const current = readTelemetryPreference();
  const next = preferenceFor(current.level, rest);
  if (hasTelemetryPreference()) return persist(next);
  const withoutLevel = {
    ...(next.portalTrajectory ? { portalTrajectory: true } : {}),
    ...(next.agentHooks ? { agentHooks: next.agentHooks } : {}),
    ...(next.updatedAt ? { updatedAt: next.updatedAt } : {}),
  };
  const preferencePath = getPreferencePath();
  fs.mkdirSync(path.dirname(preferencePath), { recursive: true });
  fs.writeFileSync(preferencePath, JSON.stringify(withoutLevel, null, 2) + '\n');
  return next;
}

/**
 * Store a telemetry level. It replaces the previous choice outright — no
 * signal from an earlier preference survives, so `full` always means full.
 */
export function writeTelemetryLevel(level: TelemetryLevel): TelemetryPreference {
  const current = readTelemetryPreference();
  return persist(
    preferenceFor(level, {
      portalTrajectory: current.portalTrajectory,
      agentHooks: current.agentHooks,
      updatedAt: new Date().toISOString(),
    }),
  );
}

/**
 * Store the agent-hook consent record next to the level, keeping the level as
 * it is. With no level chosen yet, none is written (see `persistKeepingLevel`).
 */
export function writeAgentHooksRecord(record: Record<string, unknown>): TelemetryPreference {
  const current = readTelemetryPreference();
  return persistKeepingLevel({
    portalTrajectory: current.portalTrajectory,
    agentHooks: record,
    updatedAt: current.updatedAt,
  });
}

/**
 * True when someone chose a level: onboarding, `har env maintain`, `har
 * telemetry enable|disable`, or a `--telemetry` flag. Reading the preference
 * never persists the default, so a machine where nobody answered has none.
 */
export function hasTelemetryPreference(): boolean {
  return storesLevel(readStoredFile());
}

/**
 * The level to offer or turn on when none is named: the one chosen on this
 * machine (telemetry is machine-wide), else the default. Never `off`.
 */
export function preferredTelemetryLevel(): TelemetryLevel {
  const stored = hasTelemetryPreference() ? readTelemetryPreference().level : DEFAULT_TELEMETRY_LEVEL;
  return stored === 'off' ? DEFAULT_TELEMETRY_LEVEL : stored;
}

/**
 * The level to keep when nobody is asked (`--yes`, no terminal, `har
 * telemetry enable` without `--level`): what this machine records now —
 * the stored level, Full on a grandfathered machine with none stored — else
 * the default. Never `off`.
 */
export function currentTelemetryLevelOrDefault(): TelemetryLevel {
  const level = readTelemetryPreference().level;
  return level === 'off' ? DEFAULT_TELEMETRY_LEVEL : level;
}

/**
 * Effective level. `HAR_TELEMETRY` wins over ~/.har/telemetry.json: a level
 * name sets it, `0`/`off` turns it off, `1`/`on` re-enables a stored `off` as
 * the default level.
 */
export function getTelemetryLevel(): TelemetryLevel {
  const stored = readTelemetryPreference().level;
  const raw = process.env.HAR_TELEMETRY?.trim().toLowerCase();
  if (!raw) return stored;
  if (isTelemetryLevel(raw)) return raw;
  const toggle = parseBoolean(raw);
  if (toggle === false) return 'off';
  if (toggle === true) return stored === 'off' ? DEFAULT_TELEMETRY_LEVEL : stored;
  return stored;
}

/** Effective telemetry flag: anything above `off`. */
export function isTelemetryEnabled(): boolean {
  return getTelemetryLevel() !== 'off';
}

/** Effective exporter switches for the effective level. */
export function getTelemetrySignals(): TelemetrySignals {
  return signalsForLevel(getTelemetryLevel());
}

export function getTelemetryPreferencePath(): string {
  return getPreferencePath();
}

export function isPortalTrajectoryEnabled(): boolean {
  if (!isTelemetryEnabled()) return false;
  const envOverride = parseBoolean(process.env.HAR_PORTAL_TRAJECTORY);
  if (envOverride !== undefined) return envOverride;
  return readTelemetryPreference().portalTrajectory === true;
}

export function writePortalTrajectoryPreference(enabled: boolean): TelemetryPreference {
  const current = readTelemetryPreference();
  return persistKeepingLevel({
    portalTrajectory: enabled,
    agentHooks: current.agentHooks,
    updatedAt: new Date().toISOString(),
  });
}
