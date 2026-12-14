import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  AGENT_SESSION_ENV,
  SessionSlotBindingSchema,
  deriveOccupancyKey,
  launchingAgentSession,
  type AgentTool,
  type SessionSlotBinding,
  type SlotRegistryEntry,
} from '../harness/schema';
import { innermostAgentTool } from './agent-process';
import { findLaunchingContext, type LaunchingContext } from './claude-subagent';
import { ensureHarnessSubdirIgnored } from './gitignore';
import { markDirty } from './sync-context';

/**
 * `launch` / `release` evidence for session → slot attribution (ADR 0003).
 *
 * `har env launch`, `teardown` and `complete` (CLI and MCP share the run
 * service) record which agent session ran them, read from the env var its agent
 * gives every command (`AGENT_SESSION_ENV`). Bindings are kept in their own
 * ledger, `.har/session-bindings/`, not on the slot record: teardown deletes the
 * record and the next launch overwrites it, so a binding stored there would be
 * lost before `har control sync` posts it. One file per binding, named by its
 * idempotency key, so recording twice is a no-op.
 */

export const SESSION_BINDINGS_DIR = 'session-bindings';

type OccupancySource = Pick<
  SlotRegistryEntry,
  'attemptId' | 'branch' | 'createdAt' | 'worktreePath' | 'workDir'
>;

/**
 * The occupancy key Mission Control derives for this slot record (#316): the
 * shared `deriveOccupancyKey` applied to the record as an active slot.
 */
export function slotOccupancyKey(session: OccupancySource): string | undefined {
  return (
    deriveOccupancyKey({
      active: true,
      attemptId: session.attemptId,
      branch: session.branch,
      sessionCreatedAt: session.createdAt,
      worktreePath: session.worktreePath,
      workDir: session.workDir,
    }) ?? undefined
  );
}

/** The idempotency tuple Mission Control upserts bindings on. */
export function sessionBindingKey(binding: SessionSlotBinding): string {
  return [
    binding.agentTool,
    binding.sessionId,
    binding.subagentId ?? '',
    binding.kind,
    String(binding.slotId),
    binding.at,
  ].join('\0');
}

function bindingsDir(harnessRoot: string): string {
  return path.join(harnessRoot, '.har', SESSION_BINDINGS_DIR);
}

function bindingPath(harnessRoot: string, binding: SessionSlotBinding): string {
  const digest = crypto.createHash('sha256').update(sessionBindingKey(binding)).digest('hex');
  return path.join(bindingsDir(harnessRoot), `${digest}.json`);
}

