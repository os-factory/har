import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Which context of a Claude Code session is running this HAR command: the
 * session itself or one of its subagents (ADR 0004 section 2b).
 *
 * Claude Code gives every command it runs the session id
 * (`CLAUDE_CODE_SESSION_ID`), and a subagent's commands get its parent's: no
 * variable names the subagent. Its transcript does. While a tool call runs,
 * the assistant record that asked for it is already written and its result is
 * not: the call is pending. A subagent's transcript is
 * `<projects>/<project>/<session-id>/subagents/agent-<subagent-id>.jsonl`, and
 * each of its records carries `agentId`; the session's own is
 * `<projects>/<project>/<session-id>.jsonl`.
 *
 * So the command's context is the one transcript of the session with a pending
 * call that runs it. When none has one (a background command, a transcript
 * that is not where it should be), it is `unknown`; when more than one does,
 * it is `ambiguous`: never a guess. Transcripts are read, never written; only
 * the ids leave this module, never a path.
 */

export type LaunchingContext =
  | { kind: "session" }
  | { kind: "subagent"; subagentId: string }
  | { kind: "ambiguous" }
  | { kind: "unknown" };

/** Bytes read from the end of each transcript: a pending call is among its last records. */
const TAIL_BYTES = 512 * 1024;
/** A transcript not written to for this long has no call running now. */
const RECENT_MS = 6 * 60 * 60 * 1000;
const SUBAGENT_FILE = /^agent-([A-Za-z0-9][A-Za-z0-9._-]{0,255})\.jsonl$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

/** A Bash command that runs `har env launch` (any way the CLI is invoked). */
export const LAUNCH_COMMAND = /\benv\s+launch\b/;
/** The MCP tool that launches (`mcp__<server>__har_launch_environment`). */
export const LAUNCH_MCP_TOOL = /(?:^|__)har_launch_environment$/;

/** Whether a tool call launches a slot. */
export function isLaunchToolCall(name: unknown, input: unknown): boolean {
  if (typeof name !== "string") return false;
  if (LAUNCH_MCP_TOOL.test(name)) return true;
  if (name !== "Bash") return false;
  const command = (input as { command?: unknown } | null)?.command;
  return typeof command === "string" && LAUNCH_COMMAND.test(command);
}

/** `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`. */
export function claudeProjectsDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  return path.join(
    configDir ? path.resolve(configDir) : path.join(os.homedir(), ".claude"),
    "projects",
  );
}

function readTail(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    // Drop a first line cut by the window.
    return length < size ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The owner of a pending call: the session itself (`null`) or a subagent id. */
type CallOwner = string | null;

/**
 * Who has a launch call still pending in a transcript: a `tool_use` that
 * launches, with no `tool_result` for it after. A record of a subagent
 * (`isSidechain` with an `agentId`, as older Claude Code versions wrote them
 * into the session's own transcript) is that subagent's; any other, the
 * session's. In a subagent's own transcript, pass its id: every record is its.
 */
export function pendingLaunchOwners(text: string, subagentId?: string): Set<CallOwner> {
  const pending = new Map<string, CallOwner>();
  for (const line of text.split('\n')) {
    if (!line.includes('tool_')) continue;
    let record: { agentId?: unknown; isSidechain?: unknown; message?: { content?: unknown } };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const content = record.message?.content;
    if (!Array.isArray(content)) continue;
    const owner: CallOwner =
      subagentId ??
      (record.isSidechain === true && typeof record.agentId === 'string' && SESSION_ID.test(record.agentId)
        ? record.agentId
        : null);
    for (const block of content as Array<Record<string, unknown>>) {
      if (block?.type === 'tool_use' && typeof block.id === 'string' && isLaunchToolCall(block.name, block.input)) {
        pending.set(block.id, owner);
      } else if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        pending.delete(block.tool_use_id);
      }
    }
  }
  return new Set(pending.values());
}

function recentlyWritten(file: string, now: number): boolean {
  try {
    return now - fs.statSync(file).mtimeMs < RECENT_MS;
  } catch {
    return false;
  }
}

/**
 * The context of a Claude Code session running a launch now, from its
 * transcripts (see the module comment).
 */
export function findLaunchingContext(options: {
  sessionId: string;
  env?: Readonly<Record<string, string | undefined>>;
  projectsDir?: string;
  now?: number;
}): LaunchingContext {
  if (!SESSION_ID.test(options.sessionId) || options.sessionId.includes(".."))
    return { kind: "unknown" };
  const root = options.projectsDir ?? claudeProjectsDir(options.env);
  const now = options.now ?? Date.now();
  let projects: string[];
  try {
    projects = fs.readdirSync(root);
  } catch {
    return { kind: "unknown" };
  }
  let session = false;
  const subagents = new Set<string>();
  const add = (owners: Set<CallOwner>) => {
    for (const owner of owners) {
      if (owner === null) session = true;
      else subagents.add(owner);
    }
  };
  for (const project of projects) {
    const main = path.join(root, project, `${options.sessionId}.jsonl`);
    if (recentlyWritten(main, now)) {
      const text = readTail(main);
      if (text !== undefined) add(pendingLaunchOwners(text));
    }
    const dir = path.join(root, project, options.sessionId, 'subagents');
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const match = SUBAGENT_FILE.exec(name);
      if (!match || match[1].includes('..')) continue;
      const file = path.join(dir, name);
      if (!recentlyWritten(file, now)) continue;
      const text = readTail(file);
      if (text !== undefined) add(pendingLaunchOwners(text, match[1]));
    }
  }
  const found = subagents.size + (session ? 1 : 0);
  if (found === 0) return { kind: "unknown" };
  if (found > 1) return { kind: "ambiguous" };
  if (session) return { kind: "session" };
  return { kind: "subagent", subagentId: [...subagents][0] };
}
