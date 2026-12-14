# ADR 0004: The HAR CLI owns work identity, telemetry is stamped where it is produced

- Status: Proposed
- Date: 2026-11-25
- Builds on: [ADR 0001](0001-work-identity.md) (work identity), [ADR 0003](0003-session-slot-attribution.md) (session attribution)
- Followed by: [ADR 0005](0005-ingest-contract-v2.md) (what receivers store and how)
- Amended by: section 2a, work context files (Proposed)
- Related: #416 (HAR 2.0.0), #522 (fan-out at the producer), #525 (proof destinations), #369 (HQ sync needs Mission Control), os-factory/otel-hook#67 (model and tokens on generations), os-factory/otel-hook#68 (Claude Code subagent tokens)
- Standard: [Factory Commits](https://github.com/os-factory/factory-commits) telemetry profile, os-factory/factory-commits#15 and #16

## Context

HAR 2.0 aims to make HAR a producer of open standards that work without any HAR
server:

- agent and verification telemetry is standard OpenTelemetry, sent to any OTLP
  destination;
- each full verification becomes a Factory Commits proof, recorded in git and
  sent to proof destinations (#525);
- Mission Control (MC) and HQ are optional destinations, not required parts.
  #522 moved the telemetry fan-out to the producers, so MC no longer relays.

One responsibility has not moved: **linking**. Deciding which work unit,
attempt and factory run a piece of telemetry belongs to still happens inside MC.

- An agent usually starts in the main checkout and runs `har env launch` later.
  Its process never reads `.env.agent.<id>`, so its spans carry no
  `factory.work_unit.id` or `factory.attempt.id`. ADR 0003's evidence timeline
  links them after the fact, and that timeline runs only in MC.
- The `workspace` and `observed` bindings are derived from spans and exist only
  in MC's database. If that database is lost, trajectory rows can no longer be
  re-linked.
- HQ receives telemetry only through MC. `buildPortalPayload` reads no usage or
  events when MC is unreachable (#369). A user who connects HQ only gets runs and
  proofs, but no trajectory and no usage.
- A third-party destination (a Collector, Langfuse, a team backend) receives
  spans from sessions started in the main checkout with no work unit, and nothing
  can link them later.
- #522 keeps `factory.local.*` paths in the Resource whenever MC is a
  destination, because MC needs them for attribution. Third parties then
  receive those paths too.

A second problem is the link between telemetry and a factory run. A factory run
(`Factory-Run`, `predicate.run.id`) is created by `har env verify --full`. The
agent telemetry that produced the verified tree was emitted **before** that run
existed, so it cannot carry the run id. Today:

- the verification trace is linked: its trace id is derived from the validation
  id (`verificationTraceId = sha256("har-verify:" + id)[:32]`), so the predicate
  can name it before the trace is exported (`predicate.telemetry.traceId`);
- the `Factory-Run` trailer carries only the run id. The spec allows
  `; trace=<id>`, but HAR does not pass it;
- no rule says which agent sessions belong to a factory run. MC answers it with
  its own queries, and no other consumer can.

### Two kinds of "run"

HAR has two ids that are both called a run. This ADR always means the second.

| Id | Created | Cardinality | Used by |
|---|---|---|---|
| Run record (`.har/runs/…json`) | Every `har env …` invocation | One per command | Operation history |
| **Factory run** (validation id) | `har env verify` | One per verify. Verifying the same tree again starts a new factory run; the earlier one, failed or not, keeps its id, stage logs and trace | `Factory-Run` trailer, `predicate.run.id`, MC's `verificationRun.runId` |

The validation record is keyed by the tree and names the tree's **latest**
factory run. That is the run the commit gate checks (the tree's latest verify
must pass) and the one the commit binding, the `refs/notes/factory` note, the
proof predicate and the `Factory-Run` and `Factory-Attestation` trailers name.
A verify that failed before the passing one stays its own `FactoryRun` at every
receiver, so a fail, then a fix or a line gate, then a pass is visible as two
runs. (Until 2.0.0-next.13 the id was reused for the same tree, and a re-verify
replaced the earlier run, its logs and its trace.)

## Decision

### 1. The HAR CLI is the registrar

The CLI is the only component that creates work identity: work units, attempts,
factory runs, and the bindings between an agent session and an attempt. Every
other component (otel-hook, MC, HQ, any OTLP backend) reads those ids. None of
them creates or infers one.

The CLI can do this because it already knows:

- which repository, checkout and slot it runs in;
- which agent session called it. `src/core/agent-process.ts` walks the process
  tree up to the nearest `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID` or
  `CURSOR_CONVERSATION_ID`. When the tree is ambiguous, no session is recorded,
  never the wrong one (ADR 0003);
- the work unit, attempt and factory run it is creating.

Records are append-only, and every id is deterministic or minted once, so
sending a record again is a no-op, never a conflict.

### 2. Session context: the CLI writes it, emitters read it

HAR keeps one **session context** file per agent session, on the machine running
the agent:

```
~/.har/sessions/<agent-tool>/<session-id>.json     (mode 0600, written atomically)
```

```json
{
  "version": 1,
  "agentTool": "claude_code",
  "sessionId": "8f0c…",
  "segments": [
    {
      "from": "2026-11-25T10:02:11.000Z",
      "to": null,
      "reason": "launch",
      "attributes": {
        "factory.work_unit.id": "416",
        "factory.work_unit.source": "github",
        "factory.attempt.id": "2e622700-…",
        "factory.slot.id": "1",
        "vcs.repository.url.full": "https://github.com/os-factory/har",
        "vcs.ref.head.name": "next-77b6-har-agent-1-w9jz"
      }
    }
  ]
}
```

The schema lives in `packages/schemas` and is versioned. It is a format other
tools read, so it is fixed before 2.0.0 (section 8).

**Opening.** `har env launch` opens a segment for the calling session. A later
launch from the same session closes its open segment and opens a new one. At any
time, at most one segment of a session is open.

**Closing.** Teardown and complete are often run by a person from a terminal, not
by the agent session, and a session that crashes never closes anything itself.
So closing is keyed by the attempt, not by the caller:

- `har env teardown` and `har env complete` close **every** open segment whose
  `factory.attempt.id` is the attempt being ended, in every session file,
  whichever process runs them.
- A segment whose attempt has already ended is treated as closed by every
  reader, even if its `to` is still empty (for example after a crash between
  ending the attempt and writing the files). The CLI repairs such segments on
  its next write.

**Content.** `attributes` holds only Factory Commits telemetry-profile and OTel
semconv attributes. It never holds paths, prompts or secrets. `har env verify`
adds no segment. It records which sessions worked on the factory run (section 4).

These segments are the `launch` and `release` bindings of ADR 0003, written
where any producer can read them. They are also sent as records
([ADR 0005](0005-ingest-contract-v2.md)), so consumers can join data that was
not stamped.

### 2a. Work context: the work declared where it happens (amendment, Proposed)

- Status: Proposed (amendment to this ADR, 2026-12-09)

Session context says which work a **session** is under. It cannot say which
work a **tool call** touched: one session may edit two worktrees, and an
orchestrator session may never run `har env launch` at all. Mapping a path,
branch or repository URL to a work unit after the fact is guessing. Instead,
the harness declares the work in the checkout itself, and an exporter that
already resolves the checkout a record is about stamps it from there.

The declaration is a file inside the checkout's git directory:

```
<git dir>/work-context.json          scope "worktree"    (a linked worktree's own git dir)
<common git dir>/work-context.json   scope "repository"  (shared by every checkout)
```

```json
{
  "version": 1,
  "scope": "worktree",
  "writtenAt": "2026-12-09T10:00:00.000Z",
  "attributes": {
    "factory.work_unit.id": "416",
    "factory.work_unit.source": "github",
    "factory.attempt.id": "2e622700-…",
    "factory.slot.id": "1",
    "vcs.repository.url.full": "https://github.com/os-factory/har"
  }
}
```

A reader of the common git dir file accepts it only when its scope is
`repository`.

Being inside the git directory, it is never committed, is not touched by an
agent's file tools in normal use, survives a branch rename and disappears with
the worktree. The schema lives in `packages/schemas` (`work-context.ts`).

**Content.** The attributes of the slot's session-context segments, minus
`vcs.ref.head.name`: a branch is renamed under a running worktree and is not
an identity. A slot launched without a work unit declares its slot id and
repository URL only. A repository context holds the repository URL only. The
same attribute rules as session context apply: no paths, no `factory.local.*`.
At most 16 KiB, UTF-8 JSON, mode 0644, written atomically (temp file + rename).

**Writing.** `har env launch` writes the slot's worktree context; `work-bind`
rewrites it for the new attempt (binding the unit the slot already carries
leaves it as it is, unless it drifted). `teardown` and `complete` remove it when
the attempt ends, and only when it still names that attempt (or, for a slot
without a work unit, that slot). `launch`, `init` and `verify` write the
repository context when it is absent or names another URL, and never over a
file whose scope is `worktree`. Every write fails open: a launch, bind,
teardown or verify never fails because of it; a failed worktree write or
removal is reported as a notice.

**Main checkout slots.** A slot launched with `--no-worktree` in the main
checkout gets **no** worktree context. The main checkout's git dir is the
common git dir, which every linked worktree falls back to: a worktree context
there would be read as the declaration of every checkout of the repository,
and one left behind by a crash would outlive the slot in the repository's own
git dir. Such a slot is attributed through session context only. A slot that
runs in place in a linked worktree someone else owns gets one, and since that
worktree outlives the slot, teardown removes the file explicitly.

**Reading** (for exporters). For a resolved worktree root: its own git dir's
file, else the common git dir's, else nothing. Missing, unreadable, too large,
wrong-version or invalid files are absent. Unknown top-level keys are ignored
and attribute keys outside the allow-list are dropped. Only a file holding
`factory.attempt.id` declares work; any other file only fills in attributes and
never overrides a declaration from elsewhere.

**Launch rule.** A worktree context lets an agent started in a slot be
attributed to it without any session segment. So a launch only moves the
launching session into the new slot when that session is not already working
somewhere:

- No live segment: the session opens a `launch` segment on the new attempt, as
  in section 2, unless it launched a slot before (section 2b): then it
  orchestrates, as below.
- A live segment on another slot's attempt: the session is orchestrating
  slots, not working in this one. Its segment is closed and a segment with
  reason `orchestrator` opens, at the same instant, on the session's
  **automatic** work unit and attempt. It never moves into the new slot.
- Already on its automatic attempt: it stays there.
- The two cases above apply only when **every** receiver of the repository's
  records advertises `slotlessAttempts: true` in `GET v2/capabilities` and the
  installed otel-hook reads worktree work contexts (version 0.16.0 or later, one constant in the
  CLI). Otherwise the session is **released**: its live segment is closed and
  none is opened, so its own usage stays at session level instead of landing on
  a slot it does not work in (an older otel-hook would also stamp every
  subagent's slot work with the automatic attempt). The strictest answer is
  taken, not one per receiver, because one session context and one stamp serve
  every destination. An `Attempt` with no slot is never sent to a receiver that
  has not advertised the capability.
- A slot launched without a work unit has no attempt: no segment changes.
- A resumed launch of the occupancy the session already works under changes
  nothing.

The automatic work unit has `source: "session"`, the id `session-` + the first
16 hex chars of sha256(`<agentTool>:<sessionId>`), and a title naming the agent
and the work units linked under it, in link order: `Claude Code session` before
any is linked, then `Claude Code session · ENG-1, ENG-2`, at most three listed and
` +N` for the rest. It is the only title HAR changes: each link retitles it and
republishes it. Its attempt has no slot, branch or base commit. It is
created on the first launch that needs it, in the repository of that launch,
and reused while it is live. HAR never ends it: it stands for the session, and
HAR cannot see a session end. Its segment is closed by the session's next
segment, like any other: an orchestrator that runs `work-bind` from a slot
joins that slot (section 2, `join`), and its next launch puts it back on the
same automatic attempt. Both records go to every receiver with the launch's
other records. The work unit of the slot the session held, and that of each
slot it launches while orchestrating, get the automatic unit as
`parentWorkUnitId` when they have no parent yet (an existing or explicit parent
is never changed); the parent is stored in HAR's own work unit record, so every
later publish of the unit carries it, and the held unit is republished at once.

**Attempt fields.** Every attempt a launch creates records `launchedBy`, the
agent session that ran it (`{ agentTool, sessionId }`, `null` when none was
detected), and `telemetry`: `enabled` when HAR telemetry is on and otel-hook is
registered for that session's agent tool, `disabled` when not, `unknown` when no
session was detected. When it is not `enabled`, the launch says so: the slot's
usage may have no cost. In ingest records ([ADR 0005](0005-ingest-contract-v2.md)),
`slotId`, `branch` and `baseCommit` of an `Attempt` may be `null` (an automatic
attempt), and `launchedBy` and `telemetry` are optional.

### 2b. Subagents: each one is attributed like its own session (amendment, Proposed)

- Status: Proposed (amendment to this ADR, 2026-12-14)

A Claude Code subagent reports its parent's session id, in hook events and in
the `CLAUDE_CODE_SESSION_ID` of every command it runs. With section 2 alone, a
launch run by a subagent binds its **parent**, and parallel subagents of one
session are one session: subagent B's launch closes subagent A's segment.

**Key.** A segment belongs to a context: a session, or one subagent of it,
keyed by (agent tool, session id, subagent id). The subagent id is the
provider's own (Claude Code's `agent_id`).
In HAR, `agentId` is the slot number, so the field is `subagentId`. Never a
path or a repository URL.

**Files.** A subagent that launched gets its own session context file, in the
same version 1 format, with `subagentId` set:

```
~/.har/sessions/<agent-tool>/<session-id>/subagents/<subagent-id>.json
```

The session's own file is unchanged. otel-hook 0.21.0 and later read, for an
event emitted inside a subagent, that subagent's file as well, and take its
segment in force before the session's. A subagent without a file, or without a
segment in force in it, takes its session's, as before.

**Which context launched.** No variable names the subagent running a command.
Claude Code's PreToolUse hook input does: it carries `agent_id` (and
`agent_type`) when the tool call comes from a subagent, and a PreToolUse hook
may return `hookSpecificOutput.updatedInput` to replace the tool's input. HAR
registers one PreToolUse hook in Claude Code's user settings, beside otel-hook
and under the same consent, matched to Bash and HAR's MCP launch tools. For a
subagent's call only:

- a Bash command that runs `har env launch` (as `har`, a path to it, or through
  `npx`, `pnpm exec` and the like) gets `--subagent-id <agent_id>` appended to
  each launch. An option rather than a variable prefix: Claude Code matches
  allow rules past only a few known variables, so a prefix would turn an
  allowed launch into a prompt;
- `har_launch_environment` and `har_recover_environment` get a `subagentId`
  argument (optional in their schema).

The hook returns no `permissionDecision`. Claude Code then evaluates its
permission rules against the changed input and asks, or not, as it would for
that input; the hook approves nothing. In auto mode the server reviewed the
input Claude wrote, and Claude Code may refuse a changed call once: a command
hook from settings changing a Bash call is exempt in most sessions, an MCP
call is not, so the hook leaves the MCP tools alone in auto mode. On any error,
input it cannot read or a command it does not follow (command substitution, a
here-document), it prints nothing and exits 0: the call runs unchanged and the
launch is its session's.

The launch reads the id (`--subagent-id`, `HAR_SUBAGENT_ID`, or the MCP
argument). With one, it binds that subagent only; without, the session, as
before. Nothing reads transcripts.

**Launch rule.** The rule of section 2a applies to the launching context's own
file. A subagent's launch never writes its session's file, with one exception:
from the second slot launched in the session, by it or by any of its
subagents, over the session's lifetime, the session's own turns go to its
automatic work unit (an `orchestrator` segment), and every such slot's work
unit in this repository is linked under it. A slot completed before the next
launch still counts: the session launched both. The same holds for a session
launching on its own: its second launch orchestrates, whether or not its first
slot is still live. A launch is one slot occupancy: a `work-bind` that rebinds
it, or a resumed launch, is not another. The count is per session id: Claude
Code's `/clear` starts a new id and a new count; `--resume` and compaction keep
both. The automatic work unit stays one per session, whichever context
triggered it.

**Gate.** All of this applies only when the installed otel-hook is 0.21.0 or
later, which reads a subagent's file and stamps its records with that
subagent's own work, client-side: every receiver then attributes them,
whatever it knows about subagents. Otherwise a launch is its session's, exactly
as before, and no subagent file is written. Receivers only decide where a
subagent's own `SessionSegment` goes: it is sent to a receiver that advertises
`subagentSegments: true` in `GET v2/capabilities`, and left out for one that
does not. Left out, not sent as its session's: a receiver that ignored
`subagentId` would key it as the session's segment of the same instant and
overwrite it. That receiver still gets the launch's other records, and its
session segments stay those of the session.

**Records.** `SessionSegment` gains an optional `subagentId`; its record key
gains it when set, so a subagent's segment and its session's opening at the
same instant are two records. A receiver resolves a record with
`otelhook.subagent.id` to that subagent's segment in force, else to its
session's; a record without one resolves as before. Session refs of a factory
run stay per session: a subagent's segment counts for its session.

**Shell-only work.** A subagent that only runs commands in a slot produces no
file event to place it by. Its launch binding covers it: its own segment is in
force for every record it emits until the slot ends.

### 3. Telemetry is stamped where it is produced

otel-hook reads the session context on every hook event. It already runs as
one short process per event, so the read is one small file per event. It adds
the attributes of the segment in force at the event's timestamp to **every
record it emits for that event**: spans, log records and metric points.

- **Where it lives in otel-hook.** otel-hook keeps providers free of files and of
  state between hook calls. The context read is therefore a core step, next to
  the payload enrichment step added in os-factory/otel-hook#67, not provider
  code. It is generic: a context directory laid out by agent tool and session
  id, holding attribute maps. otel-hook knows nothing about work units or
  attempts, so any harness can use it.
- **How HAR turns it on.** Claude Code strips `OTEL_*` variables from hook
  processes, so the context directory is set in the otel-hook config file HAR
  writes (or a hook command flag), never through an environment variable.
- **Precedence.** Context attributes override the same keys from the Resource. A
  session that moves from slot 1 to slot 2 must stop reporting slot 1's attempt,
  even though its environment still names it. This matches the precedence rule
  in the telemetry profile (os-factory/factory-commits#16).
- **No segment, no stamp.** With no context file, or no segment in force, nothing
  is added. The session is working outside any attempt (for example exploring in
  the main checkout before launch), and its telemetry shows as unassigned.
  Sessions that never call `har` stay unassigned: HAR does not guess.
- Subagent events use their parent session's context.

**Usage per attempt comes from stamped generation spans.** Since
os-factory/otel-hook#67, otel-hook generation spans carry the model and the
turn's token counts. Stamped with the attempt, they are the main source of
usage per attempt, for every provider and every destination, with no harvest
and no MC needed. Two gaps remain, handled in
[ADR 0005](0005-ingest-contract-v2.md):

- Claude Code subagent tokens are missing from turn totals until
  os-factory/otel-hook#68 lands. Until then MC keeps booking Claude Code usage
  from Claude Code's native telemetry.
- Hooks report no cost, so receivers price tokens themselves.

Provider-native telemetry and the CLI harvest become a cross-check and a
fallback. This settles the double-counting question: a receiver books each
provider from exactly one source, chosen by `otelhook.provider.id`.

**Worktree targets do not change the attributes.** otel-hook keeps reporting the
worktree a tool event targets (`vcs.ref.head.name`, hashed worktree id) as span
attributes. Touching a file in a worktree does not prove that the session works
on that attempt, so only the CLI-recorded segments decide the work identity. A
consumer may still use those span attributes, through ADR 0003's resolver, for
sessions that never called `har`.

### 4. Linking telemetry to a factory run

The correlation keys are the ones the proof already carries. No new key is
needed in git.

| Telemetry | Key to the factory run | How |
|---|---|---|
| Verification trace | `trace id = derive(run.id)` | `sha256("factory-run:" + run.id)[:32]`, the derivation proposed in os-factory/factory-commits#16. Known before export. Written to `predicate.telemetry.traceId` **and** to the trailer: `Factory-Run: <run-id>; trace=<trace-id>` |
| Verification spans | `factory.run.id`, `cicd.pipeline.run.id`, `factory.git.tree` | Attributes on the run span, equal to `predicate.run.id` and the statement's `gitTree` |
| Agent session telemetry | `factory.attempt.id` + time | Stamped at emission (section 3). Equal to `predicate.workUnit.attemptId` |

**Run window.** The agent telemetry of factory run R is every record with
`factory.attempt.id = R.attempt` and a timestamp at or before `R.finishedOn`.
The window is cumulative from the start of the attempt, because R verifies a
tree that all earlier work in the attempt produced. A view may also show only
the slice since the previous factory run of the same attempt.

**Session refs on the factory run.** At verify time, the CLI adds to the
**factory run** (keyed by the validation id, not the per-invocation run record)
the agent sessions whose segments for this attempt overlap the run window:

```json
"sessions": [
  { "agentTool": "claude_code", "sessionId": "8f0c…", "from": "…", "to": "…", "ranVerify": true }
]
```

When the same tree is verified again, the new factory run starts from the
list of the tree's previous run and merges its own sessions in, so the run a
commit binds lists every session that worked on that tree. The earlier run
keeps the list it was sent with. This lets a consumer that holds only
provider-native telemetry, keyed by `session.id`, find a run's sessions without
the factory attributes.

**What we do not do:**

- Agent spans never carry a run id. The run does not exist while the agent
  works.
- Session ids never go into a trailer. A run usually covers several sessions
  (subagents, resumed sessions, several agents). Session ids are specific to
  each provider, and a verifier never needs them. The attempt id, already in the
  signed predicate, is the stable key.

### 5. Evidence

Stage logs and artifacts are evidence of a factory run. The proof lists them by
SHA-256 (`stages[].artifacts[]`), so a copy from any store can be checked
against it. How they are captured, capped and stored is decided in
[ADR 0005](0005-ingest-contract-v2.md).

A run-level **evidence manifest** (run, tree, attempt, verification trace id,
session refs, stage artifact digests) is deferred to a later Factory Commits RFC
(the follow-up in os-factory/factory-commits#15). Until then the session refs
travel as part of the factory run record.

### 6. Servers store and display, they do not link

- **Telemetry:** otel-hook sends already-stamped OTLP to every destination
  (#522). MC and HQ are two of them.
- **Records:** the CLI sends work units, attempts, factory runs, session
  segments, commit bindings, proofs and evidence **directly** to each configured
  receiver, MC and HQ alike, with idempotent upserts. HQ no longer reads
  anything through MC (fixes #369). The contract is
  [ADR 0005](0005-ingest-contract-v2.md).
- **MC and HQ** aggregate and display. A work unit view is a query:
  - attempts by `workUnitId`;
  - factory runs and proofs by attempt;
  - commits by the commit bindings of those runs;
  - trajectory, spans and usage by `factory.attempt.id`;
  - the run window by `finishedOn`.

  No timeline resolution is needed for stamped data.
- **ADR 0003's resolver** stays in MC as a fallback for data that is not stamped
  (an older otel-hook, sessions that never called `har`). It is removed when
  stamping is the minimum supported version. HQ does not port it.
- **`factory.local.*` is no longer needed for attribution.** The #522 trade-off
  goes away: local paths are stripped for every destination unless it opts in.

### 7. Coherence rules

1. **One writer per id.** Only the CLI creates work unit, attempt, factory run
   and segment ids. Emitters copy them, and stores index them.
2. **Append-only with deterministic ids.** Retries and resyncs are no-ops. A
   correction is a new record (a closed segment, a new attempt), never an edit
   in place.
3. **Same records everywhere.** Every receiver gets the same records and the
   same stamped telemetry. Any receiver can be rebuilt from git, `.har/` and the
   session context files.
4. **One clock per link.** Segment times and event timestamps come from the
   same machine, so the run window is computed on one clock.
5. **Proofs never need telemetry.** Verification uses only git and the
   statement. Telemetry and evidence help a person read a proof, they do not
   make it valid.

### 8. What must land before 2.0.0

The changes split by whether they fix a format other tools depend on.

**Formats, required before 2.0.0** (changing them later is breaking):

- the verification trace id switches to the `factory-run:` prefix;
- `; trace=<id>` is written in the `Factory-Run` trailer;
- the session context file schema (version 1);
- #525's default switch: proofs go to MC and HQ, git notes become opt-in.

**Additive, planned for 2.0.0** (each can slip to a 2.x minor without breaking
anything, because the formats above already allow it):

- writing and closing segments, and otel-hook stamping;
- sending records, proofs and evidence directly to HQ;
- stage log capture and evidence upload ([ADR 0005](0005-ingest-contract-v2.md)).

Decoupling MC from HQ is the goal of 2.0.0, so the additive items are planned
for it. The split only says which items are allowed to slip.

## Consequences

Positive:

- Any OTLP destination, including HQ alone, a Collector or Langfuse, gets data
  linked to work units and attempts with no HAR server running.
- Usage per attempt is available for every provider from stamped generation
  spans, with no harvest and no MC.
- MC becomes optional for every purpose. A future local HQ only needs to store
  and display, so no linking logic is duplicated across MC and HQ.
- A factory run links to its telemetry through keys already in the signed
  predicate, and the trailer names the verification trace.
- The same rules work for any harness that writes session context and any
  backend that reads the telemetry profile.

Negative and costs:

- otel-hook needs the context-directory step and a minimum version bump.
- One small file read per hook event.
- Sessions that never call `har` stay unassigned unless a consumer runs the
  fallback resolver. This is deliberate.
- The session context is machine-local. That fits how agents run today. A
  remote agent needs its own producer to write it; the near-term case is an
  agent in a devcontainer, which needs the sessions directory mounted or a HAR
  CLI inside the container.

## Implementation plan

Formats first (section 8), then the additive work.

1. **HAR CLI:** switch `verificationTraceId` to the `factory-run:` prefix and
   pass `--trace` to `git factory trailers`.
2. **HAR CLI:** add the session context schema to `packages/schemas`. Write
   segments in `launch`, close them by attempt in `teardown`/`complete`. Record
   session refs on the factory run.
3. **otel-hook:** add the context directory as a core step next to the payload
   enrichment of #67, configured by file or flag. New minimum version.
4. **HAR CLI:** pin that otel-hook version and set the context directory in the
   config it writes.
5. **HAR CLI:** send records, proofs and evidence directly to each receiver
   ([ADR 0005](0005-ingest-contract-v2.md)). Remove the MC → HQ path (#369).
6. **MC:** query attempt views by stamped attributes first. Keep ADR 0003 as the
   fallback. Strip `factory.local.*` for all destinations by default again.
7. **Factory Commits:** os-factory/factory-commits#16 (linking strategy, trace id
   derivation, `trace=`), then the evidence manifest as a follow-up RFC.

## Changes proposed to Factory Commits

Tracked in os-factory/factory-commits#15.

In os-factory/factory-commits#16:

1. **Telemetry profile: "Linking telemetry to a factory run"**, replacing the
   two-line "Linking a proof to telemetry". The verification trace by trace id,
   verification spans by `factory.run.id` and `factory.git.tree`, agent
   telemetry by `factory.attempt.id` and the run window. It also says why agent
   telemetry cannot carry the run id.
2. **Stamping guidance.** A producer that binds an already-running session to an
   attempt SHOULD make the session's emitter add the work identity from that
   point on, and SHOULD NOT add it before. Record attributes override the
   Resource. A session context file is given as an informative example.
3. **Trace id derivation**: `sha256("factory-run:" + run.id)[:32]`, SHOULD when
   the producer starts the trace. Explicit ids take precedence.
4. **The trailer's `trace=`** names the verification run's trace, never an agent
   session, and equals `telemetry.traceId` when both are present.

Follow-up RFC:

5. **Predicate: run-level evidence**, an optional
   `evidence[]: { name, digest: { sha256 }, uri?, mediaType? }`.
6. **Evidence manifest profile**: run, tree and attempt ids, verification trace
   id, session refs `{ agentTool, sessionId, from, to }`, stage artifact
   digests, with the privacy rules of SPEC §6. Session ids are optional because
   they may identify a provider account.
7. **HTTP receiver profile:** accept manifest deliveries, idempotent by digest.
8. **Conformance:** test vectors for `evidence[]`.
