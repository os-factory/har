import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { jsonEqual, renderJsonLike } from '../utils/json-document';
import { isClaudeSubagentHookCommand } from './claude-subagent-hook';

/**
 * The global agent settings files HAR edits to register its telemetry hooks,
 * and the record of every edit: which files HAR touched, a copy of each as it
 * was before HAR's first edit, and what HAR removed from it.
 *
 * - Every edit goes through {@link trackAgentSettingsEdit}, which takes the
 *   backup and returns a diff-style description of what changed.
 * - {@link uninstallAgentHooks} removes the hook entries HAR added — and only
 *   those — and puts the file back byte for byte when nothing else changed.
 *
 * Layout under `~/.har/agent-settings/` (`HAR_AGENT_SETTINGS_HOME`):
 * - `ledger.json`: one entry per file HAR touched.
 * - `backups/<agent>-<file>`: the file as it was before HAR's first edit.
 */

export type AgentSettingsAgent = 'claude' | 'codex' | 'cursor';

export interface AgentSettingsFile {
  agent: AgentSettingsAgent;
  /** Product name for messages: Claude Code, Codex, Cursor. */
  label: string;
  path: string;
}

/**
 * The home directory the agents' global settings live under: the one place
 * HAR resolves it. `HAR_AGENT_HOME` moves it (tests set it in
 * `tests/jest-setup.ts`, so no test can reach the real `~/.claude`,
 * `~/.codex` or `~/.cursor`); otherwise it is the user's home.
 */
export function agentHome(): string {
  if (process.env.HAR_AGENT_HOME) return path.resolve(process.env.HAR_AGENT_HOME);
  return os.homedir();
}

/** The global settings file of each agent HAR registers hooks with. */
export function agentSettingsFiles(home = agentHome()): AgentSettingsFile[] {
  return [
    {
      agent: 'claude',
      label: 'Claude Code',
      path: path.join(home, '.claude', 'settings.json'),
    },
    {
      agent: 'codex',
      label: 'Codex',
      path: path.join(home, '.codex', 'hooks.json'),
    },
    {
      agent: 'cursor',
      label: 'Cursor',
      path: path.join(home, '.cursor', 'hooks.json'),
    },
  ];
}

/**
 * The agents installed on this machine: those whose home directory
 * (`~/.claude`, `~/.codex`, `~/.cursor`) exists. Each agent creates it on its
 * first run, so an agent installed later is found by the next `har env
 * launch` or `har telemetry enable`. HAR writes global hooks only for these
 * (so it never creates `~/.cursor` on a machine without Cursor), and the
 * provider question of `har onboard` pre-selects from the same list.
 */
export function detectInstalledAgents(home = agentHome()): AgentSettingsFile[] {
  return agentSettingsFiles(home).filter((file) => fs.existsSync(path.dirname(file.path)));
}

/** Whether one agent is installed on this machine (see `detectInstalledAgents`). */
export function isAgentInstalled(agent: AgentSettingsAgent, home = agentHome()): boolean {
  return detectInstalledAgents(home).some((file) => file.agent === agent);
}

export function getAgentSettingsHome(): string {
  if (process.env.HAR_AGENT_SETTINGS_HOME) return path.resolve(process.env.HAR_AGENT_SETTINGS_HOME);
  return path.join(os.homedir(), '.har', 'agent-settings');
}

function ledgerPath(): string {
  return path.join(getAgentSettingsHome(), 'ledger.json');
}

/**
 * A hook command HAR registered: the otel-hook wrapper under `~/.har/otel-hooks`,
 * otel-hook itself, or the Python hooks HAR 1.x installed before it.
 */
