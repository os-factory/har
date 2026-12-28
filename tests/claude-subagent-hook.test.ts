import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeHarHooks } from '../src/core/agent-settings';
import {
  CLAUDE_SUBAGENT_HOOK_MATCHER,
  claudeSubagentHookPath,
  installClaudeSubagentHook,
} from '../src/core/claude-subagent-hook';
import { LaunchEnvironmentInputSchema } from '../src/mcp/schemas';
import { resolveTemplateFile } from '../src/utils/paths';

/** ADR 0004 section 2b: HAR's PreToolUse hook names the Claude Code subagent running a launch. */

const SCRIPT = resolveTemplateFile('claude-subagent-launch-hook.cjs')!;
const AGENT = 'a1b2c3d4e5f60718';

function runHook(stdin: string): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [SCRIPT], { input: stdin, encoding: 'utf8', timeout: 10_000 });
  return { status: result.status, stdout: result.stdout };
}

function hook(input: Record<string, unknown>): { status: number | null; updated?: Record<string, unknown> } {
  const { status, stdout } = runHook(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's-1', ...input }));
  if (stdout === '') return { status };
  const output = JSON.parse(stdout) as { hookSpecificOutput: Record<string, unknown> };
  // Never a permission decision: the permission flow is the one the changed call would get anyway.
  expect(Object.keys(output.hookSpecificOutput).sort()).toEqual(['hookEventName', 'updatedInput']);
  expect(output.hookSpecificOutput.hookEventName).toBe('PreToolUse');
  return { status, updated: output.hookSpecificOutput.updatedInput as Record<string, unknown> };
}

describe('the PreToolUse hook script', () => {
  it("passes a subagent's id to each `har env launch` it runs, and keeps the rest of the input", () => {
    const result = hook({
      agent_id: AGENT,
      agent_type: 'general-purpose',
      tool_name: 'Bash',
      tool_input: { command: 'cd repo && har env launch 4 --work-id W-1 2>&1 | tail -5', description: 'Launch slot 4' },
    });
    expect(result.status).toBe(0);
    expect(result.updated).toEqual({
      command: `cd repo && har env launch 4 --work-id W-1 2>&1 --subagent-id ${AGENT} | tail -5`,
      description: 'Launch slot 4',
    });
  });

  it.each([
    ['npx with a pinned package', 'npx -y @osfactory/har@2.13.1 env launch 2'],
    ['a path to the CLI, after an assignment', 'HAR_X=1 ./node_modules/.bin/har env launch 1'],
    ['pnpm exec', 'pnpm exec har env launch 3'],
  ])('recognizes %s', (_case, command) => {
    expect(hook({ agent_id: AGENT, tool_name: 'Bash', tool_input: { command } }).updated).toEqual({
      command: `${command} --subagent-id ${AGENT}`,
    });
  });

  it("leaves the session's own launch alone: no agent_id, no output", () => {
    expect(hook({ tool_name: 'Bash', tool_input: { command: 'har env launch 1' } })).toEqual({ status: 0 });
  });

  it.each([
    ['another HAR command', 'har env verify 1 --full'],
    ['a launch only quoted in a string', 'echo "har env launch 1"'],
    ['an unrelated command', 'git commit -m "launch"'],
    ['a launch that already names a subagent', 'har env launch 1 --subagent-id other'],
    ['a command substitution it does not follow', 'har env launch $(cat slot)'],
  ])("leaves %s alone, even from a subagent", (_case, command) => {
    expect(hook({ agent_id: AGENT, tool_name: 'Bash', tool_input: { command } })).toEqual({ status: 0 });
  });

  it("adds a subagent's id to HAR's MCP launch tools, and to nothing else", () => {
    expect(
      hook({ agent_id: AGENT, tool_name: 'mcp__har__har_launch_environment', tool_input: { agentId: 2, workUnitId: 'W-2' } })
        .updated,
    ).toEqual({ agentId: 2, workUnitId: 'W-2', subagentId: AGENT });
    expect(hook({ agent_id: AGENT, tool_name: 'mcp__har__har_recover_environment', tool_input: { agentId: 2 } }).updated).toEqual({
      agentId: 2,
      subagentId: AGENT,
    });
    expect(hook({ agent_id: AGENT, tool_name: 'mcp__har__har_get_status', tool_input: {} })).toEqual({ status: 0 });
    expect(hook({ tool_name: 'mcp__har__har_launch_environment', tool_input: { agentId: 2 } })).toEqual({ status: 0 });
    // Auto mode reviews the input Claude wrote: a changed MCP call would be refused, so it is left alone.
    expect(
      hook({ agent_id: AGENT, permission_mode: 'auto', tool_name: 'mcp__har__har_launch_environment', tool_input: { agentId: 2 } }),
    ).toEqual({ status: 0 });
  });

  it('malformed input, or an id that is not a safe path segment: no output, exit 0', () => {
    expect(runHook('{not json')).toEqual({ status: 0, stdout: '' });
    expect(runHook('')).toEqual({ status: 0, stdout: '' });
    expect(runHook('null')).toEqual({ status: 0, stdout: '' });
    expect(hook({ agent_id: AGENT, tool_name: 'Bash', tool_input: 'har env launch 1' })).toEqual({ status: 0 });
    expect(hook({ agent_id: '../x', tool_name: 'Bash', tool_input: { command: 'har env launch 1' } })).toEqual({ status: 0 });
    expect(hook({ agent_id: 'a; rm -rf /', tool_name: 'Bash', tool_input: { command: 'har env launch 1' } })).toEqual({ status: 0 });
  });

  it('the MCP launch input takes the id', () => {
    expect(LaunchEnvironmentInputSchema.parse({ agentId: 1, subagentId: AGENT }).subagentId).toBe(AGENT);
  });
});

