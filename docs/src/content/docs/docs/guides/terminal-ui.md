---
title: Terminal UI (har tui)
description: Watch every HAR project on this computer from one terminal, and launch, verify, complete or tear down slots without leaving it.
---

`har tui` is a terminal UI over every HAR project on this computer, in the style
of k9s. It shows what each slot is doing right now, the run history, stage health
and agent cost, and it runs the slot commands for you: launch, verify, complete,
teardown and recover.

<video src="/assets/har-tui/har-tui-demo.mp4" controls muted playsinline loop width="100%" poster="/assets/har-tui/slots.png">
  <a href="/assets/har-tui/har-tui-demo.mp4">Watch the har tui demo</a>
</video>

*The demo browses three projects, runs a full verify, launches a slot for a new
work item, is stopped from tearing down a slot with uncommitted changes, and
completes a slot.*

## Open it

```bash
har tui              # every project on this computer
har tui .            # the project the shell is in
har tui ~/code       # every HAR project under a folder (four folders deep)
```

Without a path it lists the projects HAR knows (`~/.har/repos.json`), the one the
shell is in first. A folder path also finds projects HAR has not registered yet.
`q` quits; anything the TUI started keeps running.

It needs an interactive terminal. Scripts use `har env status --json`, and
`har env status --watch` stays the one-repo view that redraws in place.

![har tui Now tab: the slots in use across three projects, with verify state, git state, work unit and cost](/assets/har-tui/now.png)

## Tabs

| Key | Tab | Shows |
|-----|-----|-------|
| `1` | Now | Slots in use, running stages first, with cost |
| `2` | Projects | Each project: slots running, in use and free, cost, last run |
| `3` | Slots | Every slot of one project: state, stage progress, branch, git, work unit, cost, preview |
| `4` | Work | Work units: slot, state, attempts, cost |
| `5` | Runs | Run history; Enter shows each stage of a verify |
| `6` | Health | Per stage: the last 16 runs, pass rate, median duration, flaky stages |
| `7` | Cost | Agent cost and tokens per project, or per slot within one project |

`Tab` and `Shift-Tab` also switch tabs. `j`/`k` or the arrows move, `g`/`G` jump
to the top or bottom, `/` filters the rows, and Enter opens what is selected: a
project scopes every tab to it, a slot, run or work unit shows its details.

![Health tab: the verify stage of acme-api marked flaky after three flips](/assets/har-tui/health.png)

Cost comes from [Mission Control](/docs/guides/mission-control/) (`har control up`).
Without it the header says so and every other tab still works.

![Cost tab: cost, tokens and sessions per project, split by agent tool](/assets/har-tui/cost.png)

## Choose what it shows

`p` opens the picker: all projects, one project, or a folder that holds several.
Type to filter, or type a path (`~/code`, `/srv/repos`) to open any folder.

![The picker filtered to acme projects](/assets/har-tui/picker.png)

The scopes you open stack up: `Esc` closes the details, then clears the filter,
then goes back to the previous scope. `0` jumps to all projects. `:` takes a
command: a tab name (`:cost`), `:all`, `:open <path>` or a project name.

![Slots tab of acme-api: two slots in use, one free](/assets/har-tui/slots.png)

## Act on a slot

Select a slot in Slots or Now, or open its details, and press a key. Each key
runs the same `har env` command you would type, from the project's harness root.
A confirmation shows the exact command first.

| Key | Runs | Notes |
|-----|------|-------|
| `n` | `har env launch <id>` | The selected slot if it is free, else the project's lowest free slot. Also works on a project row. Asks for an optional work id and title, then shows the branch and commit the slot starts from |
| `v` / `V` | `har env verify <id>` / `--full` | |
| `c` / `C` | `har env complete <id>` / `--verify` | `C` runs a full verify first |
| `x` | `har env teardown <id>` | Frees the slot without recording the work as done. The branch is kept |
| `R` | `har env recover <id>` | Only for a failed or partial launch |
| `L` | | Opens the jobs list |

![Confirmation before a launch, with the command it runs](/assets/har-tui/confirm-launch.png)

The confirmation warns about what you could lose or should know first:

- uncommitted changes in the slot's worktree, read with `git status` when you
  press the key, not from the status on screen;
- commits on the slot's branch that are not on its base yet;
- a slot that has not passed a verify, before `complete`;
- a main checkout that is not on `main`, before a launch, since the new branch
  stacks on it.

A teardown of a slot with uncommitted changes needs the word `teardown` typed;
anything else cancels.

![Teardown of a slot with uncommitted changes: type teardown to confirm](/assets/har-tui/teardown-confirm.png)

The CLI's own checks still decide. `complete` refuses without a passing full
verify of the current tree, `launch` refuses an occupied slot, and the reason
shows at the bottom of the screen.

## Follow a job

While a command runs, the slot shows its stage and progress, and the header
counts the running jobs.

![Slot details while a full verify runs: stage progress, cost by agent tool, recent runs](/assets/har-tui/slot-verify-running.png)

`L` lists the jobs started in this session with the tail of the selected log.
Each log is kept in the project at `.har/logs/tui-<action>-agent-<id>.log`.

![Jobs list with the live log of a full verify](/assets/har-tui/jobs.png)

## For agents

`har tui` is for people. Agents read the same data through `har_get_status`,
`har_list_runs` and Mission Control, and run the same operations with their own
tools (`har_launch_environment`, `har_run_verification`,
`har_complete_environment`, `har_teardown_environment`). See the
[CLI reference](/docs/reference/cli/#har-tui) for the full key list.
