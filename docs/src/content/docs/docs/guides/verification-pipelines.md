---
title: Verification pipelines
description: Declare a repeatable multi-station program — skills, MCP, and cumulative gate stages — without forking a playbook.
---

:::note[Formerly factory lines]
Verification pipelines were called **factory lines** up to HAR 2.17. Only the
names changed: an installed line keeps working as a pipeline, with nothing to
migrate. The old CLI names still work and print a notice. For how it read
before, see [Factory lines (HAR 2.17 and earlier)](/docs/guides/factory-lines/).
:::

A **verification pipeline** is a declared program: an ordered set of stations, each
runnable by one or more agents in isolated HAR slots, with a **cumulative**
gate and a handoff a human owns.

HAR already has the primitives — work units, slots, stages, plugins,
validation records, the commit gate. A pipeline is **composition plus a
manifest**, not a new runner.

### What changed

| Before | Now | Since |
| --- | --- | --- |
| `har line <subcommand>` | `har pipeline <subcommand>` (`har line` still works, with a notice) | HAR 2.18 |
| `--line <id>` | `--pipeline <id>` (`--line` still works, with a notice) | HAR 2.18 |
| MCP `har_line_create`, `har_add_line`, `har_line_promote`, `har_line_require`, `har_line_unrequire`, `har_line_list`, `har_line_describe`, `har_run_line_gate` | `har_pipeline_create`, `har_add_pipeline`, `har_pipeline_promote`, `har_pipeline_require`, `har_pipeline_unrequire`, `har_pipeline_list`, `har_pipeline_describe`, `har_run_pipeline_gate` | HAR 2.19 |
| MCP input `line` / `lines` | `pipeline` / `pipelines` (an old name returns an error that names the new one) | HAR 2.19 |

These keep the old name for now, so nothing in your repository changes:
`.har/lines/`, `line.json`, `line.manifest.json`, `"kind": "line"`,
`.har/lines.json`, the `line:<id>/<station>` proof policy, and output fields
such as `lineId` and `requiredLines`.

A pipeline ships as an **installable bundle**, the same way a verification plugin
does: `line.manifest.json` at the package root, installed from a path, git
repo, npm package, or a bundled id. The difference is the apply path.

> **Installing a pipeline never widens verify.** `har pipeline add` registers the
> pipeline's stages in `.har/stages.json` but does **not** add them to the verify
> plan: the `verificationStages` list, or the `verify` pipeline's gate in a repo
> without the list. Default `har env verify --full` takes exactly as long as it
> did before. Only the `verify` pipeline itself joins verify: it is what
> `har env verify` runs in a repo without the list (see
> [Verification](/docs/guides/verification/)). If a check should gate *every*
> verify, ship it as a [verification plugin](/docs/guides/plugins/) instead.

## Install one

```bash
har pipeline add github:os-factory/har-line   # git
har pipeline add ./my-line                    # local path
har pipeline add @acme/onboarding-line        # npm
har pipeline describe                         # what it checks, stations, gate progress
har pipeline gate S2 --pipeline my-line           # run the cumulative gate
```

`har pipeline create <id>` scaffolds a publishable bundle at `.har/lines/<id>/`
(manifest, program, an off-verify gate stage, README). Installs are recorded
in `.har/lines.json`.

