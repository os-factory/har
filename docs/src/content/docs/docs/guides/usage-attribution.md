---
title: Usage attribution
description: How Mission Control decides which slot an agent's tokens and cost belong to.
---

An agent usually starts in the main checkout, runs `har env launch` to open a
slot, works there, and may move to another slot or back to main. Mission
Control books each piece of LLM usage on the slot the agent was working in
**when that usage happened**, from evidence only. The design is recorded in
[ADR 0003](https://github.com/os-factory/har/blob/main/docs/architecture/decisions/0003-session-slot-attribution.md).

## Two kinds of facts

**Usage observations.** The smallest billable unit each agent reports, with its
own timestamp:

| Agent | Unit | Source |
|---|---|---|
| Claude Code | one turn, and one run of each subagent | `@osfactory/otel-hook` generation spans; tokens read from the session transcript at `Stop` and from the subagent's transcript at `SubagentStop` |
| Codex | one turn | `@osfactory/otel-hook` generation spans |
| Cursor | one generation | `@osfactory/otel-hook` generation spans |

otel-hook is the only source (ADR 0005 section 5). Each unit is keyed by its
`otelhook.generation.id`, so a span delivered twice counts once. A receiver
books the uncached input (otel-hook's input count includes cache reads and
cache writes) and prices the tokens with genai-prices.

**Bindings.** "From time *t*, this session works in slot *N*." HAR creates them
from:

- **launch / release** — `har env launch`, `teardown` or `complete` ran inside
  the session, from the CLI or from the HAR MCP tools. Each agent gives every
  command it runs its session id (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`,
  `CURSOR_CONVERSATION_ID`); HAR records it in the session context and sends
  it to every receiver as a `SessionSegment` record.
  Teardown also releases the session that launched the slot, even when a human
  runs it from a terminal.
  A session that launches a second slot, while it still works in the first or
  after that one ended, is orchestrating: it does not move into the new slot.
  Its own usage goes to an
  automatic work unit for that session (`session-…`, source `session`), and the
  agents started in the slots are attributed by each slot's work context. The
  work units of the slots it launched before and of every slot it launches are linked under
  that automatic unit (`parentWorkUnitId`), unless they already have a parent,
  such as one given with `--parent-work-id`. The automatic unit's title names
  the agent and the units linked under it (`Claude Code session · ENG-1, ENG-2`,
  at most three, then ` +N`). This
  needs every records receiver to advertise slotless attempts and an otel-hook
  that reads work contexts; until then the session is only released from its
  slot it still works in, and its own usage stays at session level; one whose
  earlier slot ended moves into the new slot, as a first launch does. A launch
  without a work unit changes no binding.
  When no agent session is detected, or the agent has no otel-hook registered,
  the launch prints a notice: usage in that slot will have no cost.
- **workspace** — the session itself was started inside the slot's work dir.
- **observed** — a tool event of the session edited or read a file, or ran a
  command, inside the slot's worktree (reported by otel-hook as a branch name and
  a salted hash, never a path).

Each observation goes to the binding in force at its timestamp. Usage with no
binding is the session's **unassigned** usage: planning in the main checkout
before a launch shows as such and is never booked on a slot. Bindings that
arrive late (a record after the spans) re-attribute usage already received.

## What HAR configures

With telemetry on (`har telemetry on`, or at launch), HAR registers otel-hook
for Claude Code, Codex and Cursor. The Claude Code hook command carries
`--claude-transcript-usage` (its turns' and subagents' tokens, read from the
transcripts), `--logs` (the trajectory) and `--metrics`: Claude Code removes
every `OTEL_*` variable from the hooks it runs, so these are flags, not
variables. The Codex hook command carries `--codex-rollout-usage`: Codex's
`Stop` hook reports no tokens, so otel-hook reads each turn's from the session
rollout file, and only when asked to. Which destinations receive logs and metrics still follows each
destination's signals and the telemetry level.

HAR also declares the work of each slot in the slot worktree's git directory,
in `work-context.json`: the work unit, attempt, slot and repository URL, never
the branch or a path. It is written at launch and `work-bind` and removed at
`teardown` / `complete`; the repository's shared git directory holds a
`work-context.json` with the repository URL only. A slot launched with
`--no-worktree` gets none, since the main checkout's git directory is shared by
every worktree. The file never leaves the machine; an exporter that reads it can
stamp a record with the work of the worktree it touched (ADR 0004 section 2a).

### Claude Code subagents

A Claude Code subagent runs its commands with its parent's session id. What
names it is the `agent_id` Claude Code puts on the PreToolUse hook input of
each tool call a subagent makes. HAR registers a PreToolUse hook in Claude
Code's user settings, next to otel-hook and under the same consent. When a
subagent's Bash call runs `har env launch`, the hook appends
`--subagent-id <agent_id>` to it; when it calls `har_launch_environment` or
`har_recover_environment`, the hook adds a `subagentId` argument. The hook
returns no permission decision, so the call is asked about, or not, exactly as
it would be without it. Every other call, and every call of the session itself,
goes through untouched.

A launch that receives a subagent id binds that subagent, keyed by the session
id and the subagent id, and writes its own session context file
(`~/.har/sessions/<agent-tool>/<session-id>/subagents/<subagent-id>.json`).
Its session is left alone. Two subagents launching slots in parallel, in one
repository or two, keep their own attribution. A launch without one binds the
session, as before. `HAR_SUBAGENT_ID` does the same as `--subagent-id` for
other tools.

From the second slot launched in one session, by any of its subagents or by
itself, over the session's lifetime, the session's own turns are booked on its
automatic work unit, with those slots' work units linked under it (ADR 0004
section 2b). A slot completed before the next launch still counts. `/clear`
starts a new session id, and so a new count; `--resume` and compaction keep the
id, and the count.

This needs otel-hook 0.21.0 or newer, which stamps a subagent's records with
its own work from its file, so every receiver attributes them. Until it is
installed, a launch run by a subagent binds its session, as in earlier
releases. A subagent's own `SessionSegment` is sent only to receivers that
advertise `subagentSegments`; the others get the rest of the launch's records.

HAR turns no agent's native telemetry on. Earlier versions pointed Claude Code's
own exporter at Mission Control through the `env` block of
`~/.claude/settings.json`; HAR now removes the keys it wrote there (a key you
changed since is left alone), and receivers ignore Claude Code's
`claude_code.api_request` events and `claude_code.*` metrics, so nothing is
counted twice. Codex's native OpenTelemetry (`[otel]` in `~/.codex/config.toml`)
is not configured either.

## Limitations

- **Interleaved worktrees in one context.** An agent alternating between two
  worktrees within a turn has each observation attributed to the worktree it most
  recently touched.
- **Subagents launching slots.** HAR knows a launch is a Claude subagent's only
  through its PreToolUse hook and the `agent_id` Claude Code puts on it. Without
  the hook installed (no hooks consent, Claude Code not set up), with an older
  Claude Code that sends no `agent_id`, or with otel-hook older than 0.21.0, a
  launch run by a subagent binds its parent session; the subagent's own file
  events move it to its slot. A launch the hook cannot read (a command built
  with `$(...)` or backticks, a here-document) is its session's too. In auto
  mode the hook leaves the MCP launch tools alone, since auto mode reviews the
  input Claude wrote; a subagent's MCP launch there is its session's. A Codex
  subagent is its own thread; HAR reports it as a subagent of the root thread.
- **Shell-only work in Claude Code.** Claude's hook `cwd` is the session's, so
  Bash-only work in a worktree is attributed through launch bindings and file
  events. A subagent that launched its slot is covered by its own launch
  binding: its records go to that slot until it ends, file events or not.
- **Codex granularity.** A Codex observation is a whole turn, timestamped at its
  last response; a turn that launches a slot is booked on that slot.
- **No offline record.** Usage reaches receivers only through otel-hook: usage
  of a session that ran while the hook was not installed, or while telemetry
  was off, is not recorded.
- **Claude Code granularity.** With otel-hook 0.15.0 or newer, a Claude Code
  observation is one API request, timestamped when that request ended, so a run
  that ends mid-turn keeps the tokens spent inside it. An older otel-hook reports
  a whole turn (or a whole subagent run), timestamped at its end.
- **Cursor** reports no cost: its rows carry tokens and no cost until its model
  ids map to prices HAR can trust.
  Its session env was confirmed from the IDE bundle, not at runtime.