export function isHarHookCommand(command: string, wrapperPath?: string): boolean {
  if (command.includes('otel-hook') || command.includes('otel_hook.py') || command.includes('opentelemetry-hooks')) {
    return true;
  }
  return wrapperPath !== undefined && command.includes(wrapperPath);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A hook handler HAR owns: otel-hook marks its entries by name or by command; the subagent launch hook by its script. */
function isHarHandler(handler: unknown): boolean {
  if (!isPlainObject(handler)) return false;
  if (handler.name === 'otel-hook') return true;
  if (typeof handler.command !== 'string') return false;
  return isHarHookCommand(handler.command) || isClaudeSubagentHookCommand(handler.command);
}

/**
 * Every hook command in a settings document, with the events it runs on.
 * Handles both shapes: nested groups (`{ matcher, hooks: [handler] }`, Claude
 * Code and Codex) and flat handlers (Cursor).
 */
function hookCommands(document: unknown, only?: (handler: unknown) => boolean): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!isPlainObject(document) || !isPlainObject(document.hooks)) return out;
  const add = (event: string, handler: unknown) => {
    if (!isPlainObject(handler) || (only && !only(handler))) return;
    const command = typeof handler.command === 'string' ? handler.command : String(handler.name ?? '(no command)');
    const events = out.get(command) ?? [];
    if (!events.includes(event)) events.push(event);
    out.set(command, events);
  };
  for (const [event, list] of Object.entries(document.hooks)) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (isPlainObject(entry) && Array.isArray(entry.hooks)) {
        for (const handler of entry.hooks) add(event, handler);
      } else {
        add(event, entry);
      }
    }
  }
  return out;
}

/** The events a document runs a HAR hook on. */
export function harHookEvents(document: unknown): string[] {
  const events = new Set<string>();
  for (const list of hookCommands(document, isHarHandler).values()) for (const event of list) events.add(event);
  return [...events];
}

/**
 * The document without HAR's hook entries. A group or event list left empty
 * by the removal goes too; one that was empty already stays.
 */
export function removeHarHooks(document: Record<string, unknown>): {
  document: Record<string, unknown>;
  events: string[];
} {
  if (!isPlainObject(document.hooks)) return { document, events: [] };
  const hooks: Record<string, unknown> = {};
  const events: string[] = [];
  for (const [event, list] of Object.entries(document.hooks)) {
    if (!Array.isArray(list)) {
      hooks[event] = list;
      continue;
    }
    let removed = false;
    const kept: unknown[] = [];
    for (const entry of list) {
      if (isPlainObject(entry) && Array.isArray(entry.hooks)) {
        const handlers = entry.hooks.filter((handler) => !isHarHandler(handler));
        if (handlers.length === entry.hooks.length) {
          kept.push(entry);
          continue;
        }
        removed = true;
        if (handlers.length > 0) kept.push({ ...entry, hooks: handlers });
      } else if (isHarHandler(entry)) {
        removed = true;
      } else {
        kept.push(entry);
      }
    }
    if (removed) events.push(event);
    if (!removed || kept.length > 0) hooks[event] = removed ? kept : list;
  }
  return { document: { ...document, hooks }, events };
}

// ---------------------------------------------------------------------------
// Ledger and backups
// ---------------------------------------------------------------------------

export interface AgentSettingsLedgerEntry {
  agent: AgentSettingsAgent;
  firstTouchedAt: string;
  lastTouchedAt: string;
  /** False when HAR created the file. */
  existedBefore: boolean;
  /** False when HAR created the directory it is in (e.g. `~/.cursor`). */
  dirExistedBefore: boolean;
  /** The file before HAR's first edit, when it existed. */
  backup?: string;
  /**
   * The backup already held HAR telemetry (hooks or the 1.x `env` block): the
   * file was first edited by a HAR older than this ledger, so the backup is
   * not the state before HAR and is never restored as such.
   */
  backupHasHar: boolean;
  /** What HAR removed from the file (the 1.x Claude Code `env` keys), for uninstall to report. */
  removedByHar?: { env: Record<string, string>; at: string };
}

interface Ledger {
  version: 1;
  files: Record<string, AgentSettingsLedgerEntry>;
}

export function readAgentSettingsLedger(): Ledger {
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8')) as Partial<Ledger>;
    if (parsed && isPlainObject(parsed.files)) return { version: 1, files: parsed.files };
  } catch {
    // none yet, or unreadable: start over
  }
  return { version: 1, files: {} };
}

function writeLedger(ledger: Ledger): void {
  fs.mkdirSync(getAgentSettingsHome(), { recursive: true });
  fs.writeFileSync(ledgerPath(), `${JSON.stringify(ledger, null, 2)}\n`);
}

function backupPathFor(file: AgentSettingsFile): string {
  return path.join(getAgentSettingsHome(), 'backups', `${file.agent}-${path.basename(file.path)}`);
}