export function recordSessionBinding(
  harnessRoot: string,
  input: SessionSlotBinding,
): SessionSlotBinding {
  const binding = SessionSlotBindingSchema.parse(input);
  ensureHarnessSubdirIgnored(harnessRoot, SESSION_BINDINGS_DIR);
  const file = bindingPath(harnessRoot, binding);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(binding, null, 2)}\n`);
    fs.renameSync(temp, file);
    markDirty(harnessRoot);
  }
  return binding;
}

/** Bindings recorded under one harness root, oldest first. */
export function listSessionBindings(harnessRoot: string): SessionSlotBinding[] {
  const dir = bindingsDir(harnessRoot);
  if (!fs.existsSync(dir)) return [];
  const out: SessionSlotBinding[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = SessionSlotBindingSchema.safeParse(
        JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')),
      );
      if (parsed.success) out.push(parsed.data);
    } catch {
      // skip unreadable records
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

type Env = Readonly<Record<string, string | undefined>>;

/** Finds the nearest agent among this process's ancestors (see `agent-process.ts`). */
export type InnermostAgentResolver = (has: ReadonlySet<AgentTool>) => AgentTool | null;

/**
 * The agent session running this HAR command. With nested agents several
 * session variables are set; the process tree decides which agent is
 * innermost, and when it cannot, no session is recorded rather than a wrong one.
 */
export function currentAgentSession(
  env: Env,
  resolveInnermost: InnermostAgentResolver = (has) => innermostAgentTool({ has }),
): { agentTool: AgentTool; sessionId: string } | null {
  const has = new Set<AgentTool>();
  for (const [tool, name] of Object.entries(AGENT_SESSION_ENV) as Array<[AgentTool, string]>) {
    if (env[name]?.trim()) has.add(tool);
  }
  if (has.size <= 1) return launchingAgentSession(env);
  return launchingAgentSession(env, resolveInnermost(has));
}

/** A launching agent context: a session, or one of its subagents (ADR 0004 section 2b). */
export interface LaunchingAgent {
  agentTool: AgentTool;
  sessionId: string;
  subagentId?: string;
}

/**
 * The agent context running a launch. With `subagents` off it is the session
 * from the env, as {@link currentAgentSession}. With it on, a Claude Code
 * session's transcripts say whether the session itself or one of its subagents
 * runs the launch (`claude-subagent.ts`): a subagent's launch is the
 * subagent's, never its session's. When several contexts of the session are
 * launching at once, it is ambiguous and none is returned — never a guess.
 * When the transcripts say nothing, it is the session's, as before.
 */
export function launchingAgentContext(
  env: Env,
  options: {
    subagents: boolean;
    resolveInnermost?: InnermostAgentResolver;
    findContext?: (sessionId: string) => LaunchingContext;
  },
): LaunchingAgent | null {
  const session = currentAgentSession(env, options.resolveInnermost);
  if (!session || !options.subagents || session.agentTool !== 'claude_code') return session;
  let found: LaunchingContext;
  try {
    found = (options.findContext ?? ((sessionId) => findLaunchingContext({ sessionId, env })))(session.sessionId);
  } catch {
    return session;
  }
  if (found.kind === 'ambiguous') return null;
  if (found.kind === 'subagent') return { ...session, subagentId: found.subagentId };
  return session;
}

function slotFields(
  session: SlotRegistryEntry,
): Pick<SessionSlotBinding, 'slotId' | 'occupancyKey' | 'branch'> {
  const occupancyKey = slotOccupancyKey(session);
  return {
    slotId: session.agentId,
    ...(occupancyKey ? { occupancyKey } : {}),
    ...(session.branch ? { branch: session.branch } : {}),
  };
}

/**
 * `launch` binding for the agent session that ran the launch, or null when the
 * launch did not run inside an agent.
 */
export function recordLaunchBinding(options: {
  harnessRoot: string;
  session: SlotRegistryEntry;
  env?: Env;
  at?: string;
  resolveInnermost?: InnermostAgentResolver;
  /** The launching context, when the caller found it (a subagent included); `null` for none. */
  agent?: LaunchingAgent | null;
}): SessionSlotBinding | null {
  const agent =
    options.agent !== undefined ? options.agent : currentAgentSession(options.env ?? process.env, options.resolveInnermost);
  if (!agent) return null;
  return recordSessionBinding(options.harnessRoot, {
    ...agent,
    kind: 'launch',
    ...slotFields(options.session),
    at: options.at ?? new Date().toISOString(),
  });
}

/**
 * Binding work to a running slot (`har env work-bind`) mints a new attempt, and
 * the occupancy key moves from the old key (branch, or the previous attempt) to
 * the new attempt's key. The agent sessions that worked under the old key keep
 * working in the slot, so each gets a `release` on the old key and a `launch` on
 * the new one at the same instant; the agent running the bind gets a `launch`
 * too. Without this, teardown would only release bindings under the new key and
 * leave the old ones open forever.
 */
export function recordRebindBindings(options: {
  harnessRoot: string;
  before: SlotRegistryEntry;
  after: SlotRegistryEntry;
  env?: Env;
  at?: string;
  resolveInnermost?: InnermostAgentResolver;
}): SessionSlotBinding[] {
  const at = options.at ?? new Date().toISOString();
  const oldFields = slotFields(options.before);
  const newFields = slotFields(options.after);
  if ((oldFields.occupancyKey ?? null) === (newFields.occupancyKey ?? null)) return [];
  const carried = new Map<string, { agentTool: SessionSlotBinding['agentTool']; sessionId: string }>();
  for (const binding of listSessionBindings(options.harnessRoot)) {
    if (binding.slotId !== oldFields.slotId) continue;
    if ((binding.occupancyKey ?? null) !== (oldFields.occupancyKey ?? null)) continue;
    const key = `${binding.agentTool}\0${binding.sessionId}`;
    if (binding.kind === 'launch') {
      carried.set(key, { agentTool: binding.agentTool, sessionId: binding.sessionId });
    } else if (binding.kind === 'release') {
      carried.delete(key);
    }
  }
  const out: SessionSlotBinding[] = [];
  for (const agent of carried.values()) {
    out.push(recordSessionBinding(options.harnessRoot, { ...agent, kind: 'release', ...oldFields, at }));
  }
  const current = currentAgentSession(options.env ?? process.env, options.resolveInnermost);
  if (current) carried.set(`${current.agentTool}\0${current.sessionId}`, current);
  for (const agent of carried.values()) {
    out.push(recordSessionBinding(options.harnessRoot, { ...agent, kind: 'launch', ...newFields, at }));
  }
  return out;
}

/**
 * `release` bindings when a slot occupancy ends (teardown, complete): for the
 * agent session running the command, and for every session that launched this
 * occupancy — a human tearing down from a terminal still closes the launching
 * agent's binding.
 */
export function recordReleaseBindings(options: {
  harnessRoot: string;
  session: SlotRegistryEntry;
  env?: Env;
  at?: string;
  resolveInnermost?: InnermostAgentResolver;
}): SessionSlotBinding[] {
  const at = options.at ?? new Date().toISOString();
  const fields = slotFields(options.session);
  const sessions = new Map<
    string,
    { agentTool: SessionSlotBinding['agentTool']; sessionId: string }
  >();
  const current = currentAgentSession(options.env ?? process.env, options.resolveInnermost);
  if (current) sessions.set(`${current.agentTool}\0${current.sessionId}`, current);
  for (const binding of listSessionBindings(options.harnessRoot)) {
    if (binding.kind !== 'launch' || binding.slotId !== fields.slotId) continue;
    if ((binding.occupancyKey ?? null) !== (fields.occupancyKey ?? null)) continue;
    sessions.set(`${binding.agentTool}\0${binding.sessionId}`, {
      agentTool: binding.agentTool,
      sessionId: binding.sessionId,
    });
  }
  return [...sessions.values()].map((agent) =>
    recordSessionBinding(options.harnessRoot, { ...agent, kind: 'release', ...fields, at }),
  );
}
