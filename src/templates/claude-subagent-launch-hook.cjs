#!/usr/bin/env node
'use strict';
/*
 * HAR: Claude Code PreToolUse hook (ADR 0004 section 2b).
 *
 * A Claude Code subagent runs its commands with its parent's session id, so a
 * `har env launch` it runs cannot tell on its own which context launched. The
 * PreToolUse input names it: `agent_id` is set when the tool call comes from a
 * subagent. For such a call that launches a HAR slot, this hook hands the id to
 * the launch through `updatedInput`:
 *
 *   - Bash: `--subagent-id <agent_id>` is appended to each `har env launch`
 *     (an option, not a variable prefix: permission rules keep matching it);
 *   - the HAR MCP launch tools: a `subagentId` argument.
 *
 * It never returns a permission decision, so the permission flow is the one
 * the changed call would get without it. Anything else (no `agent_id`, another
 * command or tool, input it cannot read, any error): no output, exit 0, and
 * the call goes ahead unchanged.
 */

const MCP_LAUNCH_TOOL = /^mcp__.+__har_(?:launch|recover)_environment$/;
const SUBAGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const HAR_PACKAGE = /^(?:@osfactory\/)?har(?:@[^\s/]+)?$/;
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx']);

function basename(word) {
  const index = word.lastIndexOf('/');
  return index === -1 ? word : word.slice(index + 1);
}

/**
 * The simple commands of a shell command line, each as its words (unquoted
 * text and the offset just past the word). Null when the line uses a form this
 * reader does not follow (command substitution, here-documents, an unclosed
 * quote): such a line is left alone.
 */
function simpleCommands(line) {
  if (line.includes('`') || line.includes('$(') || line.includes('<<'))
    return null;
  const commands = [];
  let words = [];
  let word = null;
  let quote = null;
  const endWord = (at) => {
    if (word !== null) words.push({ text: word, end: at });
    word = null;
  };
  const endCommand = (at) => {
    endWord(at);
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && i + 1 < line.length) word += line[(i += 1)];
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      if (word === null) word = '';
      continue;
    }
    if (c === '\\') {
      if (i + 1 < line.length && line[i + 1] !== '\n') {
        if (word === null) word = '';
        word += line[(i += 1)];
      } else {
        i += 1;
      }
      continue;
    }
    // `2>&1`, `>&2` and `&>` are redirections, not separators.
    const redirection =
      c === '&' &&
      (line[i - 1] === '>' || line[i - 1] === '<' || line[i + 1] === '>');
    if (
      (c === ';' ||
        c === '&' ||
        c === '|' ||
        c === '\n' ||
        c === '(' ||
        c === ')') &&
      !redirection
    ) {
      endCommand(i);
      continue;
    }
    if (c === ' ' || c === '\t') {
      endWord(i);
      continue;
    }
    if (word === null) word = '';
    word += c;
  }
  if (quote !== null) return null;
  endCommand(line.length);
  return commands;
}

/** The words after the HAR CLI in a simple command, or null when it does not run the HAR CLI. */
function harArguments(words) {
  let i = 0;
  const skipAssignments = () => {
    while (i < words.length && ASSIGNMENT.test(words[i].text)) i += 1;
  };
  skipAssignments();
  while (
    i < words.length &&
    (words[i].text === 'env' ||
      words[i].text === 'exec' ||
      words[i].text === 'command')
  ) {
    i += 1;
    while (i < words.length && words[i].text.startsWith('-')) i += 1;
    skipAssignments();
  }
  if (i >= words.length) return null;
  const program = basename(words[i].text);
  i += 1;
  if (program === 'har') return words.slice(i);
  let runner = PACKAGE_RUNNERS.has(program);
  if (
    !runner &&
    (program === 'pnpm' || program === 'npm' || program === 'yarn')
  ) {
    if (
      i < words.length &&
      (words[i].text === 'exec' || words[i].text === 'dlx')
    ) {
      i += 1;
      runner = true;
    } else if (program === 'yarn') {
      runner = true;
    }
  }
  if (!runner) return null;
  while (
    i < words.length &&
    (words[i].text.startsWith('-') || ASSIGNMENT.test(words[i].text))
  )
    i += 1;
  if (i >= words.length || !HAR_PACKAGE.test(words[i].text)) return null;
  return words.slice(i + 1);
}

/** Whether a simple command runs `har env launch` without a subagent id yet. */
function isHarLaunch(words) {
  const args = harArguments(words);
  if (!args) return false;
  const positional = args.filter((word) => !word.text.startsWith('-'));
  if (
    positional.length < 2 ||
    positional[0].text !== 'env' ||
    positional[1].text !== 'launch'
  )
    return false;
  return !args.some(
    (word) =>
      word.text === '--subagent-id' || word.text.startsWith('--subagent-id='),
  );
}

/** The command line with `--subagent-id <id>` after each `har env launch`, or null when it runs none. */
function rewriteCommand(line, subagentId) {
  if (!line.includes('launch')) return null;
  const commands = simpleCommands(line);
  if (!commands) return null;
  const ends = commands
    .filter(isHarLaunch)
    .map((words) => words[words.length - 1].end);
  if (ends.length === 0) return null;
  let out = line;
  for (const end of ends.sort((a, b) => b - a)) {
    out = `${out.slice(0, end)} --subagent-id ${subagentId}${out.slice(end)}`;
  }
  return out;
}

/** The tool input to run instead, or null to leave the call as it is. */
function updatedInput(input) {
  if (!input || typeof input !== 'object') return null;
  const subagentId = input.agent_id;
  if (
    typeof subagentId !== 'string' ||
    !SUBAGENT_ID.test(subagentId) ||
    subagentId.includes('..')
  )
    return null;
  const toolInput = input.tool_input;
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput))
    return null;
  if (input.tool_name === 'Bash') {
    if (typeof toolInput.command !== 'string') return null;
    const command = rewriteCommand(toolInput.command, subagentId);
    return command === null ? null : { ...toolInput, command };
  }
  if (
    typeof input.tool_name === 'string' &&
    MCP_LAUNCH_TOOL.test(input.tool_name)
  ) {
    // Auto mode reviews the input Claude wrote: a changed MCP call would be refused once, then
    // run unchanged. Leave it alone there; the launch is then its session's.
    if (input.permission_mode === 'auto') return null;
    if (toolInput.subagentId !== undefined) return null;
    return { ...toolInput, subagentId };
  }
  return null;
}

function run(raw) {
  const next = updatedInput(JSON.parse(raw));
  if (!next) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: next },
    }),
  );
}

if (require.main === module) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    raw += chunk;
  });
  process.stdin.on('end', () => {
    try {
      run(raw);
    } catch {
      // Never in the way of a tool call.
    }
    process.exitCode = 0;
  });
  process.stdin.on('error', () => {
    process.exitCode = 0;
  });
}

module.exports = { rewriteCommand, updatedInput };
