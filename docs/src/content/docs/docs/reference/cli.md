---
title: CLI reference
description: Commands and important options exposed by the HAR executable.
---

All repository commands accept `--repo <path>`; the default is the current directory.

## `har onboard`

Sets HAR up in a repository in seven steps, one screen each. Each step explains
itself in at most three lines, shows the default and the current state with each
question, and links the page with the details.

| Step | Asks (default) |
| --- | --- |
| 1. Welcome to HAR | Nothing: slots and worktrees, verify → complete, the commit gate, proofs, Mission Control and Kerno. `--skip-guide` skips it. |
| 2. This repository | Harness profile (an Xcode project suggests `ios`, else `default`), agents in parallel (`5`, `3` for `cli`/`ios`). Not asked: the plugins for the verification tools the repository already uses are added ([detection](/docs/guides/plugins/#detected-at-onboarding)). |
| 3. Your agents | Agents to set up (the ones installed on this machine). No skills question: the HAR workflow goes into `AGENTS.md`, the agent config file every agent reads; add skills with `har agents install`. |
| 4. Telemetry, a feature for you | Record agent sessions (yes), how much (**Outline**; Full or Usage), where: Mission Control on this machine (yes when Docker runs). Declining Mission Control offers the hosted Kerno portal instead. |
| 5. Commit gate and proofs | Commit gate (`warn`), proofs (`off`), where proofs go. |
| 6. Apply | Nothing: every write happens here, with one line per change. |
| 7. Help us improve HAR | Send crash reports to the HAR maintainers (yes; published builds only). |

At a terminal the steps are drawn as a git graph: each step opens a node, its
pipelines run down a rail, and answering closes it into a commit with a one-line
summary of the answers. Step 2 draws a slot for each agent in parallel, step 4
shows what one agent turn records at the chosen level and where it goes, and
step 5 previews a proof on the repository's own last commit: the
`Work-Unit`, `Factory-Run` and `Factory-Attestation` trailers (as placeholders),
the note with its verify stages, and the `har proof verify` check that reads them,
then draws where each proof goes. Animations last under a second and end on the static picture;
`HAR_NO_ANIMATION=1` turns them off. `--yes` and runs without a terminal print
plain lines.

Nothing is written before step 6, except the Kerno sign-in when you choose it in
step 4. Step 6 writes in this order: `.har/`, the commit gate and proofs (git-factory,
the notes refspec and `notes.rewriteRef`, the git hooks), `AGENTS.md`, skills, the
telemetry consent, the agent hooks and otel-hook (for the agents chosen in step 3
only), Kerno, then Mission Control.

```bash
har onboard [--repo .] [--yes] [--skip-guide] [--skip-init]
            [--profile default|cli|ios]
            [--telemetry full|outline|usage|off] [--kerno-trajectory|--no-kerno-trajectory]
            [--control|--no-control] [--kerno <portal-url>/<orgId>]
            [--plugins <id>,<id>...|--no-plugins]
            [--agent-slots <n>]
            [--error-reporting on|off]
            [--force]
            [--agents claude,cursor,codex] [--no-agents]
            [--cursor-rule|--no-cursor-rule]
            [--commit-gate off|warn|block]
            [--gate-mode block|warn] [--gate-scope worktrees|all]
            [--proofs off|notes|notes+trailers] [--proofs-push|--no-proofs-push]
```

Onboarding probes Docker first (`docker --version` + `docker info`). Docker is
required — Mission Control runs as a container and harness infra uses Docker
Compose — so a missing CLI or stopped daemon is warned about, reported in the
summary, and Mission Control is not offered by default until Docker works.

What each answer records, so `har env maintain` and `har env launch` follow it:

- **Agents** (step 3). Skills go to `.claude/skills/`, `.cursor/commands/` and, for
  Codex, `~/.codex/prompts/`. An installed agent you leave out gets no telemetry hook
  (`skipAgents` in the consent), also from a later `har telemetry enable`, `har env
  launch` or `har env maintain`. One you install later is asked about by the next
  `har env maintain` (the agents answered are `agentsAnswered` in
  `.har/manifest.json`). `--agents` answers both questions for this onboarding;
  `--no-agents` installs no skills. Without a choice in this run (`--yes` without
  `--agents`), the agents left out earlier stay out. `har telemetry enable --agents
  codex` hooks a left-out agent later and leaves the others as they are.
- **Telemetry** (step 4): consent to install HAR's hooks into the global settings of
  the agents chosen in step 3 — Claude Code, Codex and Cursor, each counted as installed
  when its `~/.claude`, `~/.codex` or `~/.cursor` directory exists. A no records
  `declined`, installs nothing and skips "how much" and "where". The answer is
  machine-wide (`agentHooks` in `~/.har/telemetry.json`, origin `onboard`).
  The level offered is the one already chosen on this machine, else `outline`, the
  default everywhere. `--telemetry <level>` answers without asking (`off` declines;
  `on` means `full`).
  Choosing Kerno runs the browser sign-in of [`har kerno connect`](#har-kerno) at once,
  and step 6 adds this repository to Kerno with everything — agent telemetry, runs and
  proofs — at the scope of the chosen level (`har kerno repos add . --scope <level>`).
  With neither Mission Control nor Kerno, it says the sessions are recorded nowhere yet,
  with the fixes: `har control up`, `har kerno connect`, `har telemetry destination add`.
  Kerno matches agent sessions to a repository by its remote URL: choosing Kerno for a
  repository with no URL remote (no `origin`, or a local path) says at once that Kerno
  gets its runs and proofs but not its agent sessions, with the fix (`git remote add
  origin <url>`, or `git remote set-url origin <url>`, then `har kerno repos add . --scope
  <level>`); the hand-off's "Traces go" line says it again.
- **Kerno from the portal** (`--kerno <url>`): the command the Kerno portal shows,
  `har onboard --no-control --kerno https://portal.kerno.io/<orgId>`. The URL's
  origin is the portal and its first path segment the org (a bare origin: that
  portal, any org); it must be `https`, or `http` for a local portal on `localhost`
  or `127.0.0.1`. Kerno is then the chosen destination: step 4 still asks how much
  to record (or takes `--telemetry`, or under `--yes` the machine's level) but not
  "Use the hosted Kerno portal instead?", and Mission Control is asked unless
  `--control` / `--no-control` answers it. The current Kerno connection is reused
  when it is that portal and, when the URL names one, that org; otherwise one line
  says which connection it switches from, and the browser sign-in runs with `org=`
  on the login URL so the portal preselects the org (picking another org there is
  kept, with a warning). This works with `--yes` and without a terminal too: the
  sign-in prints the login URL and waits for the browser, so a coding agent can run
  `har onboard --no-control --yes --telemetry <level> --commit-gate <gate> --kerno <url>`.
  Step 6 adds the repository at the chosen level, as `har kerno repos add . --scope
  <level>` does. Checked before step 1: the URL, a git repository (else it exits
  non-zero), and telemetry not `off` (`--telemetry off`, or a machine that declined
  under `--yes`, exits non-zero: Kerno needs at least `usage`); a repository with no
  URL remote goes on, with the warning above said first. A sign-in that does not
  complete exits non-zero before anything is written.
- **Commit gate** — `off`, `warn` or `block` — recorded in `.har/stages.json`
  (`commitGate`, with `recordedBy: onboard`). `--commit-gate off|warn|block`
  answers; the older `prompt` / `always` / `never` still work.
- **Proofs** — `off`, `notes` or `notes+trailers` (the `Work-Unit`, `Factory-Run`
  and `Factory-Attestation` trailers) — recorded as `HAR_FACTORY_PROOF` in
  `.har/harness.env`. A proof lets a reviewer or CI check that this exact commit
  passed a full verify, bound to its work unit. Each note holds the stage names,
  results and timings, digests of the stage logs, the git tree, the work unit and the
  HAR version: no code and no log text. Because the agent already ran the full
  verify on that tree, CI can run `har proof verify main..HEAD` instead of the same
  stages again; proofs are self-reported, so keep in CI what must run
  independently. When proofs are on, it asks where they go:
  local notes are always kept; you can also push them with the repository
  (`HAR_FACTORY_PROOF_PUSH=on`: the `pre-push` hook publishes them when a branch is
  pushed, before the branch; `--proofs-push` / `--no-proofs-push`) and send them to Kerno, already on when
  step 4 chose Kerno. Kerno receives the repository at scope `usage`: proofs, verify
  runs, and agent telemetry (tokens and cost) when the repository has a URL remote.
- **Crash reports** (step 7, published builds): asked last, apart from telemetry.
  Sent: the error, its stack trace, the command or tool name, the HAR version and the
  OS. Never sent: arguments, repository content, file contents or prompts.
  `--error-reporting on|off` answers. `har onboard` does not print the first-run
  crash-report notice other commands show: its question covers it.

`--yes` asks nothing and applies the documented defaults: telemetry on (the level
already chosen on this machine, else `outline`; a `declined` recorded earlier is
kept), HAR skills for the detected agents, proofs `off`, commit gate `warn` on a newly
scaffolded harness, crash reports on; Mission Control starts when Docker is
available; plugins for the verification tools the repository already uses. `--plugins a,b`
names the plugins instead (full scaffold), `--no-plugins` adds none. When nobody had answered the telemetry question yet, `--yes`
records the consent with origin `onboard-yes` (not `onboard`), prints that `--yes`
granted it with the commands that undo it, and — when stdin is not a terminal — adds
a warning that `--telemetry off` (or a level) chooses explicitly. A later interactive
`har onboard` or `har env maintain` asks the question again. Without `--yes`, without
a terminal and without `--telemetry`, onboarding records no consent and installs no
hooks.

The hand-off lists each choice with the command that owns it — `har telemetry …`,
`har kerno …`, `har env maintain --commit-gate` / `--proofs` / `--proofs-push`,
`har proof disable` / `sync`, `har error-reporting on|off` — so changing one answer
never means onboarding again. Then the next steps: commit `.har/`, adapt it with your
agent, launch, verify. The adaptation prompt is written to `.har/ADAPT-PROMPT.md`
(one line points to it, and onboarding offers to copy it on a terminal where a
clipboard works; `--yes` never copies), not printed.

This is the first-run command for a new repository — do not substitute `har env
init` in user-facing copy.

Opting into Mission Control during onboarding adds the repository to a saved
sync selection. `--no-control` skips Mission Control, the local dashboard: it
does not start a server and does not add the repository (interactively, step 4
then offers the hosted Kerno portal instead, signing in in the browser; with
`--kerno <url>` it is not asked, Kerno is that portal); the
summary still says `already running` when one is up, and `not started` when none
is.
Commit `.har/` in this checkout before the first `har env launch` — a worktree
is cut from HEAD, and that setup commit has proof level `none` until a full
verify of the same tree adds a note. See
[Quick start](/docs/getting-started/quick-start/).

`--agent-slots <n>` sets how many agents may run in parallel (`1`–`10`), written to
`.har/stages.json` as `agentSlots.max`. Step 2 asks this when the flag is omitted
(the practical limit depends on machine resources and stack cost). With `--yes` and
no `--agent-slots`, the profile template default is kept.

## `har env`

| Command | Purpose |
| --- | --- |
| `init` | Mechanical scaffold of `.har/` (fixtures / `--force`). Humans use `har onboard`. |
| `maintain` | Validate, compare templates, and prepare or finalize an upgrade |
| `add-plugin [plugin]` | Install a plugin (bundled id, path, npm, or git — registers stages) |
| `add-stage [id]` | Deprecated plugin alias for `add-plugin` (`--custom` removed in 1.0 — see `har plugin create`) |
| `preflight <id>` | Check ports, processes, Docker, slot occupation, and untracked worktree paths |
| `setup-infra` | Set up shared infrastructure (Docker services, template DB, or the iOS toolchain) |
| `launch <id>` | Start a fresh session (new worktree from `--repo` HEAD) |
| `recover <id>` | Resume a failed or partial launch |
| `verify <id>` | Run quick or full verification |
| `complete <id>` | Reuse last matching full validation, teardown, keep branch (`--verify` to re-run) |
| `teardown <id>` | Free a slot without a completion validation; keep branch |
| `doctor` | Validate the harness contract (schema, stages, scripts, port lanes, env.template) |
| `eject` | Vendor the runtime into `.har/runtime/` for offline ownership |
| `adopt` | Return an ejected harness to the packaged runtime |
| `status` | Inspect all slots |
| `logs <id> [service]` | Show recent logs for a slot (optionally one service) |
| `agent <id> <command>` | Per-slot ops: `status`, `logs`, `restart`, `psql`, `health`, `url`, `reset-db`, `slow-queries`, `exec`, `attach` |
| `run-stage <id> <stage> [args..] [-- args..]` | Run one registered harness stage by id, as verify runs it: in the slot work dir with `WORK_DIR`, `AGENT_ID` and the slot env file; args after `--` pass through verbatim |
| `artifacts` | List result files under `.har/artifacts/` |
| `stop-services` | Stop the repo's shared containers once every slot is free (`--volumes` also deletes their data) |
| `cleanup` | Discover stale sessions and orphan worktrees across registered repos |
| `runs list` | List persisted run records |
| `runs get <runId>` | Return one run record |

### Initialization

First-time humans should run `har onboard`. `har env init` is the mechanical
scaffold (same `initHarness` core as onboard and `har_init_harness`) — use it
for fixtures and `--force` wipes, not as the advertised first-run command.

```bash
har env init [--profile default|cli|ios] [--yes]
             [--smoke] [--force] [--verbose]
             [--agents claude,cursor,codex] [--no-agents]
             [--cursor-rule|--no-cursor-rule]
             [--commit-gate prompt|always|never]
             [--gate-mode block|warn] [--gate-scope worktrees|all]
```

`--force` replaces an existing harness and is destructive.

### Maintenance

```bash
har env maintain [--yes] [--finalize] [--verify-line]
                 [--summary <text>] [--agents <targets>] [--verbose]
                 [--cursor-rule|--no-cursor-rule]
                 [--commit-gate off|warn|block]
                 [--gate-mode block|warn] [--gate-scope worktrees|all]
                 [--proofs off|notes|notes+trailers] [--proofs-push|--no-proofs-push]
                 [--telemetry on|off|full|outline|usage]
                 [--error-reporting on|off]
```

`maintain` also moves a `verificationStages` list to the required
`verify` pipeline, and prints what it did: a pipeline already called `verify` is renamed
to `verify-team`, a list next to HAR's own `verify` pipeline is added to that line's
gate, and a list that names an unregistered stage is left as it is
([Moving to the verify pipeline](/docs/guides/upgrading/#moving-to-the-verify-pipeline)).

Besides validating `.har/`, `maintain` runs the steps of
[`har onboard`](#har-onboard) whose answer is not recorded yet, in the same order and
with the same screens, and skips the rest: your agents (only the installed agents this
repository never answered about — a 1.x repository, or an agent installed since; the
agents already set up keep their skills), telemetry (consent, also when it was only
inferred from hooks an earlier HAR installed, origin `grandfathered`; the level only
when none was chosen, default Outline; then where, as in onboarding: Mission Control
on this machine, else the hosted Kerno portal, else "recorded nowhere yet" with the
fixes), the commit gate, proofs and where they are stored, then crash reports last.
When the consent is already answered, the telemetry step is skipped unless telemetry
is on and recorded nowhere (no Mission Control set up on this machine and no
destination, Kerno included): then it asks only where, so an existing install gets
the Kerno offer. Kerno chosen for a repository with no URL remote counts as an
answer: maintain then prints why Kerno gets no agent sessions, and the fix, instead of
asking again. A `--telemetry` level that turns recording on with nowhere to send
it asks where too. It asks before it changes anything and before it
prints the maintenance or migration prompt (saved to `.har/ADAPT-PROMPT.md` or
`.har/MIGRATE-PROMPT.md`; maintain prints the path, the length and what it does, then
offers the clipboard on a terminal where one works, never under `--yes`), then records each answer (origin
`maintain`). A recorded answer is never asked again nor changed, unless a flag names a
new one: a gate turned off stays off, and hooks you removed are not reinstalled.
`maintain` is also how one answer changes later: `--commit-gate`, `--proofs`,
`--proofs-push`, `--telemetry`, `--error-reporting`.

On a repository last maintained by HAR 1.x (`cliVersion` in `.har/manifest.json`),
it first prints a short 2.0 announcement with the breaking changes that apply to
this repository and lists the open questions, and it ends with a checklist (commit
`.har/`, CI files that use removed variables, `har kerno connect`).

`--yes`, or a run without a terminal, asks nothing, keeps every feature as it is and
turns on nothing new; explicit flags still apply. The summary prints one line per
feature with its state and how to change it. `maintain` creates
`.cursor/rules/har-workflow.mdc` only on `--cursor-rule`; it refreshes one that
exists.

A repository with neither a `verificationStages` list nor the `verify` pipeline gets a
warning, and nothing is written: the `verify` pipeline is required at `full`, so creating
it makes commits depend on it, and that is the team's choice. `--verify-line` creates
it, with the profile's default stages.

`--finalize` only records the adaptation: new checksums in `.har/manifest.json`
and the HAR section of `AGENTS.md`. It asks nothing, refreshes no hook, Cursor rule
or skill, and keeps every feature as it is; explicit flags still apply. Without
`--summary` it keeps the recorded adaptation summary and `createdAt`. A plain
`maintain` writes `.har/manifest.json` only when this HAR is newer than the one that
last wrote it, so a drift check leaves no diff.

### Plugins and stages

```bash
har env add-plugin --list
har env add-plugin <id> [--force] [--with-ci]
har env add-plugin ./my-plugin [--force]
har env add-plugin @org/har-cypress [--force]
har env add-plugin github:org/har-plugin [--force]
har plugin create <id> [--kind <kind>] [--description <text>]
                       [--package-fragment] [--force]
har plugin list
```

`add-plugin` installs a framework bundle that registers one or more stages
(bundled id, local plugin id, path, npm package, or git URL). `--list` prints the
bundled ids; each has a page under [Plugins](/docs/guides/plugins/). `--with-ci`
also copies the CI workflow, for the plugins that ship one. Installs are
recorded in `.har/plugins.json` with their source kind. Bundled plugins are
discovered from disk — no core enum edit is required to ship a new id.
`har plugin create` scaffolds a project-owned plugin at `.har/plugins/<id>/`
(manifest, contract-compliant stage script, README); implement its TODO, then
install it with `add-plugin <id>`. `har env add-stage playwright` remains as a
deprecated alias of `add-plugin playwright`; `add-stage --custom` was removed
in 1.0 — one-liner checks are plain command stages in `.har/stages.json`. See
`.har/STAGES.md` in every generated harness and the [Plugins](/docs/guides/plugins/)
guide.

A **verification pipeline** is the other bundle kind: it registers stages but never adds
them to `verificationStages`. `add-plugin` refuses a pipeline bundle and points at
`har pipeline add` — see [`har pipeline`](#har-pipeline).

### Launch and recovery

```bash
har env preflight 1 [--json]
har env launch 1 [--no-worktree] [--claude] [--resume]
  [--work-id <id>] [--work-source <name>] [--work-url <url>]
  [--work-title <title>] [--parent-work-id <id>]
  [--work-link <source|url|label> ...]
har env recover 1
har env work-link --work-id <id> [--link <source|url|label>]
  [--source <name> --url <url> [--label <text>]]
har env work-bind [<id>] --work-id <id> [--work-title <title>] [--work-url <url>]
  [--work-source <name>] [--parent-work-id <id>] [--work-link <source|url|label> ...] [--json]
```

Every `launch` creates a **new** session from the current HEAD of `--repo` (the
main checkout). Occupied slots always block a new launch — the error message
prints the upcoming base so you can confirm it before freeing the slot.

An occupied slot must be freed before relaunching: `har env complete 1` (or
`teardown 1`), then `har env launch 1`. Launch never chooses `main` for you.
If the worktree has uncommitted changes, commit or discard them in the
worktree first. Use `--resume` / `recover` only for a failed or starting
launch — it is not a way to replace an active session.

Work metadata is optional and backward compatible. Bind when the task names a
tracker issue or ticket: pass a short repo-scoped `--work-id`, plus `--work-source`,
`--work-url`, and `--work-title` when known. Add secondary links with repeatable
`--work-link source|url|label`, or later with `har env work-link`. A fresh bound
launch creates an immutable attempt UUID; `--resume` preserves the failed session's attempt.

When the work id is only known after launch (a slot started from a panel, an
agent that learns the ticket by reading the task), bind it to the running slot
with `har env work-bind`. Without `<id>` it binds the slot whose work dir
contains the current directory, so an agent can run it from its worktree:

```bash
har env work-bind --work-id FE-2071 --work-title "Bind work after launch" \
  --work-url https://linear.app/acme/issue/FE-2071
```

A binding always mints a new attempt and writes it to the slot (`har env
status` shows the unit). A first binding's attempt covers the slot since its
launch. Rebinding to another unit starts a new attempt from now: the previous
unit keeps its attempt, run records, validations and usage, and is closed as
`abandoned`. Binding the unit the slot already carries only merges metadata.
A unit already bound to another slot is refused. The `.env.agent.<id>`
attribution is rewritten for processes started afterwards; agents already
running are attributed through the slot record.

A worktree only materializes what is in `HEAD`. Preflight and launch warn when
untracked (not gitignored) paths will be missing from the session worktree —
the count plus a few examples. Track them, or launch with `--no-worktree`. The
check is skipped when worktrees are off (see [`har worktree`](#har-worktree)) and
for a `--no-worktree` launch. The same warning appears in `har env status --json`, MCP launch
`stderr`, and `har env launch`.

### Verify and finish

```bash
har env verify 1 [--full] [--json] [--pipeline <id> --station <id>]
har env complete 1 [--verify]
har env teardown 1 [--delete-branch]
```

`complete` reuses the last passing full validation for the current tree. Pass
`--verify` to re-run full verification if the worktree may have changed. Proofs are
published when the branch is pushed (the `pre-push` hook), not by `complete`. When
proofs are on and the session branch is already on its upstream but its proof never
got out (pushed with `--no-verify`, or before the hook was installed), a successful
`complete` publishes it ([`har proof publish`](#har-proof)); a failure is a warning,
not a failed complete.

A passing `verify --full` sends its proof to Kerno right away when the repository is
connected, pushed or not, within the publish time limit (`HAR_PROOF_PUBLISH_TIMEOUT`,
8 seconds); what does not go out stays queued and is retried by `git push` and later
commands. When HEAD, with the verified tree, is already on its upstream branch, it
also publishes the note (no later push will run the hook). Either says so in one
line (`proofPublish` in MCP).
`--skip-verify` is a deprecated no-op (skip is the default).

Verify runs the harness definition of the tree it verifies: the slot work
dir's own `.har/stages.json`, its stage scripts and its
`.har/hooks/pre-verify.sh`, whichever checkout you run it from. A harness
change committed (or just edited) on the session branch is the one verified,
and the factory run and the Factory Commits proof list that file's stages and
its digest. `run-stage` and `har pipeline gate --agent <id>` (with the slot's pipeline
programs) do the same. Only when the work dir has no `.har/stages.json` — a
harness not committed yet — do they read the main checkout's. What belongs to
the machine rather than the tree stays in the main checkout: the slot registry,
run records and validations, `harness.env` (ports, infrastructure,
`HAR_FACTORY_PROOF`), shared infrastructure state under `HAR_HARNESS_DIR`, and
personal `local/` scripts and overlay stages. The verify banner prints the
`stages.json` it runs.

Default verify output is the live progress lines on stderr (and a one-line
summary). It does **not** reprint the machine JSON contract — that blob
duplicates step logs already shown. Use `--json` when a script needs the
structured result. Passing steps omit `output`; failed steps keep a truncated
excerpt. MCP `har_run_verification` returns the same slim shape.

Each verify keeps every stage's combined stdout and stderr, capped to the last
1 MiB (a longer log starts with one `[har] <N> bytes dropped, last <K> bytes
kept` line; the cap includes that line), in
`.har/artifacts/<factory-run-id>/<stage-id>.log` in the slot. Every verify is
a new factory run with its own id, log directory and trace, even when the tree
was verified before, so a failed verify followed by a passing one leaves two
runs. The validation record of the tree points at its latest run. The factory
run lists each stage's log and the files the stage wrote under
`.har/artifacts/` with their SHA-256, and a full verify's Factory Commits proof
lists the same digests in `stages[].artifacts[]`. The factory run also records
the agent sessions that worked on the attempt up to the verify (plus those of
earlier runs of the same tree) and, with `--pipeline` and `--station` (MCP `pipeline`,
`station`), the verification pipeline station it ran at.

Each slot writes in its own work dir, so slots never overwrite each other's
reports. After each verify HAR also saves the run's logs and reports in the main
checkout, under `.har/artifacts/<factory-run-id>/`. Teardown saves there, under a
new id, whatever the slot still holds that no verify saved (a report from
`run-stage` or a pipeline gate). `har env artifacts` in the main checkout lists
them. The newest 50 saves are kept, and git ignores the folder.

`har env launch` records which agent session launched the slot in
`~/.har/sessions/<agent-tool>/<session-id>.json` (attempt, work unit, slot,
repository URL and branch; never paths). `teardown` and `complete` close the
attempt's open segments in every session file, whoever runs them.

**The `verify` pipeline.** In a repository that has a team pipeline called `verify`
and no `verificationStages` list in `.har/stages.json`, verify runs that line
instead of the list. `har env verify <id>` runs it up to its `quick` station.
`--full` runs it up to `full`, then every other required pipeline, like
`har pipeline gate --agent <id>`. A required line that fails makes the full verify
fail, exactly as it makes the commit gate refuse the change. The text output adds
a section for each line, and `--json` and MCP `har_run_verification` add `line`
(e.g. `verify@full`) and `requiredLines` (`pass`, and for each line `lineId`,
`station`, `pass`, `skipped`, `reusedFrom`, `failed`). Each run is also recorded
as the `verify` pipeline's gate run and its result for the tree, so a later
`har pipeline gate` reuses it. The validation record, factory run, proof and trace are
the same as before. It works the other way too: `har pipeline gate --agent <id>` running
the `verify` pipeline is a verify. Up to `full` it records the full verification the
commit gate reads, the `har-verify-full` proof and a verify factory run, as
`har env verify <id> --full` would; up to `quick`, a quick verify (factory run
policy `har-verify-quick`). In a repository that still lists `verificationStages`,
verify runs that list as it always has. When `--pipeline` is left out, commands
that pick "the only installed pipeline" skip `verify` unless it is the only one.

**Verification pipelines after verify.** Except for the `verify` pipeline above, verify
never runs a [pipeline](#har-pipeline) and never asks about one. When pipelines are installed and verify passes, it lists
them as an optional next step, each with the command that runs every station
against the slot it just verified:

```
Optional next step — verification pipelines installed (not run by verify):
  alpha-line    Alpha (S1 → S2, next: S2)
    har pipeline gate S2 --pipeline alpha-line --agent 1
  example-line  Example verification pipeline (S1 → S2 → S3, all stations green)
    har pipeline gate S3 --pipeline example-line --agent 1 --force
What a line checks: har pipeline describe <id>
```

`--force` appears for lines that declare an opt-in env var. `--json` and MCP
`har_run_verification` return the same data as `lines` (`lineId`, `title`,
`stationIds`, `nextStationId`, `allGreen`, `runAll: { station, force, command }`).
With the `verify` pipeline, the list shows only the optional lines that are not
green yet, because full verify already ran the required ones. Use `har pipeline
describe <id>` (MCP: `har_pipeline_describe`) to decide whether a pipeline covers your
change.

### Doctor

```bash
har env doctor [--json]
```

`doctor` validates the harness contract and exits `0` on pass, `1` on errors
(so it slots into CI): the running CLI is not older than `manifest.cliVersion`,
`harness.env` against the schema, `stages.json` against
the registry schema, every registered stage's script/command file exists and is
executable, the lifecycle stages (launch/verify/teardown) resolve,
`verificationStages` ids resolve to registered stages, infra port lanes are
coherent (no overlaps, defaults inside scan ranges), `env.template` only
references variables launch substitutes, as plain `$VAR` / `${VAR}` (anything
else — including `${VAR:-default}` and other shell parameter syntax — is written
literally to `.env.agent.<id>`, reported as a warning), and slot registry entries point at
existing worktrees. Every finding carries a remedy. Doctor also runs
automatically inside `har env maintain` and before every `launch` — a broken
adaptation blocks the launch instead of failing mid-session. A stale CLI vs a
newer harness is a single upgrade error, not a list of missing lifecycle
scripts. Pre-1.0 harnesses
report contract findings as warnings until they migrate. On an ejected
harness, doctor additionally checks the vendored runtime exists and the
user-owned scripts are executable. MCP twin: `har_doctor`.

### Eject and adopt

```bash
har env eject [--yes]
har env adopt
```

`eject` is the explicit, supported path for power users who want to own the
runtime: it vendors the complete HAR runtime bundle into `.har/runtime/` —
no `har` on PATH, no npx fallback. Invoke it as
`node .har/runtime/har.cjs env …`. The choice is recorded in
`.har/manifest.json` (`ejected`, `ejectedVersion`). From then on the vendored
runtime is user-owned: `maintain` reports no upstream drift for it, and
upstream fixes reach it only by re-ejecting. Support covers issues
reproducible with the packaged runtime; changes made to an ejected runtime
are yours to maintain. Config surface files (`harness.env`, `stages.json`,
`stages/`, docs) stay managed either way.

`adopt` reverses it: removes `.har/runtime/` and clears the manifest record,
preserving the config surface. Both commands are deliberately CLI-only (no
MCP twin) — runtime ownership is a human policy decision with an interactive
confirmation (`--yes` for automation).

### Status and runs

```bash
har env status [--json | --watch]
har env logs 1 [service]
har env run-stage 1 <stage> [args..] [--json]
har env artifacts [--stage <id>] [--json]
har env stop-services [--volumes] [--repo <path>] [--json]
har env cleanup [--dry-run] [--yes] [--repo <path>]
                [--keep repo:agentId,/path/to/worktree]
                [--stale 7] [--orphans] [--include-review] [--json]
har env runs list [--stage <id>] [--limit 50] [--json]
har env runs get <uuid> [--json]
```

`status` has one implementation on every surface: the structured collector
behind `--json` is the source, the text view is rendered on top, and MCP
`har_get_status` returns the same object. Status is a pure read — it writes no
run records. For each slot in use it says where the code lives: the `main checkout`,
a `worktree` HAR created (and the branch it started from), or an `external worktree`.

`status --watch` (`-w`) keeps one row per slot up to date in place, without taking
over the screen, until ^C:

```text
os-factory/har · 1 running · 1 active · 1 free  ^C to stop
 1  ⠹ verify  <=====-------> 4/9 unit-tests 42s  worktree       main-1a2b-har-agent-1-x7k2 from main  dirty
 2  ✓ active  verify pass · last run 5m 0s ago   main checkout  fix/bar
 3  · free
```

A running verify shows the stage it is on; `--json` and `har_get_status` carry the
same as `running`. It needs an interactive terminal, so scripts should use `--json`
instead. Colors follow the terminal and `NO_COLOR`.

`run-stage` executes any stage registered in `.har/stages.json`
(the CLI twin of MCP `har_run_stage`). On a launched slot it runs a project
stage the way verify does: from the slot's work dir with `.env.agent.<id>`
sourced (pinned Node, ports) and `WORK_DIR` / `AGENT_ID` / `ENV_FILE` exported.
`artifacts` is the twin of
`har_list_artifacts`.

`stop-services` stops what the repo's slots share: the containers in
`HARNESS_INFRA_SERVICES` and the apps in `.har/ecosystem.shared.config.cjs`.
Teardown leaves them running and prints this command when the last slot is freed.
It refuses while any slot is held, here or in another registered clone with the
same `HARNESS_PROJECT_NAME`. Don't run it during a launch: a slot is recorded only
after its services start. Volumes are kept unless you pass `--volumes`.

`cleanup` scans every repo in `~/.har/repos.json` (plus `--repo` when set),
classifies active slots and orphan directories under `~/worktrees`, and runs
full harness teardown for approved rows. Use `--dry-run` to preview the plan;
pin live sessions with `--keep har-portal:4` or a worktree path.

## `har pipeline`

```bash
har pipeline create <id> [--stations S1,S2,S3] [--title <text>]
                     [--description <text>] [--opt-in-env <VAR>]
                     [--no-gate-stage] [--personal] [--force]
har pipeline add <id|./path|@org/pkg|github:org/repo> [--personal] [--force]
har pipeline promote <id> [--json]
har pipeline require <id> [--station <station>] [--json]
har pipeline unrequire <id> [--json]
har pipeline list [--scope team|personal] [--json]
har pipeline describe [id] [--json]
har pipeline gate [station] [--pipeline <id>]... [--all] [--agent <slot>] [--force] [--rerun] [--json]
```

A **verification pipeline** is a program: an ordered set of stations plus a cumulative
gate. It composes what HAR already has — work units, slots, stages, plugins,
skills, MCP — and is installed through the same channels as a plugin (path →
git → bundled id → npm).

The difference is the apply path. Installing a pipeline registers its stages in
`.har/stages.json` and records the install in `.har/lines.json`, but **never**
touches `verificationStages`. Default `har env verify --full` takes exactly as
long as it did before. Pipeline gate stages run on demand:

```bash
har pipeline gate S2 --pipeline my-line            # one line, up to station S2
har pipeline gate                              # every required line, up to its required station
har pipeline gate --pipeline a-line --pipeline b-line  # named lines, each to its last station
har pipeline gate --all                        # every team line, each to its last station
```

Running several lines, every line runs even when an earlier one fails, so one
call reports everything to fix; each line still stops at its first failing
station. The command exits 1 unless every line that ran passed. A pipeline whose
opt-in env var is not set is skipped; a skipped **required** pipeline counts as not
passed. Personal pipelines run only when named. Each run is also recorded against
the working tree it checked, in `.har/validations/lines/<tree>.json`.

Gates do not repeat work. A line that already passed the station, or a later
one, on this exact working tree runs nothing and reports "already passed on
this tree"; its gate record points at the run that passed (`reusedFrom`). Any
file change makes the tree new and runs it again. Within one call, a stage that
several lines share runs once, and its result counts for each of them (shown as
reused). Single stages are never reused across calls: a stage can depend on
ignored output an earlier stage left, such as `dist/`, which the tree hash does
not see. `--rerun` turns both off and runs everything (`--force` is unrelated:
it runs a pipeline whose opt-in env var is not set). A line that needs a stage with
`"reuse": false` (it reads input outside the files, such as a ticket or a
server's analysis) is never reused across calls: it always runs.

In CI (the `CI` environment variable is set), `ci.lines` in `.har/stages.json`
decides how pipelines are checked. Its default and for now only value, `rerun`, never
takes a pass recorded earlier for the tree: every line runs. A stage several lines
share still runs once per call. With no required pipeline to check, `har pipeline gate`
in CI warns and passes; `ci.requireLines: true` makes it fail. See
[Run HAR in CI](/docs/guides/verification/#run-har-in-ci).

With [Factory Commits proofs](/docs/guides/factory-commits/#proofs-for-verification-pipelines) on,
each line that runs stages also gets its own proof, policy `line:<line>/<station>`,
and the next commit of that tree carries it in its note, next to the full verify's
proof (never alone). A failed pipeline is attested but not noted; a reused pass keeps
the proof of the run it reused. The `verify` pipeline gets the verify's proof
(`har-verify-full`), not one of its own.

`har pipeline list` is the inventory: each installed pipeline's title, first sentence
of its description, stations, progress and the command that runs every
station, plus the pipelines available to install. `har pipeline describe <id>` shows
what a pipeline checks and where it stands — description, stations with gate
progress, each gate stage with its description and last run, registered
stages, any stage that leaked onto the verify plan, and slots in flight — so
you (or an agent) can decide whether a pipeline covers your change before running
it. Without an id it describes every installed line.

After a passing `har env verify`, the installed pipelines are listed as an
optional next step (see [Verify and finish](#verify-and-finish)).

`gate.stages[].fromStation` is the ratchet: a stage tagged at a station is
required at that station **and every later one**, so growing a pipeline can never
drop an earlier station's checks.

`har pipeline create` scaffolds a publishable bundle at `.har/lines/<id>/`
(`line.manifest.json`, `line.json`, an off-verify gate stage, README);
`har pipeline add <id>` installs it. Publishing to git or npm later needs no format
change.

Pipelines have a **scope**. A team pipeline (the default) lives in `.har/lines/<id>/`
and `.har/lines.json`, both committed. Pass `--personal` to `create` or `add`
to keep a pipeline for your own workflow instead: it lives in `.har/local/lines/<id>/`
and `.har/local/lines.json`, its stage scripts are copied to
`.har/local/stages/`, and `.har/local/` is gitignored (`har env maintain` adds
the rule to older harnesses). `list`, `describe`, `gate` and the pipeline offer
after `har env verify` read both scopes and tag each line `[team]` or
`[personal]` (`scope` in `--json`). `har pipeline list --scope personal` (or
`team`) shows only that scope. `add` and `create` say who will see the pipeline:
only you, or your team and CI once you commit it. An id may exist in only one
scope; installing the same id in both is refused, and `har env doctor` reports
one made by hand.

A personal pipeline's stages go to the gitignored overlay `.har/local/stages.json`,
never to `.har/stages.json`, so installing one leaves every committed file
unchanged. HAR reads both files, so `har pipeline gate` and `har env run-stage` run
overlay stages. The overlay can hold only `stages`, and `har env verify` reads
the committed file alone, so overlay stages never run on verify. A stage id in
both files is an error, never an override. Reinstalling a personal line from an
older HAR (`har pipeline add <id> --personal --force`) moves its stage from
`.har/stages.json` into the overlay. `har env doctor` warns about any that are
left.

Git does not copy gitignored files into a new worktree, so a worktree slot has
no `.har/local/` of its own. Inside a slot, HAR reads and writes the main
checkout's `.har/local/` instead, just as run records already live in the main
checkout. A personal pipeline you install once shows up in every slot, and
installing one from a slot puts it in the main checkout. Its gate still runs in
the slot: the stage script comes from the main checkout, and it runs with the
slot's work dir as its working directory.

`har pipeline promote <id>` shares a personal line with the team. It moves the
line from `.har/local/` into `.har/lines/<id>/`, copies its stage scripts to
`.har/stages/`, moves its stages from the overlay into `.har/stages.json`, and
moves its ledger entry into `.har/lines.json`. `verificationStages` is not
touched. The result is an ordinary diff; the command prints the files to
commit. It checks everything first and rolls back on a failed write, so a pipeline
never ends up in both scopes. A pipeline you only scaffolded with
`har pipeline create --personal` can be promoted too. Promoting runs one way: there
is no demote, because teammates and CI may already rely on a team line.

`har pipeline require <id> [--station S]` marks a team pipeline as required up to
station `S` (default: its last station); `har pipeline unrequire <id>` drops it.
The policy is a `required` block on the pipeline's entry in the committed
`.har/lines.json` — not in the pipeline program, which is a shared bundle — and
`har pipeline add --force` keeps it. `har pipeline list` and `describe` show it. The
commit gate and `har env complete` refuse a tree on which a required pipeline has
not passed, at its required station or a later one; `har pipeline gate` with no
pipeline runs every required line. (Up to HAR 2.6, `required` was only recorded
and checked by `har env doctor`: it did not block commits or `complete`.) Only
team pipelines can be required: `har env doctor` fails on a required personal
pipeline, on a required station the program does not have, and on a gate stage up
to the required station that is not registered in the committed
`.har/stages.json`.

Poka-yoke runs both ways: `har env add-plugin` refuses a pipeline bundle, and
`har pipeline add` refuses a verification-plugin manifest. If a check should gate
*every* verify, it is a plugin, not a line. `har env doctor` fails if a pipeline
stage ever appears in the verify plan: `verificationStages`, or the `verify`
pipeline's gate in a repo without the list. Only the `verify` pipeline itself joins verify.

See the [Verification pipelines](/docs/guides/verification-pipelines/) guide.

## `har agents`

```bash
har agents install [--claude] [--cursor] [--codex]
                   [--agents <targets>] [--force]
har agents remove [--claude] [--cursor] [--codex]
```

Without target flags, HAR detects supported agent directories.

## `har preferences`

```bash
har preferences show [--json]
har preferences configure
har preferences configure --cursor-rule <auto|on|off>
  --agents <auto|none|claude,cursor,codex>
  --commit-gate <prompt|always|never>
  --gate-mode <block|warn>
  --gate-scope <worktrees|all>
```

Preferences are user-level defaults stored in `~/.har/preferences.json`.
Repository policy remains visible and versioned in `.har/stages.json`.

## `har hooks`

```bash
har hooks install [--repo .] [--force | --managed]
har hooks uninstall [--repo .]
har hooks status [--repo .] [--json]

har hooks install --claude
har hooks uninstall --claude
```

The default installs the Git commit gate. When `core.hooksPath` points at a
managed directory (husky), it installs the workers and the proof setup, reports
the hooks that are not active and prints the block for each; `--managed` adds
those blocks to husky's tracked `.husky/<hook>` files instead, and `--force` writes
into the `core.hooksPath` directory. See
[Husky and other managed hooks](/docs/guides/verification/#husky-and-other-managed-hooks-corehookspath).
`--claude` selects the Claude Code main-checkout edit guard instead. `har hooks check` and `har hooks record-commit`
are internal hook workers invoked by Git, not day-to-day commands. So is
`har hooks commit-msg <file>`, which is installed only when `.har/harness.env`
(in the main checkout) sets `HAR_FACTORY_PROOF=notes+trailers`.

Proofs are opt-in: `install` installs `git-factory` and runs `git factory setup` only
when `HAR_FACTORY_PROOF` is `notes` or `notes+trailers`; unset means off, whatever
`git-factory` is on the machine. When the mode no longer uses them, `install`
removes, and prints, what HAR added for proofs: the notes fetch refspec and
`notes.rewriteRef` and the `pre-push` hook (mode off), and the trailer `commit-msg`
worker and HAR's block in the `commit-msg` git runs or in husky's (any mode but
`notes+trailers`). It never touches `refs/notes/factory`. `uninstall` also removes
that git config. `status` shows the mode, and lists what is left from an earlier mode.

With proofs on (`notes` or `notes+trailers`), `install` also adds a `pre-push` hook
(its block calls the `har-pre-push` worker, like the others; `--managed` puts it in
`.husky/pre-push`). On `git push`, for each `refs/heads/*` update, it publishes the
proofs of the pushed commits the remote does not have yet that carry a local proof,
as [`har proof publish`](#har-proof) does, before git sends the branch. It always
exits `0`: on failure it prints one warning line and the push goes on. With proofs off,
or notes kept local and nothing queued for Kerno, it does nothing and reaches no
network. `git push --no-verify` skips it. `status` shows whether it is installed.

## `har proof`

```bash
har proof show [rev] [--repo .] [--json]
har proof verify [rev|A..B] [--min-level L0|L1|L2|L3] [--allowed-signers <file>] [--accept-carried] [--covers <policy>[:<stage>]] [--wait <duration>] [--remote <name>] [--store all|notes|kerno] [--repo .] [--json]
har proof carry <original> [rebased] --base <rev> [--old-base <rev>] [--repo .] [--json]
har proof publish [rev...] [--remote <name>] [--timeout <seconds>] [--repo .] [--json]
har proof sync [remote] [--no-push] [--repo .] [--json]
har proof disable [--repo .]
```

`show` and `verify` are read-only wrappers around the `git-factory` executable (`HAR_FACTORY_PROOF_BIN`,
else the copy HAR installs in `~/.har/factory-proof`, else `PATH`) for [Factory Commits](https://github.com/os-factory/factory-commits)
proofs. `--json` passes `git factory`'s JSON through. Otherwise HAR prints the
level and problems for each commit, and for one commit the proofs in its note: the
verify's (`har-verify-full`) and each line's (`line <line>/<station>`), with verdict and run id. `--min-level` defaults to L1, for a range
too. Exit codes come from `git factory`: `0` ok,
`1` verification failed (a commit below `--min-level`, or problems), `2` usage or environment error (including a missing
`git-factory`). See [Record Factory Commits proofs](/docs/guides/factory-commits/).

`--covers <policy>[:<stage>]` (one commit) also asks whether the commit's own proof
can stand in for CI's tests: it holds when `git factory verify` passed and the commit's
note has a `factory-run` attestation for the commit's exact tree, with verdict `pass`,
that policy id and, when given, that stage `passed` (for example
`--covers har-verify-full:unit-tests`). A carried proof, or one copied from an earlier
head by a rebase (another tree), never covers. When it does not cover, `verify` exits `1`.
`--json` then prints `git factory`'s JSON with `covers` (`true`/`false`) and `coverage`
(`policy`, `stage`, `commit`, `tree`, the matching `attestation`, and a one-line
`reason`) added. A range is a usage error (exit `2`).

`--wait <duration>` (`60s`, `2m`, `500ms`; a bare number is seconds; at most `10m`)
handles a proof published a few seconds after CI started. When the proof is not there yet
(or does not cover, with `--covers`), `verify` fetches the remote's factory notes and
merges them into `refs/notes/factory` the way `har proof sync --no-push` does (never a
push, never an overwrite of local notes), checks again, and repeats every 3 seconds until
the proof qualifies or the time runs out. It needs `git-factory` 0.4.0 or newer and a
named remote: `--remote`, default the current branch's upstream remote, else `origin`.
It prints what it waited for and how it ended, and `--json` adds `wait`: `for`,
`timeoutMs`, `elapsedMs`, `fetches`, `outcome` (`present`: there before any fetch,
`arrived`, `timed-out`, or `stopped`: no remote to ask, or `verify` could not run) and the
last answer of each `sources` entry. Once the time runs out, the exit code is what it
would be without `--wait`.

`--store` names where `verify` reads proofs: `notes`, `kerno` or `all` (the default).
With `all`, the local notes come first. When they do not prove the commit and the
repository is connected to Kerno with a scope above `off`, or `HAR_PORTAL_TOKEN` is set
(CI: a portal API key; `HAR_PORTAL_URL` for a Kerno other than the hosted one), HAR asks
that Kerno (only the portal the repository goes to, when it goes to one) for the proofs it holds for that commit and its tree: once, or on every round with
`--wait`. Only the commit and tree ids are sent. Kerno gives envelopes, not a verdict:
the same `git factory verify` checks each one, on a throwaway copy of the notes, so
nothing is written to `refs/notes/factory`. `coverage.attestation.source` says `notes` or
`kerno`, and `--json` adds `kerno` (`status`, `detail`, `proofs`, and the ones `refused`,
with their problem code) when it was asked. Kerno down, or a rejected key, is one warning
and the answer is the notes'. A range reads the notes only.

`--accept-carried` also accepts proofs carried across a rebase: level L1, printed as
`(carried from <commit>)`. `carry` carries the passing proof of `<original>` onto its
patch-identical rebase (default `HEAD`) and writes it to the local note. `--base` is
the branch the rebased commit is based on. `--old-base` is the one the original was
based on (default: `--base`). `carry` exits `2` when it refuses. Both need
`git-factory` 0.3.0 or newer. See
[Rebases and stacked pull requests](/docs/guides/factory-commits/#rebases-and-stacked-pull-requests).

`sync` runs `git factory sync` with the `git-factory` HAR manages (installing it
first if needed), so factory-proof need not be on `PATH`: it fetches the remote's
factory notes (default `origin`) into `refs/notes/remotes/<remote>/factory`, merges
them into `refs/notes/factory` and pushes without force. `--no-push` stops after the
merge; `--json` passes `git factory sync --json` through. Its exit code is
`git factory`'s. It needs proofs enabled: with `HAR_FACTORY_PROOF` unset or `off` it
says so, installs and runs nothing, and exits `1`; it exits `2` when no usable
`git-factory` 0.4.0 or newer is available. If you installed factory-proof yourself,
`git factory sync` does the same. See
[Push and fetch notes](/docs/guides/factory-commits/#push-and-fetch-notes).

`publish` publishes the proofs of the given commits (default `HEAD`) now, what the
`pre-push` hook does on `git push`: their notes with `HAR_FACTORY_PROOF_PUSH=on` (the
fetch, merge and push of `sync`, to `--remote`, default the current branch's push
remote, else `origin`), and their proofs still queued for Kerno when the repository
is connected, under the usual connection and scope rules. Notes already on the remote
and proofs already sent are not sent again. A commit without a local proof is skipped.
It stops after `--timeout` seconds (default `8`, or `HAR_PROOF_PUBLISH_TIMEOUT`), never
installs `git-factory`, and exits `0` when everything that applies went out (or proofs
are off), `1` otherwise, one warning line per problem. `--json` prints the result:
`status` (`disabled`, `nothing`, `published`, `failed`), `commits`, `notes`, `kerno`,
`warnings`.

`disable` sets `HAR_FACTORY_PROOF=off` in the main checkout's `.har/harness.env`
(commit it) and removes the notes fetch refspec, `notes.rewriteRef`, the trailer
`commit-msg` hook and the `pre-push` hook HAR added, printing each. Existing notes are kept. See
[Turn proofs off](/docs/guides/factory-commits/#turn-proofs-off).

## `har kerno`

```bash
har kerno connect [--portal <url>] [--api-url <url>] [--org <org id>] [--api-key <key> [--allow-unchecked-key]] [--repo <path|url>]... [--scope off|usage|outline|full] [--content none|redacted|masked|raw] [--no-backfill] [--yes] [--json]
har kerno repos [list] [--org <org>] [--json]
har kerno repos add [<path|url>...] [--org <org>] [--scope off|usage|outline|full] [--content none|redacted|masked|raw] [--no-backfill] [--yes] [--json]
har kerno repos move [<path|url>...] --org <org> [--scope off|usage|outline|full] [--content none|redacted|masked|raw] [--no-backfill] [--json]
har kerno repos remove [<path|url>...] [--org <org>] [--json]
har kerno status [--json]               # alias: har kerno list
har kerno disconnect [--org <org> | --all] [--json]
```

HAR HQ is now Kerno. The 2.x names keep working through 2.x and are removed in 3.0;
each prints a deprecation warning on stderr (stdout and `--json` are unchanged):

| 2.x name | Use |
|---|---|
| `har hq …` | `har kerno …` (same subcommands and flags) |
| `har onboard --hq-trajectory` | `--kerno-trajectory` |
| `har telemetry destination add --preset hq` | `--preset kerno` |
| `HAR_HQ_INGEST_URL` | `HAR_KERNO_INGEST_URL` (also a `har env doctor` hint while only the old one is set) |
| MCP `har_hq_status` | `har_kerno_status` (the old name still answers, unlisted and without a warning) |

Kerno receives only the repositories you choose, each at its scope:

| Scope | Kerno receives |
|-------|-----------------|
| `off` | nothing |
| `usage` | records, proofs (verification verdicts), and the agent's spans and metrics (tokens, cost); no stage logs or artifacts |
| `outline` | `usage` plus evidence (stage logs and artifacts) and the event records (every step and its timing), no agent text |
| `full` | `outline` plus the text, per `--content`: `none` (default), `redacted`, `masked`, `raw` |

### Where a portal's API is

`connect` works with a portal at any URL. Before logging in, it asks the portal where
its API is, without sending a credential:

```text
GET https://portal.example.com/.well-known/har.json

{ "version": 1, "apiBaseUrl": "https://api.example.com" }
```

The address is saved on the login, so each login keeps its own: uploads go to
`<apiBaseUrl>/api/har/ingest`, and the key check and the org name use it too. It must
be `https` (`http` only on localhost) without credentials, else `connect` stops. A
portal that serves no such document (an error, no answer within 3 seconds, a redirect
to another address, something that is not this JSON) does not stop the login. HAR then
uses the API it knows for Kerno's own portals, else the address an earlier login to
that portal saved, else `<portal>/ingest`, with a warning that this is a guess.
Running `connect` again, or picking an org already logged in, asks the portal again
and says when the address uploads go to changes, also when that address was set by hand
with `har telemetry destination add --base-url`. `status` shows each login's API.

`--api-url <url>` gives the API address instead, for this login only. Three variables
do something close, each in one place:

| Variable | Applies to |
|---|---|
| `HAR_PORTAL_URL` | the portal `connect` logs in to when `--portal` is absent, and the portal of `HAR_PORTAL_TOKEN` |
| `HAR_API_URL` | the API of the login `connect` is making (`--api-url` wins), and of `HAR_PORTAL_TOKEN` |
| `HAR_KERNO_INGEST_URL` | the upload address of the login `connect` is making (`--api-url` wins), and of `HAR_PORTAL_TOKEN` |

`connect` says when an address comes from a variable, and saves it on that login. None of
them changes a login already saved, so one portal's key never goes to another portal:
`repos add` and `repos move` use the login's own address, and warn when a variable that
used to change it is set. `har env doctor` warns when a login uploads to the host of
another login's portal, with the `connect` command that corrects it.

`connect` logs in with browser SSO, to the production portal unless `--portal`,
`HAR_PORTAL_URL` or the saved login names another (`--api-key` stores a key
instead). On a TTY it then asks which
repositories — this repository, the registered ones, and the ones attached in 1.x;
the current one and the 1.x ones pre-selected — and one scope for all of them, or one
per repository. With `--scope`, it chooses without asking: the `--repo` repositories
(repeatable; default the current repository). Without `--scope` on a non-TTY, or with
`--yes`, it only logs in and prints the exact `har kerno repos add` command.
`--content` applies to `--scope full` only.

`repos add` adds or changes repositories (default: the current one), `repos remove`
removes them; `add` asks the scope on a TTY and fails with the exact command
otherwise. A local path is matched by its main checkout (worktrees and harnesses in a
subdirectory included) and by its `origin`; a URL by host and path. Agent telemetry
is matched by the repository URL only, so a repository without an `origin` sends
records and verification only.

Records are queued when they are made, and only for a repository Kerno receives at
that moment. So choosing a repository (`repos add`, `connect` with a choice, or
`connect` keeping the repositories chosen before) also sends what it ran in the last
14 days from the local records: the factory runs of `har env verify` with their
proofs, commit bindings and the stage logs and artifacts still on disk, plus the
attempts, work units and agent session segments. Each goes only at the chosen scope
(no evidence at `usage`). Receivers upsert by natural key, so what Kerno already has
is a no-op when it is sent again. The command says how many verify runs and sessions it sent.
`--no-backfill` sends only what runs from now on, and the command says so. Agent
telemetry (spans, metrics) is not backfilled. When the machine is not logged in,
nothing is queued; `har kerno connect` sends it later.

After repositories are chosen, `connect`, `repos add` and `repos move` ask the portal
whether it takes uploads, send what they queued for a few seconds, and say how it went.
When uploads fail the choice is still saved and the exit code stays 0, with a warning
instead of the confirmation: `Saved, but <address> does not accept uploads (HTTP 404).
12 uploads are waiting. Check with: har env doctor`. Uploads that did not finish in time
are not a failure: the next `har` commands send them. With `--json`, `uploads` has the
`status` (`sent`, `sending` or `failing`), what was sent, what waits, and the `error`.
`status` warns about an org whose uploads fail, from what the last sends recorded;
`status --json` has `uploads` per org (`waiting`, `lastSuccessAt`, `lastErrorAt`,
`lastError`).

A browser login's key lasts 7 days and comes with a refresh token. When the key has
expired, or Kerno refuses it, HAR renews it with the refresh token before sending
(and points agent telemetry at the new key), so uploads keep going without a new
login. Each login is renewed on its own portal's API, whatever `HAR_API_URL` says, and a
portal that refuses or does not answer holds up no other. Every `har` command renews an
expired login that receives repositories, also with nothing to upload. When Kerno refuses the renewal too (the login was revoked, or its refresh
token expired), what is queued waits, and `status` and `repos add` say so: since
when nothing was sent, how many uploads wait, and the command that logs in again to
that portal. `status --json` has it per org as `uploadsRefused`. A login with
`--api-key` has no refresh token: a refused key is reported the same way.

Kerno identifies a repository by its remote, and so does the choice: **every
checkout of a remote on the machine is sent, at one scope**. `repos add` in a second
clone of a repository already chosen keeps the first clone and lists both; if it
names a different scope (or `--content`), that scope becomes the remote's, for every
checkout, and the command names the other checkouts and the scope they had. `repos
remove` in any checkout removes the remote, so every checkout of it stops sending,
and the command names them. `status` lists each remote once, with its checkouts: the
ones added and the registered harnesses with the same `origin`. A checkout without an
`origin` is its own entry, matched by path.

### Several orgs

The CLI can be logged in to **several Kerno orgs at once**, for example a personal
org for test repositories and your company's org for work. Run `har kerno connect`
once per org (`--org <org id>` preselects it on the login page). Logging in to
another org adds it. After a browser login the CLI asks the portal for the org's
name, so it shows "Antoine org", not its slug. On a terminal, when orgs of that portal are already logged
in, `connect` first asks which org to use: one of them (no browser; the list
shows each org's name and the alias `--org` takes, the account and when its key expires, and an expired
one must log in again), or a browser login to another org or again to renew one. `--org`,
`--api-key`, `--yes` and `--json` skip that question. In the repository list,
a repository another org receives is shown but cannot be chosen; when every
repository found goes to another org, `connect` says so and prints the
`har kerno repos move` command instead of the list. It never replaces the orgs already logged in or forgets their
repositories.

**Each repository goes to one org.** Each org has its own `hq` destination
(`har telemetry destination list` shows them), bound to that org and sent with that
org's key. `repos add` refuses a repository another org receives and prints the
command that moves it. `repos move <repo> --org <org>` moves a repository at the
scope it had (or `--scope`): it leaves the old org, and what was queued for it there
is deleted, not sent. `repos remove` removes a repository from whichever org
receives it.

**Which portal.** Without `--portal`, `connect` uses `HAR_PORTAL_URL`, then the portal
of the last login used, then `https://portal.kerno.io`. When the machine knows several
portals (its logins, and the logged-out orgs whose repositories are kept) and neither
`--portal` nor `HAR_PORTAL_URL` is set, it asks which one on a terminal. With `--yes`,
`--json` or no terminal it keeps that order, and says which portal it took and why.
Messages about one org give the command that opens its portal
(`har kerno connect --portal <url> --org <org id>`).

`--org` takes an org's alias (shown by `status`), name, slug or id. It is compared, in
this order, with the full key (`<portal>#<org id>`), the org id, the alias, then the
slug and name, and the first of these that matches decides. So an alias always names
its own login, also when another portal has an org with that name. `<org>@<portal host>`
(`--org acme@portal-b.example.com`) names the org on one portal. When several logins
still match, the error lists the `--org` value of each. When only one org
is logged in, commands use it and `--org` is not needed. When several are logged in,
`repos add`, `repos move` and `disconnect` need `--org` and say so (`disconnect --all`
logs out of every org). `connect` and onboarding choose for the org just logged in.

**Known limitation: an agent session belongs to one org.** An agent session is sent
to the org of the repository it started in. If the same session then works in a
repository of another org, its prompts, replies and commands about that repository
go to the first org, and HAR does not warn about it. The exception is file reads and
edits in the other repository, and work in its HAR slots: those go to that
repository's own org once HAR has been used there (`har env init`, `launch` or
`verify`). To keep the orgs apart, start a separate agent session in the other
repository.

`status` shows every org: its login (org + portal host, never tokens), its
repositories, and the orgs logged out whose choice is kept. It also shows the local
level, which caps every destination. `disconnect --org <org>` logs out of that org,
deletes what was queued for it and keeps its choice for the next login. Agent
telemetry stops going to it at once (the hook's config and key file are rewritten).
The other orgs keep sending.

Logins are stored in `~/.har/kerno-orgs.json` (mode 0600). The first 2.21 command
moves the single login of earlier versions there and leaves `~/.har/portal-targets.json`
with no login. An older `har` still installed on the machine (another Node version,
or a running MCP server) then sees no login and sends nothing to Kerno: it can never
send a repository to the wrong org. Its Kerno destination, bound to no org, stays
with that login: it is bound to it when a second org logs in. The first 2.0 command on a machine logged in by
1.x logs it out once (see [Upgrading to 2.0](/docs/guides/upgrading-to-2-0/)).
Credentials stay in `~/.har/` and are never committed into `.har/`. The MCP server
has a read-only `har_kerno_status`; logging in and choosing are human-only.

There are two ways to log in:

- **Browser login** (the default) is for a person at their own machine. The
  portal's Authorize page names the machine asking: the first label of its host
  name (`runner-12.build.corp.example` sends `runner-12`), or `HAR_MACHINE_NAME`
  (empty sends none); login prints the name it sends. Cancel there ends the login
  with "Authorization cancelled in the browser"; either way the browser lands on
  the portal's done page.
- **A portal API key** is for CI, a server, or any machine without a browser.
  Create the key on the portal's API key page; the key decides the org.
  `har kerno connect --api-key <key>` checks the key with the portal, prints the
  org it writes to, and saves nothing when the key is rejected or could not be
  checked (the portal does not say where its API is, cannot be reached, or has no
  key check). `--allow-unchecked-key` saves a key that could not be checked; a
  rejected one is never saved. `connect` then warns instead of confirming the login,
  `--json` says `"verified": false`, and `status` shows it. The login has a
  provisional org id, `key:<hash>`, until the next `connect` or `status` can check
  the key. Then it gets its real org, or joins the login already made to that org, and
  keeps its repositories and what is queued for it. The key is the `hq` destination's
  credential; it is never refreshed, so when it is revoked or expires, create a
  new one.

Either way, logging in sends nothing by itself: Kerno still receives only the
repositories you choose (`--repo` / `--scope` / `--content`, or
`har kerno repos add`). In CI, `HAR_PORTAL_URL` and `HAR_PORTAL_TOKEN` (the key)
replace a stored login, and the repository still has to be in the `hq`
destination's list. The key belongs to one portal: `HAR_PORTAL_URL`, else the hosted
one. It is used only for destinations on that portal. Another portal's destination
keeps its saved login, or, without one, sends nothing and a warning says to set
`HAR_PORTAL_URL`. What is already queued for a saved login stays queued while the key
replaces it, and is sent by the next run without `HAR_PORTAL_TOKEN`. `status` names the
portal the key applies to.

`har control login` remains a deprecated alias for `har kerno connect`.

## `har control`

Mission Control is [removed in HAR 3.0](/docs/guides/mission-control/#removal-in-har-30).
It keeps working in every 2.x release, and `har control up` prints a notice.

```bash
har control up [--build] [-d|--detach|--no-detach]
har control down
har control register [--repo .] [--api-url <url>] [--dry-run] [--force] [--portal|--no-portal]
har control unregister [--repo .] [--api-url <url>] [--yes] [--delete-worktrees] [--dry-run] [--json]
har control reset [--yes] [--no-scrub-local] [--keep-registry] [--api-url <url>] [--dry-run] [--json]
har control sync [--select] [--api-url <url>] [--dry-run] [--json]
har control check-usage [--repo <path|id>] [--api-url <url>] [--json] [--limit 20]
har control watch [--repo .] [--interval 10] [--api-url <url>]
har control login [--portal <url>] [--api-key <key>] [--repo .]
har control trajectory [on|off]
```

`login` is a deprecated alias for `har kerno connect`. Prefer `har kerno connect`.
`sync --select` interactively chooses repositories, saved in
`~/.har/sync-selection.json`; once saved, automatic syncs also touch only those
repositories. `register` and opting into Mission Control during `har onboard`
add the repository to a saved selection. A repository left out is named once
(`har control register` or `har control sync --select`), and only while Mission
Control is running.
`sync` registers each repository with local Mission Control and sends its live slot
view, Mission Control's two local endpoints outside the ingest contract; it no longer
sends anything to Kerno. `--cloud` (the 1.x upload to `HAR_CLOUD_API_URL`) was
removed in 2.0: passing it fails and points at `har kerno connect` /
`har telemetry destination add`. Runs, work units,
factory runs, commit bindings, usage and the trajectory reach every receiver,
Mission Control included, as ingest v2 records and otel-hook OTLP. The CLI sends records and telemetry to Kerno
directly for the repositories chosen for it (`har kerno repos add`).
Before syncing, `sync` moves a default `har-control` container that runs an
older released image up to this CLI's image. It never downgrades: a container
on a newer release is left running, with a hint to upgrade the CLI. With
`HAR_CONTROL_DISABLED=true`, `sync` (and the background sync a slot change
starts) leaves the container alone and sends nothing.
`trajectory` only points to `har kerno repos` in 2.0.
`check-usage` is read-only: Mission Control checks the usage invariants over
everything it holds (I1 a request is stored in one repository,
I2 a legacy session total is stored once, I3 a session's rows hold exactly its
requests, I4 a slot is not the main checkout, I5 Cursor cache reads are counted
once), listing each violation with its keys, tokens and cost. It exits 1 on a
violation.
`register --no-portal` keeps the repo local-only: nothing of it is sent to Kerno
even when Kerno is a destination; `--portal` lifts that.

`trajectory` records whether the connected Kerno org should receive the full
trajectory (agent prompts, tool arguments and tool results). The setting belongs
to the connected org and is stored with it in `~/.har/portal-targets.json`;
switching org starts with it off. `HAR_PORTAL_TRAJECTORY=on|off` overrides it.

`unregister` removes the repository from Mission Control and `~/.har/repos.json`.
Interactively it lists session worktrees and asks whether to delete them; pass
`--delete-worktrees` (with `--yes` in non-TTY) to remove worktrees via harness
teardown. Re-add later with `har control register`.

`reset` clears **all** Mission Control data (every repository and cascaded
rows), clears the unregister blocklist, scrubs local
`.har/{runs,validations,state,slots}` under registered repos (default), and
clears `~/.har/repos.json` so the next register starts clean. Use
`--no-scrub-local` / `--keep-registry` to keep those. The same action is
available in the dashboard under **Settings → Danger zone**.

## `har telemetry`

```bash
har telemetry status [--json]
har telemetry enable [--level full|outline|usage] [--agents claude,codex,cursor]   (old name: on)
har telemetry disable [--uninstall|--no-uninstall]     (old name: off)
har telemetry uninstall
har telemetry flush [--json]
har telemetry install-hooks
har telemetry write-env --agent-id <n> [--repo .] [--env-file path]
                       [--work-dir path] [--branch name] [--suffix id] [--session-key key]
har telemetry print-env --agent-id <n> [--repo .]
                       [--work-dir path] [--branch name] [--suffix id]
har telemetry destination add <name> --preset mission-control [--base-url url]
har telemetry destination add <name> --preset kerno [--base-url url]
                       [--records] [--proofs] [--evidence] [--signals traces,logs,metrics]
har telemetry destination add <name> --preset git-notes
har telemetry destination add <name> --preset langfuse [--host url] [--public-key pk] [--secret-key sk]
har telemetry destination add <name> --preset otlp --endpoint url [--header Name=value]…
                       [--signals traces,metrics,logs] [--protocol http/protobuf|http/json]
       (every preset:) [--include-local-paths] [--include-account-identity]
                       [--no-include-session-id] [--disabled] [--overwrite]
har telemetry destination list [--json]
har telemetry destination remove <name>
har telemetry destination test <name> [--json]
har telemetry destination flush [--json]
```

Controls how much agent activity (Cursor / Claude / Codex) is recorded, and where it goes.
One **level** is stored; each includes the ones below it:

| Level | Records |
|-------|---------|
| `full` | Everything in `outline`, plus prompts, agent replies and tool inputs/outputs |
| `outline` (default) | `usage`, plus the trajectory: one row per prompt, generation, tool call and subagent with timing — no text |
| `usage` | Tokens per turn and per subagent from the agent hook (otel-hook spans and token metrics, no event records, no text), priced by the receiver |
| `off` | Nothing |

**Consent.** HAR registers its hooks in the global settings of Claude Code
(`~/.claude/settings.json`), Codex (`~/.codex/hooks.json`) and Cursor (`~/.cursor/hooks.json`)
only with consent recorded on this machine (`agentHooks` in `~/.har/telemetry.json`). Until
then `har env launch` writes none of those files and prints one line saying how to enable
telemetry. A machine where an earlier HAR already installed its hooks is recorded as granted
(origin `grandfathered`) and keeps working. Hooks go only into the settings of agents
installed on this machine (their `~/.claude`, `~/.codex` or `~/.cursor` exists); HAR never
creates those directories. Each time HAR changes one of those files it prints
what changed, diff-style, and before its first change it keeps a copy of the file under
`~/.har/agent-settings/backups/`.

`enable` records consent, stores the level (replacing the previous one outright), ensures
Mission Control is running, registers the hooks and rewrites the hook config; start a new
agent session to pick it up. Without `--level` it keeps the level in effect on this
machine: the one chosen earlier; else `full` on a machine whose hooks an earlier HAR
installed (consent `grandfathered`), so it records no less than before; else `outline`,
the same default as `har onboard`. It does not hook an
agent left out when you set up your agents (`skipAgents`, kept across `disable`); it says
which, with the command that hooks it. `--agents codex` adds agents: the ones it names
are hooked and their exclusion is cleared, every other agent keeps its state, and an
unknown name is refused. `disable` records the refusal, sets the level to `off` and stops
export; on a terminal it asks whether to remove the hooks too (`--uninstall` does it without
asking, `--no-uninstall` keeps them). `uninstall` does what `disable` does and removes every
hook entry HAR added, and only those: a file whose only change since HAR's first edit was
HAR's gets its original bytes back, a file HAR created is deleted, and any other file keeps
everything else in its own formatting. It reports each file, and lists the Claude Code
`env` keys HAR 1.x wrote (Claude Code native metrics to Mission Control) that HAR 2.0 removed:
those are not put back, since restoring them would keep sending telemetry after an uninstall. `--prompts`
/ `--no-prompts` remain as spellings of `full` / `outline`. `status` prints the level, the
hook consent, every agent settings file HAR has touched (with its backup), the otel-hook
version, the agent route (`Agent traces: → mission-control, langfuse`, then one line per destination
with its endpoints), where verification traces go, each destination's OTLP health
(queued batches, recent drops, last failure), and one line per destination for records,
proofs and evidence (queue depth, last success, last error). It warns when
`~/.har/otel-hooks/otel_config.json` records something else (for example a preference
edited by hand). `--json` keeps `otelEndpoint` and adds `agentTraces.destinations`,
`agentTraces.targets`, `verificationTraces`, `destinationHealth`, `ingestQueues` and
`agentHooks` (consent, otel-hook version, files).
Header values are never printed. Override with `HAR_TELEMETRY=<level>` or `HAR_TELEMETRY=0|1`.

### Destinations: one list for everything HAR sends

`har telemetry destination` keeps **one destination list** in
`~/.har/destinations/destinations.json` (mode `0600`; override the directory with
`HAR_DESTINATIONS_DIR`). Each entry says what it accepts: OTLP signals (traces, logs,
metrics) and, for ingest v2 receivers, records, proofs and evidence.

| Preset | OTLP signals | Records, proofs, evidence |
|--------|--------------|---------------------------|
| `mission-control` | traces, logs, metrics (Mission Control books Claude Code usage from Claude Code's own telemetry and drops its otel-hook metrics) | yes, at `HAR_CONTROL_API_URL` + `/api` |
| `hq` | traces, logs, metrics | yes, at its ingest base URL |
| `git-notes` | — | proofs only, as factory notes on each commit (opt-in) |
| `otlp` | any (default traces, metrics) | no |
| `langfuse` | traces | no |

Mission Control is in the list by default while it is enabled; `remove mission-control`
keeps its entry, disabled, so it does not come back. A 2.0 prerelease
`telemetry.json` is migrated on first read (renamed `telemetry.json.migrated`).

- `--preset kerno` (2.x: `hq`, still accepted) takes the ingest base URL from `--base-url`, the Kerno connection, or, when not
  logged in, `HAR_KERNO_INGEST_URL` (2.x: `HAR_HQ_INGEST_URL`). The ingest key is never stored in the list: it is read at send
  time from `HAR_PORTAL_TOKEN` or the connection (`har kerno connect`), sent as
  `Authorization: Bearer …`, and handed to otel-hook only as an `env:` header reference
  whose value lives in `~/.har/otel-hooks/direct.env` (mode `0600`). An `hq`
  destination is always scoped per repository (its `repositories`, edited with
  `har kerno repos`): it sends nothing until a repository is chosen, and replacing it with
  `--overwrite` keeps the choice.
- `--preset langfuse` sends traces to `<host>/api/public/otel` with
  `Authorization: Basic base64(public:secret)`. Langfuse ingests OTLP traces only.
  The keys default to `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY`, the host to
  `LANGFUSE_BASE_URL`, `LANGFUSE_HOST` or `https://cloud.langfuse.com`.
- `--preset otlp` takes a base `--endpoint` (signals go to `<endpoint>/v1/<signal>`),
  any `--header Name=value`, and `traces` and `metrics` unless `--signals` says
  otherwise. Logs are opt-in: name `logs` in `--signals` to receive them. At the
  `full` level they carry prompts, replies and tool input/output verbatim, and `add`
  prints a warning.
- `--preset git-notes` names factory notes (`refs/notes/factory`) as a proof
  destination. Notes are written only in a repository whose `harness.env` sets
  `HAR_FACTORY_PROOF=notes|notes+trailers`: the destination alone does not turn
  proofs on. Notes stay
  local unless `HAR_FACTORY_PROOF_PUSH=on`, which publishes them when a branch is
  pushed (the `pre-push` hook); `har proof sync` fetches the remote's notes, merges them with yours and
  pushes, and never deletes or rewinds `refs/notes/factory`; in a fresh clone,
  `har proof sync --no-push` brings them in before `har proof verify`. See
  [Push and fetch notes](/docs/guides/factory-commits/#push-and-fetch-notes).
- Attributes that hold absolute local paths (every `factory.local.*` key,
  `process.cwd`, `code.filepath`, …) are stripped for every destination, Mission
  Control included: work identity is stamped from the session context, not from
  paths. `--include-local-paths` keeps them for a destination; agent telemetry keeps
  `factory.local.*` only when every destination opts in (one hook process has one
  Resource).
- Account identity attributes (`user.email`, `user.account_uuid`, `user.account_id`,
  `user.id`, `organization.id`, `enduser.id`, …) are stripped from what the CLI sends;
  HAR turns no agent's native telemetry on, so agent telemetry (otel-hook) carries
  none. `--include-account-identity` keeps them for that destination.
- `--no-include-session-id` leaves `session.id` off metric points, for backends where
  one series per session is too many. otel-hook has one setting for every destination,
  so one destination turning it off turns it off for all.

`list` shows each entry with what it accepts and its queue. `test` checks a receiver's
`GET v2/capabilities` and sends one small OTLP/JSON record to its OTLP side.
Guides: [Langfuse](/docs/guides/langfuse/), [any OTLP backend](/docs/guides/otlp-backends/).

**Agent telemetry.** HAR writes otel-hook's config (`~/.har/otel-hooks/otel_config.json`)
from the list: one `exporter.destinations[]` entry per destination with its signals,
`providers.claudeCode.readTranscriptUsage: true` (hooks carry no token counts),
and `sessionContext.dir` set to `~/.har/sessions` (or `HAR_SESSIONS_DIR`). Work identity
(`factory.work_unit.id`, `factory.attempt.id`, `factory.slot.id`) is stamped by otel-hook
from the session context only, never from the agent's environment: telemetry outside
any segment (before launch, after complete) carries none. HAR installs otel-hook
0.12.0; `HAR_OTEL_HOOKS_PACKAGE` names another package spec (a version, a local `.tgz`
or a directory) to test an unreleased build.

**Records, proofs and evidence.** The CLI sends them directly to every ingest v2
receiver in the list (ADR 0005, ingest contract v2):
after `launch` (work unit, attempt, session segments), on `teardown` / `complete`
(closed segments, the attempt's end), on `verify` (factory run, stage results, then the
proof's DSSE envelope, then — after a full verify, passing or failing — the stage logs and
artifacts the receiver lacks, via `v2/evidence/missing`), on each team pipeline's `har pipeline gate`
run that ran stages (its own factory run, with its line, station and `line:<line>/<station>`
policy, its stage results and its proof; no stage logs), and from the post-commit hook (the
commit binding). Choosing a repository for Kerno also queues its last 14 days of these
records (see [`har kerno`](#har-kerno); `--no-backfill` skips it). Verification pipelines go on `har pipeline create|add|promote` and when a repository is
chosen for Kerno, and each team pipeline's `har pipeline gate` run after it finishes — only to
Kerno once it lists them in `capabilities.extensionRecordTypes`; until then they wait in its
queue, up to 14 days. Each destination has its own retry queue in `~/.har/queue/<destination>/`
(override `HAR_INGEST_QUEUE_DIR`): evidence bytes are copied into it at verify time, so
deleting a slot's work dir loses nothing. Receivers upsert by natural key, so a resend
is a no-op. Sending never blocks verify, commit or teardown; every `har` command drains
what is due within about 1.5 s, and `har telemetry flush` sends everything now (exit 1
while something is still queued, pipeline records waiting for Kerno aside). An entry
counts as sent only when the receiver answers with an ingest v2 reply (or an empty 2xx):
a web page answered with HTTP 200, or a redirect to another host, keeps it queued. A
receiver that never took anything is first asked for `GET v2/capabilities`, and gets
nothing until it answers that. Entries a receiver rejects (HTTP 400/413/422) move to
`dead/`; entries older than 14 days expire. `har env doctor` adds one line per receiver
with its queue and whether it answers `GET v2/capabilities`, and names a receiver that
does not support ingest v2 yet.

**Verification spans.** Each `har env verify` (and MCP `har_run_verification`) builds
one OTel CI/CD trace: a run span (`cicd.pipeline.*`, `factory.run.id`, `factory.git.tree`,
`factory.verdict` on `--full`) with one child span per stage, plus the work unit,
attempt, repository and branch on the resource. The trace id is
`sha256("factory-run:" + validation id)`, first 32 hex characters, so the proof and the
`Factory-Run` trailer (`; trace=<trace-id>`) can name it before it is exported, and it
sits next to the agent's session traces in the same backend.
Spans carry ids, results, timings and the verify policy (`factory.policy.id`,
`factory.policy.digest` on `--full`): no commands or logs. The CLI sends one copy to
Mission Control (when its entry takes traces), and one to every other destination
subscribed to `traces` (about 3 s each, in parallel), and queues each copy that was not
taken, for that receiver alone, in `~/.har/spool/traces` (64 MB, 24 h), so every
receiver gets each trace exactly once. Local paths are never sent to a destination or
the spool. Delivery never changes verify's result; a failed delivery prints one dim
pipeline, and a queued one another. `har telemetry off` sends none.

`flush` (`har telemetry flush`, or `destination flush`) sends both queues now and prints
how many were sent, retried, rejected (or withdrawn, or expired) and left, and apart from
those the pipeline records held for Kerno until it takes them.

## `har worktree`

```bash
har worktree status [--json] [--repo .]
har worktree off [--global] [--repo .]
har worktree on [--global] [--repo .]
har worktree reset [--global] [--repo .]
```

Your personal choice between launching slots in an isolated session worktree
(default) or in the checkout itself. `off` / `on` apply to the current
repository (keyed by its main checkout path), or to all repositories with
`--global`; `reset` clears that setting. Stored in `~/.har/preferences.json`.

A launch resolves the mode once, highest first:

1. `--worktree` / `--no-worktree`, or the MCP `worktree` parameter
2. `HAR_WORKTREE=on|off`
3. your setting for this repository
4. your setting for all repositories
5. `HARNESS_USE_WORKTREE` in `.har/harness.env` (the team default)
6. on

`har env launch`, `har env status`, `har env doctor` and `har worktree status`
print the effective mode and which of these decided it; `status --json` and the
MCP launch result carry it as `worktreeMode`. `har env recover` keeps the mode
the slot was launched with. There is no MCP tool for this setting.

## `har error-reporting`

```bash
har error-reporting status [--json]
har error-reporting on
har error-reporting off
```

Anonymous crash reports from the CLI and MCP server to the HAR maintainers' Sentry project.
This is a different thing from `har telemetry`, which exports agent telemetry only to the
destinations you configure (Mission Control, Kerno, your own OTLP endpoints).

- **Sent:** the error message and stack trace, the HAR command (at most two words, such as
  `env verify`; never its arguments), the HAR, Node.js and OS versions, and a random install id
  for counting affected installs. Your home directory is replaced with `~`, and the host name is
  dropped.
- **Not sent:** command arguments, file contents, prompts, environment variables.
- **Default:** on in the published npm package. The first run says so once on stderr. Opt out
  with `har error-reporting off`, `HAR_ERROR_REPORTING=0` or `DO_NOT_TRACK=1`. The choice is
  stored in `~/.har/error-reporting.json`.
- **Source builds:** the Sentry DSN is set at build time. `npm run build` without
  `HAR_SENTRY_DSN` reports nothing, and `HAR_SENTRY_DSN=<your DSN> npm run build` reports to your
  own Sentry project.

## `har tui`

```bash
har tui [path]
```

A terminal UI over every HAR project on this computer, in the style of k9s,
until `q`. The [Terminal UI guide](/docs/guides/terminal-ui/) walks through it
with screenshots and a demo. Without a path it shows all projects (`~/.har/repos.json`, the project
the shell is in listed first). With a path it opens on that project, or on every
project found under that folder (four folders deep), and that is the starting scope:
`har tui .`, `har tui ~/code`.

| Tab | Shows |
|-----|-------|
| `1` Now | Slots in use, running stages first, with cost |
| `2` Projects | Each project: slots running, in use and free, cost, last run |
| `3` Slots | Every slot of one project: state, stage progress, branch, git, work unit, cost, preview |
| `4` Work | Work units: slot, state, attempts, cost |
| `5` Runs | Run history; Enter shows each stage of a verify |
| `6` Health | Per stage: the last 16 runs, pass rate, median duration, flaky stages |
| `7` Cost | Agent cost and tokens per project, or per slot within one project |

```text
HAR 2.9.0  ctx: os-factory/har  ·  12 projects · 1 running · 4 in use  ·  $726 total   <p> pick  <?> help  <q> quit
 1 Now  2 Projects  3 Slots  4 Work  5 Runs  6 Health  7 Cost
╭──────────────────────────────────────────────────────────────────────────────────────────────╮
│ Slots(os-factory/har)[3]                                                                     │
│ ID  STATE     DETAIL                        WHERE          BRANCH                  COST      │
│  1  ⠹ verify  <=====-------> 4/9 unit-tests worktree       main-1a2b-har-agent-1…  $3.25     │
│  2  ✓ active  verify pass                   main checkout  fix/bar                 $1.10     │
│  3  · free                                                                                   │
╰──────────────────────────────────────────────────────────────────────────────────────────────╯
<all projects> <os-factory/har> <Slots>
```

`p` picks what the tabs show: all projects, one project, or a folder that holds
several. Type a path (`~/code`, `/srv/repos`) to open any folder, registered or
not. Enter on a project scopes the tabs to it, and on a slot, run or work unit
shows its details. `Esc` goes back (details, filter, then the previous scope), `/`
filters, `:` takes a command (`:cost`, `:all`, `:open <path>`, a project name),
`0` shows all projects, and `?` lists the keys.

Keys on the selected slot (in Slots, Now or a slot's details) run the same
`har env` command you would type, from the project's harness root, after a
confirmation that shows the command:

| Key | Runs |
|-----|------|
| `n` | `launch <id>`: the selected free slot, else the project's lowest free one (also on a project row). Asks for an optional work id and title |
| `v` / `V` | `verify <id>` / `verify <id> --full` |
| `c` / `C` | `complete <id>` / `complete <id> --verify` |
| `x` | `teardown <id>` (the branch is kept). When the worktree has uncommitted changes, you type `teardown` to confirm |
| `R` | `recover <id>`, for a failed or partial launch |
| `L` | Jobs: the commands started here, with the tail of each log (`.har/logs/tui-<action>-agent-<id>.log`) |

The CLI's own guards still apply: `complete` refuses without a passing full
verify of the current tree, `launch` refuses an occupied slot. Jobs keep running
when you quit.

Cost comes from Mission Control (`har control up`); without it the other tabs
still work. It needs an interactive terminal; scripts use `har env status --json`.
`har env status --watch` stays the one-repo view that redraws in place. There is
no MCP tool: agents read the same data with `har_get_status` and `har_list_runs`.

## `har upgrade`

```bash
har upgrade [target] [--dry-run] [--repo .]
```

Upgrades the globally installed HAR with `npm install -g @osfactory/har@<target>`
(a version or dist-tag, default `latest`). Before installing it warns — it never
refuses — about slots still running in this repository or one in
`~/.har/repos.json`. They keep the files the old version generated at launch:
`har env teardown <id>` + `har env launch <id>` picks up template changes, and
`har env verify <id> --full` re-records validations. Restart `har mcp` and
Mission Control (`har control up`).

`--dry-run` prints the warning only. After the install, run `har env maintain`
in each repository; the command lists the ones it knows (this one and
`~/.har/repos.json`). There is no MCP tool: upgrading replaces the running server.

`har upgrade` always installs with `npm install -g`. If HAR is a project
devDependency or was installed with another package manager, upgrade it there
instead; the preflight is still available as `har upgrade --dry-run`.

## `har mcp`

```bash
har mcp [--repo /default/repository]
```

Starts a stdio MCP server. Logs go to stderr so stdout remains valid protocol traffic.
