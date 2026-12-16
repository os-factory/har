---
title: Quick start
description: Initialize a harness and complete the first isolated agent session.
banner:
  content: |
    <strong>HAR 2.0.0 is here:</strong> standard OpenTelemetry and Factory Commits proofs in git.
    <a href="/blog/har-2-0-0/">Read the announcement</a> · <a href="/docs/guides/upgrading-to-2-0/">Upgrade from 1.x</a>
---

## 1. Onboard

From your project root:

```bash
har onboard
```

The wizard starts with a Docker check — Docker is required for Mission Control and
containerized harness infrastructure, so a missing CLI or stopped daemon is reported
before anything else (see [Installation](/docs/getting-started/installation/)).

Onboarding is seven steps, one screen each. Each step says why in a few lines,
shows the default and the current state with each question, and links the docs:

1. **Welcome to HAR**: slots, verify → complete, the commit gate, proofs, and where
   to see it all (Mission Control here, or the hosted Kerno portal).
2. **This repository**: the harness profile (`default`, `cli` or `ios`), how many
   agents may run in parallel (`--agent-slots`), and the verification tools HAR
   found in the repository (for example a `playwright.config.ts` or a
   `.gitleaks.toml`): their plugins join the verify pipeline, nothing to pick.
3. **Your agents**: the agents to set up (those installed on this machine are
   preselected). No skills question: the HAR workflow goes into `AGENTS.md`, which
   every agent reads.
4. **Telemetry, a feature for you**: see what your agents did, step by step, and what
   it cost. Record agent sessions (HAR's hooks go into the global settings of the
   agents you chose; nothing is written there until you agree), how much — `full`
   (prompts, replies, tool I/O), `outline` (every step, no text; the default) or
   `usage` (tokens, cost) — and where: Mission Control on this machine, or else the
   hosted Kerno portal (signing in opens your browser).
5. **Commit gate and proofs**: `off`, `warn` or `block` unverified commits; proofs
   `off`, `notes` or `notes+trailers`, and, when on, whether notes are pushed with the
   repository (published by a `pre-push` hook when a branch is pushed) or sent to Kerno.
6. **Apply**: every write happens here, one line each.
7. **Help us improve HAR**: crash reports to the HAR maintainers (on by default).

The answers are recorded (the gate in `.har/stages.json`, proofs in
`.har/harness.env`, telemetry and crash reports in `~/.har/`), so `har env maintain`
never asks again or overrides them. One exception: while telemetry is on and nothing
receives it (no Mission Control and no destination), `har env maintain` asks where it
should go, with the Kerno offer. The last screen lists each choice with the command
that changes it, then the next steps. The adaptation prompt for your coding agent is
written to `.har/ADAPT-PROMPT.md`, and onboarding offers to copy it to the clipboard
(never with `--yes`).

Opting into Mission Control during onboarding adds this repository to a saved
sync selection, even when the server is not up yet. With no saved selection,
every repository already syncs. `--no-control` skips Mission Control, the local
dashboard: no server is started and this repository is not added.
If you skipped Mission Control, start it and register when you want the dashboard:

```bash
har control up
har control register
```

Non-interactive defaults (telemetry on at `outline`, no HAR skills, proofs off, commit
gate `warn`, crash reports on), printed one line per feature with how to change it:

```bash
har onboard --yes --profile cli --no-control --no-plugins
```

Answer any of them explicitly instead: `--telemetry off|on|full|outline|usage`,
`--commit-gate off|warn|block`, `--proofs off|notes|notes+trailers`,
`--proofs-push` / `--no-proofs-push`, `--error-reporting on|off`.

Started from the Kerno portal? Run the command it shows, in the repository: it
sends the repository to that org, signing in in the browser unless this machine is
already connected to it, without asking whether to use Kerno:

```bash
har onboard --no-control --kerno https://portal.kerno.io/<orgId>
```

`--kerno` needs a git repository and telemetry above `off`; it works with `--yes`
too (see the [CLI reference](/docs/reference/cli/#har-onboard)).

The default profile targets web applications. Use `--profile cli` for libraries
and command-line tools or `--profile ios` for an Xcode project.

User-level defaults (Cursor rules, agent skills, commit gate) live in
`~/.har/preferences.json` (`har preferences configure`). Explicit flags still win.

## 2. Adapt, then commit the harness

Adapt the scaffold with your coding agent using the printed prompt (also saved to
`.har/ADAPT-PROMPT.md`). Then commit `.har/`, `AGENTS.md`, and any generated
agent workflows **in this checkout, before launch**.

A session worktree is created from HEAD. Untracked or uncommitted harness files
stay in the main checkout. Preflight warns that they will be missing from the
slot, and launch and verify only see a harness that is already on HEAD.

That commit is the setup commit. It is made before any full verify, so it does
not carry a proof:

- The commit gate's default scope is `worktrees`, so in the main checkout it
  warns and does not block.
- No `Factory-Run`, `Factory-Attestation`, or `Work-Unit` trailers are written.
- `har proof verify` reports level **none**.

After you launch and `har env verify <id> --full` passes on that same tree, HAR
can attach the attestation to HEAD's note — the same
["HEAD already has the verified tree"](/docs/guides/factory-commits/#what-happens-on-verify-and-commit)
path used after a rebase or amend. The note can raise the setup commit to **L1**.
Trailers stay absent, because those are written only by the commit-msg hook when
the tree is already verified.

## 3. Check readiness

```bash
har env preflight 1
har env status
```

Preflight checks occupied slots, ports, foreign PM2 processes, and Docker conflicts
before a launch changes anything.

## 4. Launch a fresh session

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

## 5. Verify

```bash
har env verify 1
har env verify 1 --full
```

Quick verification is the fast feedback loop. Full verification is the completion
gate and may include unit tests, lint, readiness checks, browser E2E, and any
project-defined validation stages.

## 6. Complete and hand off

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

## Without a global CLI

```bash
npx @osfactory/har env setup-infra
npx @osfactory/har env launch 1
npx @osfactory/har env verify 1 --full
npx @osfactory/har env teardown 1
```

CLI and MCP write the same `.har/runs/` records, validations, and telemetry.