function readText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parseObject(raw: string | null): Record<string, unknown> | null | 'invalid' {
  if (raw === null || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : 'invalid';
  } catch {
    return 'invalid';
  }
}

export interface AgentSettingsSnapshot {
  files: AgentSettingsFile[];
  before: Map<string, { raw: string | null; dirExisted: boolean }>;
}

export function snapshotAgentSettings(files = agentSettingsFiles()): AgentSettingsSnapshot {
  const before = new Map<string, { raw: string | null; dirExisted: boolean }>();
  for (const file of files) {
    before.set(file.path, {
      raw: readText(file.path),
      dirExisted: fs.existsSync(path.dirname(file.path)),
    });
  }
  return { files, before };
}

export interface AgentSettingsChange {
  file: AgentSettingsFile;
  before: string | null;
  after: string | null;
  /** Set when this edit took the backup (HAR's first edit of the file). */
  backup?: string;
}

/**
 * Record what changed since `snapshot`: the first time HAR changes a file,
 * keep its previous bytes as the backup. Returns the files that changed.
 */
export function recordAgentSettingsEdits(
  snapshot: AgentSettingsSnapshot,
  options: { legacyClaudeEnv?: boolean } = {},
): AgentSettingsChange[] {
  const changes: AgentSettingsChange[] = [];
  let ledger: Ledger | null = null;
  const now = new Date().toISOString();
  for (const file of snapshot.files) {
    const before = snapshot.before.get(file.path);
    if (!before) continue;
    const after = readText(file.path);
    if (after === before.raw) continue;
    ledger ??= readAgentSettingsLedger();
    const existing = ledger.files[file.path];
    const change: AgentSettingsChange = { file, before: before.raw, after };
    if (existing) {
      existing.lastTouchedAt = now;
    } else {
      let backup: string | undefined;
      if (before.raw !== null) {
        backup = backupPathFor(file);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.writeFileSync(backup, before.raw);
        change.backup = backup;
      }
      const parsed = parseObject(before.raw);
      const hadHooks = parsed !== null && parsed !== 'invalid' && harHookEvents(parsed).length > 0;
      ledger.files[file.path] = {
        agent: file.agent,
        firstTouchedAt: now,
        lastTouchedAt: now,
        existedBefore: before.raw !== null,
        dirExistedBefore: before.dirExisted,
        ...(backup ? { backup } : {}),
        backupHasHar: hadHooks || (file.agent === 'claude' && options.legacyClaudeEnv === true),
      };
    }
    changes.push(change);
  }
  if (ledger) writeLedger(ledger);
  return changes;
}

/** Run `edit`, which may write agent settings files, and record what it changed. */
export function trackAgentSettingsEdit<T>(
  edit: () => T,
  options: { files?: AgentSettingsFile[]; legacyClaudeEnv?: boolean } = {},
): { result: T; changes: AgentSettingsChange[] } {
  const snapshot = snapshotAgentSettings(options.files ?? agentSettingsFiles());
  const record = () => recordAgentSettingsEdits(snapshot, { legacyClaudeEnv: options.legacyClaudeEnv });
  let result: T;
  try {
    result = edit();
  } catch (err) {
    // Record even a partial edit: a file changed before a failure is still changed.
    record();
    throw err;
  }
  return { result, changes: record() };
}

/** Note the 1.x Claude Code `env` keys HAR removed, so uninstall can say so. */
export function recordRemovedClaudeEnv(settingsPath: string, env: Record<string, string>): void {
  if (Object.keys(env).length === 0) return;
  const ledger = readAgentSettingsLedger();
  const entry = ledger.files[settingsPath];
  if (!entry) return;
  entry.removedByHar = {
    env: { ...(entry.removedByHar?.env ?? {}), ...env },
    at: new Date().toISOString(),
  };
  writeLedger(ledger);
}

// ---------------------------------------------------------------------------
// Diff-style description
// ---------------------------------------------------------------------------

function tildify(text: string, home = agentHome()): string {
  return home && home !== '/' ? text.split(home).join('~') : text;
}

/**
 * What changed between two versions of a settings file, one line per change,
 * prefixed like a diff: `+` added, `-` removed, `~` changed. Hook entries are
 * listed by command with the events they run on; other keys by name (and the
 * `env` block per variable) — values are never printed.
 */