describe('registering the hook in Claude Code settings', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'har-subagent-hook-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('installs the script and one PreToolUse entry, idempotently, next to the existing hooks', () => {
    const otelHooksHome = path.join(tmp, '.har', 'otel-hooks');
    const settingsPath = path.join(tmp, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const existing = {
      model: 'x',
      hooks: {
        PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: '/user/guard.sh' }] }],
        Stop: [{ hooks: [{ type: 'command', command: '/x/otel-hook --provider claude-code' }] }],
      },
    };
    fs.writeFileSync(settingsPath, `${JSON.stringify(existing, null, 2)}\n`);

    expect(installClaudeSubagentHook({ otelHooksHome, settingsPath }).changed).toBe(true);
    const script = claudeSubagentHookPath(otelHooksHome);
    expect(script).toBe(path.join(tmp, '.har', 'hooks', 'claude-subagent-launch.cjs'));
    expect(fs.readFileSync(script, 'utf8')).toBe(fs.readFileSync(SCRIPT, 'utf8'));
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(settings.model).toBe('x');
    expect(settings.hooks.Stop).toEqual(existing.hooks.Stop);
    expect(settings.hooks.PreToolUse).toEqual([
      existing.hooks.PreToolUse[0],
      {
        matcher: CLAUDE_SUBAGENT_HOOK_MATCHER,
        hooks: [{ type: 'command', command: `node ${JSON.stringify(script)}`, timeout: 5 }],
      },
    ]);
    // The matcher selects Bash and the HAR MCP launch tools only.
    const matcher = new RegExp(CLAUDE_SUBAGENT_HOOK_MATCHER);
    expect(['Bash', 'mcp__har__har_launch_environment', 'mcp__h__har_recover_environment'].every((t) => matcher.test(t))).toBe(true);
    expect(['BashOutput', 'Edit', 'mcp__har__har_get_status'].some((t) => matcher.test(t))).toBe(false);

    const before = fs.readFileSync(settingsPath, 'utf8');
    expect(installClaudeSubagentHook({ otelHooksHome, settingsPath }).changed).toBe(false);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);

    // HAR's hooks come out together: the user's own guard stays.
    const removed = removeHarHooks(settings);
    expect(removed.events.sort()).toEqual(['PreToolUse', 'Stop']);
    expect((removed.document.hooks as Record<string, unknown>).PreToolUse).toEqual(existing.hooks.PreToolUse);
  });

  it('creates the settings file on a machine with Claude Code but no settings yet', () => {
    const settingsPath = path.join(tmp, '.claude', 'settings.json');
    installClaudeSubagentHook({ otelHooksHome: path.join(tmp, '.har', 'otel-hooks'), settingsPath });
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).hooks.PreToolUse).toHaveLength(1);
  });
});
