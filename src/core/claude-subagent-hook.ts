import * as fs from 'fs';
import * as path from 'path';
import { renderJsonLike } from '../utils/json-document';
import { resolveTemplateFile } from '../utils/paths';

/**
 * HAR's Claude Code PreToolUse hook that names the subagent running a launch
 * (ADR 0004 section 2b). Claude Code puts `agent_id` on the PreToolUse input of
 * a subagent's tool call; the hook passes it to `har env launch`
 * (`--subagent-id`) or to the MCP launch tools (`subagentId`) through
 * `updatedInput`, without a permission decision. The launch then binds that
 * subagent instead of its session.
 *
 * Registered in the user's Claude Code settings next to otel-hook, under the
 * same consent; removed with HAR's other hooks (`isHarHandler`).
 */

/** File name of the installed hook script: also how HAR recognizes its entry. */
export const CLAUDE_SUBAGENT_HOOK_NAME = 'claude-subagent-launch.cjs';
const TEMPLATE = 'claude-subagent-launch-hook.cjs';
/** Only Bash and HAR's MCP launch tools: the script leaves every other call alone anyway. */
export const CLAUDE_SUBAGENT_HOOK_MATCHER = '^(Bash|mcp__.+__har_(launch|recover)_environment)$';
/** Seconds. A hook that does not answer in time lets the call go ahead unchanged. */
const HOOK_TIMEOUT_SECONDS = 5;

/** Where the script is installed: `~/.har/hooks`, beside the otel-hook home. */
export function claudeSubagentHookPath(otelHooksHome: string): string {
  return path.join(path.dirname(otelHooksHome), 'hooks', CLAUDE_SUBAGENT_HOOK_NAME);
}

/** Whether a hook command is HAR's subagent launch hook. */
export function isClaudeSubagentHookCommand(command: string): boolean {
  return command.includes(CLAUDE_SUBAGENT_HOOK_NAME);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOurGroup(group: unknown): boolean {
  if (!isPlainObject(group) || !Array.isArray(group.hooks)) return false;
  return group.hooks.some(
    (hook) => isPlainObject(hook) && typeof hook.command === 'string' && isClaudeSubagentHookCommand(hook.command),
  );
}

export interface ClaudeSubagentHookResult {
  /** Whether the settings file changed. */
  changed: boolean;
  scriptPath: string;
  settingsPath: string;
}

/**
 * Install the script and register it in Claude Code's user settings,
 * idempotently: one PreToolUse entry, rewritten only when it differs. A
 * settings file that is not a JSON object is left alone (throws). The caller
 * registers it only on a machine with Claude Code, under the hooks consent.
 */
export function installClaudeSubagentHook(options: {
  otelHooksHome: string;
  /** Claude Code's user settings (`~/.claude/settings.json`). */
  settingsPath: string;
}): ClaudeSubagentHookResult {
  const { settingsPath } = options;
  const scriptPath = claudeSubagentHookPath(options.otelHooksHome);
  const template = resolveTemplateFile(TEMPLATE);
  if (!template) throw new Error(`${TEMPLATE} template not found. Run npm run build.`);
  const script = fs.readFileSync(template);
  if (!fs.existsSync(scriptPath) || !fs.readFileSync(scriptPath).equals(script)) {
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    const tmp = `${scriptPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, script, { mode: 0o755 });
    fs.renameSync(tmp, scriptPath);
  }

  const raw = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : '';
  const parsed: unknown = raw.trim() === '' ? {} : JSON.parse(raw);
  if (!isPlainObject(parsed)) throw new Error(`${settingsPath} is not a JSON object`);
  const hooks = isPlainObject(parsed.hooks) ? parsed.hooks : {};
  const preToolUse: unknown[] = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const entry = {
    matcher: CLAUDE_SUBAGENT_HOOK_MATCHER,
    hooks: [{ type: 'command', command: `node ${JSON.stringify(scriptPath)}`, timeout: HOOK_TIMEOUT_SECONDS }],
  };
  const ours = preToolUse.filter(isOurGroup);
  if (ours.length === 1 && JSON.stringify(ours[0]) === JSON.stringify(entry)) {
    return { changed: false, scriptPath, settingsPath };
  }
  const next = {
    ...parsed,
    hooks: { ...hooks, PreToolUse: [...preToolUse.filter((group) => !isOurGroup(group)), entry] },
  };
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, raw.trim() === '' ? `${JSON.stringify(next, null, 2)}\n` : renderJsonLike(raw, next));
  return { changed: true, scriptPath, settingsPath };
}