export function diffAgentSettings(before: string | null, after: string | null): string[] {
  if (before === after) return [];
  const left = parseObject(before);
  const right = parseObject(after);
  if (left === 'invalid' || right === 'invalid') return ['~ rewritten (not valid JSON on one side)'];
  const lines: string[] = [];
  if (before === null) lines.push('+ (file created)');
  const beforeHooks = hookCommands(left);
  const afterHooks = hookCommands(right);
  for (const command of new Set([...beforeHooks.keys(), ...afterHooks.keys()])) {
    const was = beforeHooks.get(command) ?? [];
    const now = afterHooks.get(command) ?? [];
    const added = now.filter((event) => !was.includes(event));
    const removed = was.filter((event) => !now.includes(event));
    if (removed.length > 0) lines.push(`- hook on ${removed.join(', ')}: ${tildify(command)}`);
    if (added.length > 0) lines.push(`+ hook on ${added.join(', ')}: ${tildify(command)}`);
  }
  const l = left ?? {};
  const r = right ?? {};
  for (const key of new Set([...Object.keys(l), ...Object.keys(r)])) {
    if (key === 'hooks') {
      if (key in l && !(key in r)) lines.push('- hooks (now empty)');
      else if (!(key in l) && key in r && beforeHooks.size === 0 && afterHooks.size === 0) lines.push('+ hooks');
      continue;
    }
    if (!(key in r)) lines.push(`- ${key}`);
    else if (!(key in l)) lines.push(`+ ${key}`);
    else if (!jsonEqual(l[key], r[key])) {
      if (isPlainObject(l[key]) && isPlainObject(r[key])) {
        const a = l[key] as Record<string, unknown>;
        const b = r[key] as Record<string, unknown>;
        for (const sub of new Set([...Object.keys(a), ...Object.keys(b)])) {
          if (!(sub in b)) lines.push(`- ${key}.${sub}`);
          else if (!(sub in a)) lines.push(`+ ${key}.${sub}`);
          else if (!jsonEqual(a[sub], b[sub])) lines.push(`~ ${key}.${sub}`);
        }
      } else {
        lines.push(`~ ${key}`);
      }
    }
  }
  if (after === null) lines.push('- (file deleted)');
  if (lines.length === 0) lines.push('~ formatting only');
  return lines;
}