[`os-factory/har-line`](https://github.com/os-factory/har-line) is the GitHub
template for authoring one — the pipeline equivalent of
[`os-factory/har-plugin`](https://github.com/os-factory/har-plugin).

Two skills in this repository already described themselves as a verification pipeline
before the name was a product:

- `v1-milestone` — one milestone of the 1.0.0 refactor
- `new-plugin` — research, template, register, validate on a real repo, PR

Those are **instances**. The orchestrator is the `factory-line` skill at
`.claude/skills/factory-line/` in this repository. Do not copy `v1-milestone`
and edit issue numbers.

## The unit of work is a station

A station is a named step with optional work-unit binding, a slot policy, and
a gate. How work is tracked (GitHub, Linear, nothing) is data on the station,
not the type of the station.

Identical isolated slots are the workstation. One slot per concurrent agent;
**occupied slots always block** — that is what makes N parallel agents safe.

## Author a pipeline

1. `har pipeline create <id>`, or "Use this template" on
   [`os-factory/har-line`](https://github.com/os-factory/har-line).
2. Fill `id`, `stations[]`, `skills[]`, `mcp[]`, `gate`, `handoff`, `traveler`
   in `line.json`. The contract is in
   `.claude/skills/factory-line/LINE.schema.md`; close instances are under
   `.claude/skills/factory-line/examples/`.
3. Keep `gate.cumulative` true and `handoff.autonomousShip` false.
4. Put instance tactics (stacked PRs, a specific fixture, tracker-only
   stations) in `prototypeNotes` — not in the orchestrator skill.
5. `har pipeline add <id>` to install it, then run the `factory-line` skill with a
   station id.

### Attach a skill

Root `skills[]` are what the pipeline expects. Station `skills[]` are extra
playbooks for that step. HAR does **not** install or copy third-party skill
packs ([skill-pack compatibility](/docs/guides/skill-pack-compatibility/)).
`install` is a hint (`repo:…`, an upstream URL). The agent or a human installs;
Phase 2 can have `doctor` check presence.

### Declare MCP

List MCP **servers** the pipeline needs (`github`, `linear`, a product MCP) and
why. Pipelines declare MCP; they do not add stack-specific tools to HAR core.
*Plugins install stages; agents only talk to the stage registry.* If a server
is `required: false`, skip tracker steps when it is missing.

### Add a testing / gate stage

`gate.stages[]` tags **existing** registered stages (`stages.json`) with
`fromStation`. From that station on, the stage stays in the gate. That is the
**ratchet**: a QA station is never removed.

`extraStages[]` is for checks the profile does not already have (a
fixture-e2e analogue, a docs-drift rule, a `doctor` question). The bundle's
`stages[]` register them at install time — registered and runnable, and still
absent from `verificationStages`. Prefer tagging a stage that already exists.

Routine verifies should stay fast. If the jig is expensive, set
`gate.optInEnv` (this repo uses `HAR_FIXTURE_E2E=1`).

### Grow the ratchet

A gate only tests the questions you thought to ask. After six green
milestones, the 1.0 pipeline still missed a shim × stale-CLI fork bomb (#291),
scripts-vs-prose drift (#297, #299), and CI testing the published pre-1.0
package (#298). When that happens:

1. Add a stage or a `doctor` check that asks the new question.
2. Tag `fromStation` on the station that made it askable.
3. Leave every earlier tag in place.

The bash `case` in `.har/stages/fixture-e2e.sh` was the **prototype** of this
pattern, not the product: later milestone arms there add questions but do not
always re-enter earlier arms. `har pipeline gate <station>` is the productized
version — it runs every stage tagged at that station or earlier, from data, so
the set can only grow.

## Instances

| Pipeline file | What it proves |
|---|---|
| `examples/v1-milestone.line.json` | The contract can express the 1.0.0 run (waves, GitHub work, opt-in real-repo gate, traveler on an epic). |
| `examples/new-plugin.line.json` | Same contract, sequential phases, optional MCP, a real-repo jig that is not car-app. |
| `examples/docs-milestone.line.json` | Empty tracker, no stacked PRs, gate is tagged existing stages only. |

If a field is required to express `docs-milestone` that only exists because of
the v1 migration, the contract is still biased — delete it.

## What a pipeline is not

| Not this | Because |
|---|---|
| A verification plugin | Plugin stages join the verify plan (`verificationStages`, or the `verify` pipeline's gate) and gate every verify. Other pipelines' stages never do. A pipeline also *references* plugins by id. |
| A fourth marketplace | Pipelines reuse the plugin install channels (path, git, npm) and the plugin resolver. |
| A second stage runner | `har pipeline gate` runs stages through the same runner and writes the same `.har/runs/` records. |
| A new MCP surface | No `har_run_playwright`. No tracker-named core tools. |
| Identical units out the door | The pipeline repeats the *process*. Every program is bespoke. |
| Rework as a defect | Iteration is the expected mode. |

Agents hand off. They do not ship. That is the andon cord.

## Poka-yoke

The two bundle kinds are deliberately not interchangeable:

- `har env add-plugin` on a pipeline bundle fails and points at `har pipeline add`.
- `har pipeline add` on a plugin manifest fails and points at `har env add-plugin`.
- A pipeline manifest that declares `verificationStages` is a schema error.
- `har pipeline add` re-reads the verify plan (the list, or the `verify` pipeline's
  gate) after applying and refuses to write if it moved.
- `har env doctor` fails when another pipeline's stage appears in the verify plan —
  so a hand edit is caught before the next launch.

## The board

Mission Control draws every installed line at `/repos/<id>/lines`: stations in
order, the cumulative gate, which workstations are in use, and the latest gate
run per stage. It reads the same ledger and program `har pipeline describe` reads, so
the two always agree.

It is a **view**. The board never runs a stage, installs a bundle, or edits a
tracker — `har pipeline gate`, `har pipeline add`, and the adaptation prompt own those,
and the handoff stays human. A repo with a harness and no pipeline gets an empty
state pointing at the CLI, not an install button.

One thing the board is careful about: pipeline gate stages are **absent from
the verify plan by design**, so it never draws them as missing verify
stages. It says so explicitly instead — and turns the leak case (a pipeline stage
that *has* reached the verify plan) into a visible error, matching
`har env doctor`.

## Next

The second real pipeline is [#316](https://github.com/os-factory/har/issues/316) —
slot occupancy identity, whose S3 station is a Docker lab that must never join
routine verification.
