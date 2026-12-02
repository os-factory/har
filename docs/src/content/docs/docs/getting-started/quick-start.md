---
title: Quick start
description: Initialize a harness and complete the first isolated agent session.
---

## 1. Onboard

From your project root:

```bash
har onboard
```

The wizard starts with a Docker check — Docker is required for Mission Control and
containerized harness infrastructure, so a missing CLI or stopped daemon is reported
before anything else (see [Installation](/docs/getting-started/installation/)).

The guided wizard walks through how HAR works, then lets you:

- choose how much agent activity to record: `full` (prompts, replies, tool I/O), `outline`
  (every step, no text), `usage` (tokens, cost) or `off` — and, when connected to HAR HQ,
  whether HQ also gets the full trajectory
- start Mission Control
- pick optional plugins (for example Playwright)
- set how many agents may run in parallel (`--agent-slots`, or an interactive prompt)
- scaffold `.har/` for a profile (`default`, `cli`, or `ios`)

It finishes by writing `.har/ADAPT-PROMPT.md` and offering to copy that prompt
to the clipboard so you can paste it into your coding agent.

Non-interactive defaults:

```bash
har onboard --yes --profile cli --no-control --no-plugins
```

The default profile targets web applications. Use `--profile cli` for libraries
and command-line tools or `--profile ios` for an Xcode project.

Adapt the scaffold with your coding agent using the printed prompt (also saved to
`.har/ADAPT-PROMPT.md`). Review `.har/`, `AGENTS.md`, and any generated agent
workflows, but do not commit them yet: the first session verifies the harness and
commits it (see [First session: commit the harness](#first-session-commit-the-harness)).

User-level defaults (Cursor rules, agent skills, commit gate) live in
`~/.har/preferences.json` (`har preferences configure`). Explicit flags still win.

## 2. Check readiness

```bash
har env preflight 1
har env status
```

Preflight checks occupied slots, ports, foreign PM2 processes, and Docker conflicts
before a launch changes anything.

## 3. Launch a fresh session

```bash
har env launch 1
```

Launch prints a `workDir`. **Make every application edit under that directory.**
The main checkout is not the session workspace.

Each launch creates a fresh branch and worktree by default. An occupied slot
always blocks a new launch — free it with `har env complete <id>` or
`teardown <id>`, then launch again. Commit or discard uncommitted work in the
worktree first. See [Agent workflow](/docs/guides/agent-workflow/) for occupied
and failed slots.

## 4. Verify

```bash
har env verify 1
har env verify 1 --full
```

Quick verification is the fast feedback loop. Full verification is the completion
gate and may include unit tests, lint, readiness checks, browser E2E, and any
project-defined validation stages.

## 5. Complete and hand off

Commit the verified changes in the session worktree. Agents should present a
[session handoff](/docs/guides/agent-workflow/#what-agents-must-propose) and wait
for approval before finishing. Then:

```bash
har env complete 1
```

`complete` reuses the last passing full validation for the current tree, removes
the runtime and worktree, and keeps the session branch for a pull request. Pass
`--verify` if the tree may have changed since that verify.

If you only need cleanup, use `har env teardown 1`. It also keeps the branch unless
you explicitly pass `--delete-branch`.

## First session: commit the harness

A session worktree only has what HEAD has, and right after onboarding HEAD has no
`.har/`. So when HEAD tracks no harness, `har env launch` copies the uncommitted
one into the session worktree: `.har/` and the other files init wrote (`AGENTS.md`,
`CLAUDE.md`, skills, the Cursor rule, `.gitignore`), when they are untracked or
changed. Launch lists what it copied, and preflight says it will.

```bash
har env launch 1
har env verify 1 --full          # fix failures in the work dir, not the main checkout
cd <work dir> && git add -A && git commit -m "chore: add har agent harness"
```

The commit is the tree verify covered, so the commit gate passes and any
[Factory Commits proof](/docs/guides/factory-commits/) is for the committed tree.

The main checkout keeps its uncommitted copy, and git refuses to merge over
untracked files, even identical ones. Before you merge the session branch into the
main checkout, or pull it after its pull request merges, stash that copy from the
main checkout's top level, using the paths launch printed:

```bash
git stash push --include-untracked -- .claude/ .gitignore .har/ AGENTS.md
git merge <session branch>       # or git pull
git stash drop
```

Gitignored harness state (`.har/runs/`, `.har/slots/`) is not stashed, so the slot
keeps working.

## Without a global CLI

```bash
npx @osfactory/har env setup-infra
npx @osfactory/har env launch 1
npx @osfactory/har env verify 1 --full
npx @osfactory/har env teardown 1
```

CLI and MCP write the same `.har/runs/` records, validations, and telemetry.