/** The message HAR prints for its own edits: one header per file, then the diff. */
export function describeAgentSettingsChanges(changes: AgentSettingsChange[]): string[] {
  const out: string[] = [];
  for (const change of changes) {
    out.push(`Changed ${tildify(change.file.path)} (${change.file.label}):`);
    for (const line of diffAgentSettings(change.before, change.after)) out.push(`  ${line}`);
    if (change.backup) out.push(`  original kept at ${tildify(change.backup)} — undo: har telemetry uninstall`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------

export interface AgentSettingsInspection {
  agent: AgentSettingsAgent;
  label: string;
  path: string;
  exists: boolean;
  /** Events a HAR hook runs on in the file now. */
  harHookEvents: string[];
  /** Set when HAR has edited the file (since the ledger exists). */
  touched?: AgentSettingsLedgerEntry;
  invalid?: boolean;
}

export function inspectAgentSettings(files = agentSettingsFiles()): AgentSettingsInspection[] {
  const ledger = readAgentSettingsLedger();
  return files.map((file) => {
    const raw = readText(file.path);
    const parsed = parseObject(raw);
    return {
      agent: file.agent,
      label: file.label,
      path: file.path,
      exists: raw !== null,
      harHookEvents: parsed && parsed !== 'invalid' ? harHookEvents(parsed) : [],
      ...(ledger.files[file.path] ? { touched: ledger.files[file.path] } : {}),
      ...(parsed === 'invalid' ? { invalid: true } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// Uninstall
// ---------------------------------------------------------------------------

export type AgentSettingsUninstallStatus =
  /** Back to the exact bytes it had before HAR's first edit. */
  | 'restored'
  /** HAR created it and nothing else is in it: deleted. */
  | 'deleted'
  /** HAR's entries removed; everything else kept in the file's own style. */
  | 'cleaned'
  /** Nothing of HAR's in it. */
  | 'unchanged'
  | 'absent'
  /** Not valid JSON: left untouched. */
  | 'skipped';

export interface AgentSettingsUninstallResult {
  file: AgentSettingsFile;
  status: AgentSettingsUninstallStatus;
  /** Diff-style lines of what changed. */
  diff: string[];
  /** Events HAR's hooks were removed from. */
  events: string[];
  /** Keys HAR removed earlier and did not put back (the 1.x Claude Code `env` block). */
  notRestored?: Record<string, string>;
}

/**
 * Drop the containers HAR's registration created and that are empty now: the
 * `hooks` object, and Cursor's `version: 1` when it is all that is left.
 * Anything the file had before HAR (per the backup) stays.
 */
function pruneHarContainers(
  file: AgentSettingsFile,
  document: Record<string, unknown>,
  backup: Record<string, unknown> | null,
): Record<string, unknown> {
  const next = { ...document };
  const keptByBackup = (key: string) => backup !== null && key in backup;
  if (isPlainObject(next.hooks) && Object.keys(next.hooks).length === 0 && !keptByBackup('hooks')) delete next.hooks;
  if (file.agent === 'cursor' && Object.keys(next).length === 1 && next.version === 1 && !keptByBackup('version')) {
    delete next.version;
  }
  return next;
}

function uninstallOne(
  file: AgentSettingsFile,
  entry: AgentSettingsLedgerEntry | undefined,
): AgentSettingsUninstallResult {
  const notRestored = entry?.removedByHar?.env;
  const base = { file, ...(notRestored ? { notRestored } : {}) };
  const raw = readText(file.path);
  if (raw === null) return { ...base, status: 'absent', diff: [], events: [] };
  const parsed = parseObject(raw);
  if (parsed === 'invalid') return { ...base, status: 'skipped', diff: [], events: [] };
  const current = parsed ?? {};
  const { document: stripped, events } = removeHarHooks(current);

  const backupRaw = entry?.backup ? readText(entry.backup) : null;
  const backupParsed = parseObject(backupRaw);
  const backupDoc = backupParsed && backupParsed !== 'invalid' ? backupParsed : null;
  const pristine = entry !== undefined && !entry.backupHasHar;
  const cleaned = pruneHarContainers(file, stripped, pristine ? backupDoc : null);

  if (events.length === 0 && jsonEqual(cleaned, current)) return { ...base, status: 'unchanged', diff: [], events };

  if (pristine && !entry.existedBefore && Object.keys(cleaned).length === 0) {
    fs.rmSync(file.path, { force: true });
    const dir = path.dirname(file.path);
    if (!entry.dirExistedBefore) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // not empty: something else lives there now
      }
    }
    return {
      ...base,
      status: 'deleted',
      diff: diffAgentSettings(raw, null),
      events,
    };
  }

  let next: string;
  let status: AgentSettingsUninstallStatus;
  if (pristine && backupRaw !== null && backupDoc !== null && jsonEqual(cleaned, backupDoc)) {
    next = backupRaw;
    status = 'restored';
  } else {
    next = renderJsonLike(raw, cleaned);
    status = 'cleaned';
  }
  if (next !== raw) fs.writeFileSync(file.path, next);
  return { ...base, status, diff: diffAgentSettings(raw, next), events };
}

/**
 * Remove every hook entry HAR added from each agent settings file, and only
 * those. A file whose only change since HAR's first edit was HAR's gets its
 * original bytes back; a file HAR created and nothing else uses is deleted.
 * The ledger entry and backup of each file handled go, so a later install
 * takes a fresh backup.
 */
export function uninstallAgentHooks(files = agentSettingsFiles()): AgentSettingsUninstallResult[] {
  const ledger = readAgentSettingsLedger();
  const results = files.map((file) => uninstallOne(file, ledger.files[file.path]));
  let ledgerChanged = false;
  for (const result of results) {
    if (result.status === 'skipped') continue;
    const entry = ledger.files[result.file.path];
    if (!entry) continue;
    if (entry.backup) fs.rmSync(entry.backup, { force: true });
    delete ledger.files[result.file.path];
    ledgerChanged = true;
  }
  if (ledgerChanged) writeLedger(ledger);
  return results;
}

export function tildePath(filePath: string): string {
  return tildify(filePath);
}
