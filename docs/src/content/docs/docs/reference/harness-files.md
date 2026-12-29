---
title: Harness files
description: The generated .har directory and the role of each file.
---

`.har/` is a **configuration surface**, not a copy of HAR's runtime. The
machinery lives once, in the npm package; the repository keeps the files that
describe *this project*. A profile may omit files that do not apply.

## Yours — the configuration surface

These files carry the project's behavior. Edit them freely; drift tracking
records your adaptations and `har env maintain` preserves them across upgrades
(see the [customization contract](/docs/guides/customization/)):

| Path | Purpose |
| --- | --- |
| `.har/harness.env` | Schema-validated configuration: primary app, services, ports, commands, limits |
| `.har/stages.json` | Registered stages, verification tiers, artifacts, slot range, and gate policy |
| `.har/stages/` | Project-owned stage scripts referenced from `stages.json` |
| `.har/hooks/` | Lifecycle hooks (`pre-launch.sh`, `post-launch.sh`, `pre-verify.sh`, `pre-teardown.sh`, `post-teardown.sh`) |
| `.har/plugins/` | Local plugins (`har plugin create <id>`) |
| `.har/env.template` | Expanded into `.env.agent.<id>` |
| `.har/ecosystem.agent.template.cjs` | PM2 primary-app process template (web profiles) |
| `.har/docker-compose.agent.yml` | Optional shared Docker services |
| `.har/README.md` | Human index and adapted operating guide |
| `.har/STAGES.md` | Stage registry, script-contract, and verification guide |

| `.har/justfile` | Optional `just` shortcuts |

## Managed files

CLI and MCP are the only entry points. Lifecycle stages in `stages.json`
dispatch by `kind` — there are no generated `.har/*.sh` wrappers.
[`har env eject`](/docs/guides/eject/) vendors the runtime into `.har/runtime/`
for offline ownership (`node .har/runtime/har.cjs env …`).

| Path | Purpose |
| --- | --- |
| `.har/manifest.json` | CLI-managed: runtime version, profile, checksums (never hand-edit) |
| `.har/.base/` | CLI-managed, gitignored: the stock templates recorded at init / `maintain --finalize`, the base `har env maintain` [merges upstream changes](/docs/guides/upgrading/#template-changes-merge-onto-your-customizations) from (never hand-edit) |

## Repo-root agent instruction files

Installed during `har onboard` (and refreshed on maintain):

| Path | Purpose |
| --- | --- |
| `AGENTS.md` | Canonical shared HAR workflow (Codex auto-loads this; cross-tool standard) |
| `CLAUDE.md` | Not managed by HAR — never created or edited (Claude Code reads `AGENTS.md` directly) |
| `.cursor/rules/har-workflow.mdc` | Always-on Cursor injection (when Cursor is confirmed) |

Legacy `AGENT.md` (singular) is migrated into `AGENTS.md` and removed. Do not create it.

Keep instruction files **tracked**. A session worktree only materializes what is
in `HEAD`, so an untracked `AGENTS.md` or `.claude/` leaves every agent slot
blind to the rules. `har env preflight` and `har env launch` warn when they
find untracked paths; see [Launch and recovery](/docs/reference/cli/#launch-and-recovery).

## Generated local state

These paths are normally gitignored:

| Path | Purpose |
| --- | --- |
| `.har/slots/agent-<id>.json` | Active session registry and source of truth for its work directory |
| `.env.agent.<id>` | Resolved per-slot environment |
| `.har/runs/` | Persisted CLI/MCP run records |
| `.har/validations/` | Exact-tree full-verification records (content snapshots) |
| `.har/commit-bindings/` | Commits whose tree matches a validation — one snapshot may bind many commits |
| `.har/artifacts/` | Reports, logs, traces, screenshots, videos, and other stage output |
| `.har/state/` | Local harness state and registration |
| `.har/logs/` | Optional harness logs |
| `.har/maintain/` | Review bundle created during maintenance |
| `.har/ADAPT-PROMPT.md` | Current manual adaptation prompt |

Run history is written in the main checkout even when execution occurs in a session
worktree. Each record includes `workDir` so the two locations remain traceable.

The committed definition is read from the tree under test. `har env verify`,
`har env run-stage` and `har pipeline gate --agent <id>` take `.har/stages.json`,
the stage scripts, `.har/hooks/pre-verify.sh`, the pipeline programs and the
stages' `harness.env` settings from the slot's work dir when it has its own
`.har/stages.json`, and from the main checkout only when it does not (a harness
not committed yet). An uncommitted `harness.env` edit in the main checkout
therefore does not change a slot's verify: make it in the slot. What manages the
slot reads the main checkout's `harness.env`: launch, teardown, setup, shared
infrastructure, the worktree default and the proof mode (`HAR_FACTORY_PROOF`).
The slot registry, run records, validations and `.har/local/` always come from
the main checkout. Stages get both directories: `HAR_HARNESS_DIR` is the main
checkout's `.har/` (state, shared infrastructure), `WORK_DIR` the tree under
test.

## Where behavior lives

Machinery (worktrees, ports, provisioning, slot registry) lives in the packaged
runtime — never patch it into the harness. Project behavior has four sanctioned
homes: configuration values in `harness.env`, verification steps as registered
stages in `stages.json` / `.har/stages/`, lifecycle side effects as hooks in
`.har/hooks/`, and anything bigger as a plugin (bundled, npm, git, or local in
`.har/plugins/`). See the [customization contract](/docs/guides/customization/).
