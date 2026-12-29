# HAR — Agent Development Guide

Guide for coding agents working on **this repository** (`@osfactory/har` — the CLI and MCP control plane).

For setup, testing fixtures, and PR workflow, see [CONTRIBUTING.md](./CONTRIBUTING.md).

This repo **dogfoods HAR** — `.har/` at the repo root defines how coding agents validate changes here.

<!-- har:agent-environment:start -->
## HAR / agent environment

This repository uses a `.har/` harness. It is **how you run and verify this
project** — launch a slot for live apps, browsers and screenshots; never
hand-roll docker or dev-server startup. If a harness command fails, fix the
harness or report it; do not fall back to ad-hoc commands.

1. **Launch first** — `har_launch_environment` / `har env launch <id>`. Make ALL
   edits under the returned **work dir**, never the main checkout. Bind tracker
   work with `--work-id` / `--work-url` when the task names an issue.
2. **Verify before done** — `har_run_verification` (`full: true`) /
   `har env verify <id> --full`. Commit in the session worktree.
3. **Stop at handoff** — report summary, session branch and preview URLs, then
   wait. Never autonomously `complete`, `teardown`, push, or open a PR.
4. **All slots taken?** Occupied slots always block a launch, and you never free
   one yourself. Run `har env status`, then show the user every slot — branch,
   work unit, what it achieves, last verify, and whether its commits are merged,
   pushed or unpushed — and recommend which to close: merged or abandoned work
   with nothing left to do first; never one with unpushed commits. On approval:
   `complete` / `teardown <id>`, then launch.

Customize the harness only through `harness.env`, `stages.json` + `.har/stages/`,
`.har/hooks/` and `.har/plugins/` — there is no generated `.har/*.sh` entry-point
surface.

Full detail — slot environment, readiness, definition of done, project commands,
commit gate: [`.har/README.md`](.har/README.md) and [`.har/stages.json`](.har/stages.json).
<!-- har:agent-environment:end -->

## Harnesses in this repo

This is a monorepo with **three harnesses** — pick the one that owns the files you are changing:

| Path | Profile | Runs | Use when changing | Docs |
|------|---------|------|-------------------|------|
| `.har/` | cli | `@osfactory/har` (typecheck, build, unit tests, lint) | `src/`, `packages/`, `tests/` | [.har/README.md](.har/README.md) |
| `control/.har/` | default | Mission Control (Next.js + SQLite, browser-e2e) | `control/` | [control/.har/README.md](control/.har/README.md) |
| `docs/.har/` | default | Docs / marketing site (Astro + Playwright screenshots) | `docs/` | [docs/.har/README.md](docs/.har/README.md) |

Run harness commands from the directory that owns the harness (e.g. `cd docs && har env launch 1`). See [control/AGENTS.md](control/AGENTS.md) and [docs/AGENTS.md](docs/AGENTS.md) for project guides.

**The harness is how you run each project** — to see Mission Control or the docs site live (manual testing, browser, screenshots), launch the matching slot; never hand-roll docker/dev-server startup. If a harness command fails, fix the harness or report it — don't silently fall back to ad-hoc commands.

Docs UI work: use `docs/.har/` so full verify produces before/after screenshots under `docs/.har/artifacts/browser-e2e/screenshots/`. The root CLI harness may still run docs contract checks (`drift` / build) when changing product surfaces that the docs describe — that does not replace launching the docs harness for landing-page or Starlight UI changes.

## Harness workflow (dogfooding)

Follow [`.cursor/rules/har-workflow.mdc`](.cursor/rules/har-workflow.mdc) and
[`.har/README.md`](.har/README.md): launch first, edit only under the session work
dir, full-verify before done, then present a session handoff and wait for approval.
When the task names a tracker issue or ticket, bind at launch with a short
`--work-id`, plus `--work-source`, `--work-url`, and `--work-title` when known.
Add secondary links (GitHub issue, PR, Bitbucket) with repeatable
`--work-link source|url|label` at launch, or later via
`har env work-link --work-id <id> --link …` / MCP `har_add_work_unit_link`. Bind the
planning tracker (Jira/Linear) as `--work-url`; attach code-host links as related
links. Include any remaining links in session handoff until attached.
When the work id is only known after launch, bind it to the running slot with
`har env work-bind --work-id <id> [--work-title …] [--work-url …]` (from the slot
work dir) or MCP `har_bind_work_unit`.
Default recommendation is complete + open a PR when tooling is available (still
requires approval); never run `complete`, push, or PR autonomously.

Configure Cursor MCP from [`.cursor/mcp.json.example`](.cursor/mcp.json.example)
(see [CONTRIBUTING.md](./CONTRIBUTING.md)). All three surfaces are equivalent in
1.0 — prefer MCP or `har env …` for the richer structured output. Use
`har env launch 1 --no-worktree` only when you must use the repo root checkout.

## Run history

CLI and MCP execute the same packaged runtime and write the same records:

| Entry point | Writes `.har/runs/`? |
|-------------|------------------------|
| `har env launch/verify/...` | Yes |
| MCP `har_run_*` | Yes |

Run records are stored under the **main checkout** `.har/runs/YYYY-MM-DD/HH-mm-ss_<stageId>_agent-<id>.json` (local date/time). With worktree slots, tests run in the worktree but run JSON stays in the main repo; each record includes a `workDir` field.

The commit gate is therefore satisfiable from either surface. Prefer MCP or
`har env …` for structured output and tracker binding.

From inside a slot worktree HAR created, `har env` commands resolve runs and slot state to the main checkout on their own (#558). A worktree HAR did not create keeps its own `.har/` state; pass `--repo /path/to/main/checkout` there if you want the main checkout's.

## Upgrading HAR

```bash
har upgrade                       # npm install -g @osfactory/har@latest; warns about slots still running
har env maintain                  # merges clean template changes into .har/, drift report + adaptation prompt
# apply updates via your coding agent (paste .har/ADAPT-PROMPT.md)
har env verify 1 --full
```

Do not use `har env init --force` on an adapted harness — it wipes customizations. See [CONTRIBUTING.md](./CONTRIBUTING.md#upgrading-har).

### Cursor rule

`har onboard`, `har_init_harness`, and `har env maintain` optionally scaffold `.cursor/rules/har-workflow.mdc` in the target repo — a Cursor rule that injects the harness read-before-change / verify-before-done workflow into every agent session.

```bash
har env maintain --cursor-rule     # force-write without prompting
har env maintain --no-cursor-rule  # skip Cursor rule scaffolding
```

When the workspace has a `.cursor/` directory and no rule yet, the CLI prompts. In CI or with `--yes`, it writes silently. The rule is refreshed automatically on every `maintain` run when it already exists.

## Architecture

HAR is a layered CLI + MCP control plane. Business logic lives in `core/` and `harness/`. `cli/` and `mcp/` are thin adapters: parse input, call core, format output.

```
cli/  mcp/          ← adapters (flags, JSON, MCP tool schemas)
  ↓
core/               ← orchestration, public execution API
  ↓
harness/            ← .har/ contract, schemas, manifest/stages I/O
  ↓
utils/              ← generic helpers (shell, paths, logging)
```

`templates/` holds scaffold assets copied into target repos — not runtime logic.

## Dependency rules

These are non-negotiable. Do not introduce imports that violate them.

| Layer | May import | Must not import |
|-------|------------|-----------------|
| `cli/`, `mcp/` | `core/`, `harness/`, `utils/` | each other |
| `core/` | `harness/`, `utils/` | `cli/`, `mcp/` |
| `harness/` | `utils/` | `core/`, `cli/`, `mcp/` |
| `utils/` | other `utils/` | anything with HAR domain concepts |
| `runtime/` | `core/`, `harness/`, `utils/` | `cli/`, `mcp/` — the local `StageExecutor` implementation, imported by `core/` |

`npm run lint` enforces this table (`no-restricted-imports` overrides in `.eslintrc.json`).
Files that already break it are listed in the last override as a baseline: remove a file
from that list when you fix it, never add one.

## Where to put changes

| Change | Location |
|--------|----------|
| Schema, stage kinds, result shapes | `src/harness/schema.ts` |
| Manifest / stages.json I/O | `src/harness/manifest.ts`, `stages.ts` |
| Scaffold copy, boilerplate wiring | `src/harness/generator.ts` |
| Init / maintain / describe orchestration | `src/core/harness.ts` |
| Run orchestration (launch, verify, teardown) | `src/core/run-service.ts` |
| Local bash/script execution | `src/core/local-executor.ts` |
| Run history (`.har/runs/`) | `src/core/runs.ts` |
| Shared execution types, `StageExecutor` | `src/core/types.ts` |
| CLI subcommand or flag | `src/cli/commands/` |
| MCP tool handler or JSON Schema | `src/mcp/server.ts`, `schemas.ts` |
| Files copied into target `.har/` | `src/templates/har-boilerplate/` |
| Optional verification plugins | `src/templates/plugins/` (applied via `har env add-plugin`) |
| Factory line schemas (program + bundle manifest) | `packages/schemas/src/line.ts` |
| Session context file format (ADR 0004 §2) | `packages/schemas/src/session-context.ts` |
| Ingest contract v2: records, proofs, evidence, capabilities; fixtures + contract runner (ADR 0005) | `packages/schemas/src/ingest-v2*.ts` (`npm run build --prefix packages/schemas`, then `node packages/schemas/dist/ingest-v2-contract-cli.js <base-url>`) |
| Line apply / scaffold / ledger / promote | `src/harness/lines.ts`, `line-create.ts`, `line-ledger.ts`, `line-promote.ts` |
| Line status + cumulative gate orchestration | `src/core/lines.ts` |
| Record a verify (validation, factory run, `har-verify-full` proof); `line gate` on the `verify` line reaches it through `RunService.runVerification` | `src/core/verify-record.ts` |
| Move a `verificationStages` list to the `verify` line (`har env maintain`) | `src/harness/verify-line-migration.ts` |
| Bundle install channels shared by plugins and lines | `src/harness/bundle-resolve.ts` |
| Bundled example line (seed for `os-factory/har-line`) | `src/templates/lines/example-line/` |
| Telemetry destinations (schema, denylists: local paths, account identity) | `packages/schemas/src/telemetry-destinations.ts` |
| Destination add/list/remove/test (presets, opt-in flags) | `src/core/telemetry-destinations.ts`, `src/cli/commands/telemetry-destination.ts` |
| Session OTel resource attributes (`session.id`, `factory.*`, `vcs.*`; no `har.*`) | `src/core/telemetry-env.ts` |
| Verification spans (`cicd.pipeline.run`, per-stage task spans) | `src/core/verification-spans.ts` |
| Commits made past the commit gate (`HAR_SKIP_GATE=1`, `--no-verify`): record store and pre-commit mark / detection in post-commit / `CommitGateSkip` record and backfill | `src/core/gate-skips.ts` / `src/core/hooks.ts` (`detectGateSkip`, `recordGateSkipForHead`) / `src/core/ingest-publish.ts`, `src/core/hq-backfill.ts` |
| Factory Commits proof adapter (mode, predicate, attest, notes, trailers) | `src/core/proof.ts`; hooks wiring in `src/core/hooks.ts` |
| `har proof verify --covers` / `--wait` (does the head's own proof cover a policy and stage; fetch notes until it arrives; `ProofSource` seam for other proof stores) | `src/core/proof-verify.ts` |
| Publishing proofs (Kerno right after a passing full verify, `sendVerifiedProof`; pre-push hook, `har proof publish`, verify of a pushed HEAD, complete leftovers): notes via `git factory sync`, queued Kerno proofs flushed | `src/core/proof-publish.ts`; selective flush in `src/core/ingest-queue.ts` (`flushQueuedIngestEntries`) |
| Agent telemetry route: fan-out at the producer (otel-hook `exporter.destinations[]`, Mission Control one entry) | `src/core/telemetry-route.ts`, `src/core/otel-hooks.ts` |
| Verification trace fan-out and CLI retry spool | `src/core/verification-spans.ts`, `src/core/telemetry-spool.ts` |
| Destination health (doctor, telemetry status) | `src/core/telemetry-health.ts` |
| `har tui` data: projects, scope (all / project / folder), project discovery, usage, stage health | `src/core/dashboard.ts` |
| `har tui` command / tabs and picker (pure, tested) / Ink views / collector worker | `src/cli/commands/tui.ts` / `src/cli/tui/model.ts` / `App.tsx` / `collector-worker.ts` (bundled to `dist/tui.mjs` + `dist/tui-collector.js`) |
| `har tui` slot actions: which `har env` command a key runs and what it must confirm (pure, tested) / background jobs and their logs | `src/cli/tui/slot-actions.ts` / `src/cli/tui/actions.ts` |
| Generic shell/path/logging helper | `src/utils/` |

When unsure: put domain logic in `harness/` or `core/`, never in an adapter.

## Public API

Adapters and tests import execution from **`src/core/run-service.ts`** (or the `run.ts` re-export). Do not import `local-executor.ts` from outside `core/`.

Canonical schemas live in **`src/harness/schema.ts`**. Parse CLI and MCP inputs at the boundary with Zod (`.parse()` / `.safeParse()`); infer types with `z.infer`.

Const arrays like `HAR_STAGE_KINDS` are the single source of truth — use them for Zod enums, MCP JSON Schema, and tests.

## Extension points

Design for a closed core with open seams. **Plugins** are first-class installable
bundles under `src/templates/plugins/` (`har env add-plugin`). Bundled plugins are
discovered from disk; out-of-tree installs use path/npm/git specs. A *remote community
plugin marketplace* can wait until there is a concrete external publisher —
naming plugins ≠ shipping a marketplace.

- **`StageExecutor`** (`src/core/types.ts`) — swap local vs cloud execution by injecting a different executor into `RunService`. `local-executor.ts` is the current implementation.
- **Project-owned stages** — runtime behavior lives in the target repo's `.har/` scripts and `stages.json`, not as hardcoded tool APIs in core.
- **Factory lines** — installable *programs* (`har line add <id|path|npm|git>`), resolved through the same channels as plugins (`bundle-resolve.ts`) but with an apply path that registers stages and **never** touches `verificationStages`. `har line gate <station>` runs the cumulative set through `RunService`; there is no second stage runner. After a passing `har env verify`, installed lines are listed as an optional next step with the command to run each against the verified slot (`src/core/verify-lines.ts`); verify never runs or prompts for any other line, and other lines' stages never join the verify plan. The one exception is the `verify` line (`src/harness/verify-line.ts`): in a repo with no `verificationStages` list it *is* the verify plan — `har env verify` runs it up to `quick`, `--full` up to `full` and then every other required line. A run of the `verify` line in a slot, at its `quick` or `full` station, is a verify whichever command runs it (`verifyRunOf` in `src/core/lines.ts`): `har line gate --agent` runs it through `RunService.runVerification` (the `runVerifyLine` option, `verifyLineRunner`), so it records exactly what `har env verify` records (staged logs, run id, validation, `har-verify-full` proof at `full`, verify factory run, trace), and no `line:verify/…` proof or factory run. Any other run of it (no `--agent`, a later station, or next to a `verificationStages` list) is an ordinary line run. Poka-yoke both ways: `add-plugin` refuses `kind: line`, `line add` refuses a plugin manifest and refuses to change the verify plan (the list or the `verify` line's gate), and `doctor` fails if another line's stage reaches the verify plan.
- **Plugins** — optional bundles applied with `har env add-plugin <id|path|npm|git>` (e.g. `playwright` → `browser-e2e` stage + test scaffold). Discovered from `src/templates/plugins/*/template.manifest.json` (no closed enum). Installs are recorded in `.har/plugins.json`. They compile down to generic stage kinds (`setup`, `launch`, `verify`, `test`, `custom`, etc.). Do not add stack-specific MCP tools like `run_playwright`. Philosophy: *plugins install stages; agents only talk to the stage registry.*
- **Profiles** — ordered runtime bundles (`src/templates/profiles/<id>/profile.manifest.json`), not forked logic in core. Stack capabilities (PM2, Simulator, ports) are detected via `src/harness/capabilities.ts` marker files.

## Operation × surface matrix (CLI ↔ MCP)

Every environment operation is available on both surfaces unless listed here as an
intentional hole. Both surfaces delegate to the same `core/run-service.ts` /
`core/harness.ts` code paths; status is one structured implementation
(`collectEnvironmentStatus`) with text rendered on top, the launch guard runs
exactly once inside `run-service`, and status is a pure read (no run records) on
every surface.

First-run scaffold: humans use `har onboard`; agents use `har_init_harness`.
`har env init` is the mechanical CLI primitive (fixtures, `--force`) — same
`initHarness` core. There is no `har_onboard` MCP tool.

| Operation | CLI | MCP |
|---|---|---|
| describe / init / maintain / add-plugin | `har env init`, `maintain`, `add-plugin` | `har_describe_project`, `har_init_harness`, `har_maintain`, `har_add_plugin` |
| launch / recover / preflight | `har env launch`, `recover`, `preflight` | `har_launch_environment`, `har_recover_environment`, `har_preflight_environment` |
| verify / run-stage / logs / status / artifacts | `har env verify`, `run-stage`, `logs`, `status`, `artifacts` | `har_run_verification`, `har_run_stage`, `har_get_logs`, `har_get_status`, `har_list_artifacts` |
| doctor | `har env doctor` (also auto-runs in `maintain` and before `launch`) | `har_doctor` |
| complete / teardown | `har env complete`, `teardown` | `har_complete_environment`, `har_teardown_environment` |
| runs / work links / work binding | `har env runs list\|get`, `work-link`, `work-bind` | `har_list_runs`, `har_get_run`, `har_add_work_unit_link`, `har_bind_work_unit` |
| Factory Commits proofs | `har proof show\|verify\|carry\|publish` | `har_proof_show`, `har_proof_verify`, `har_proof_carry`, `har_proof_publish` |
| factory lines | `har line create\|add\|promote\|require\|unrequire\|list\|describe\|gate` | `har_pipeline_create`, `har_add_pipeline`, `har_pipeline_promote`, `har_pipeline_require`, `har_pipeline_unrequire`, `har_pipeline_list`, `har_pipeline_describe`, `har_run_pipeline_gate` |
| Mission Control | `har control up` | `har_control_up` |
| Kerno status (read-only) | `har kerno status` | `har_kerno_status` |

Intentional holes (human-only, no MCP tool):

- `har env cleanup` — cross-repo destructive teardown with interactive confirmation; an
  agent must free its own slot with complete/teardown instead.
- `har env stop-services` — stops containers every slot of the repo shares, once all slots
  are free. Teardown only prints the command; whether to stop them is a human decision.
- `har env add-stage --custom` — authoring a project stage is an adaptation task done in
  the checkout, not a tool call; agents edit `.har/stages.json` + `stages/` directly.
- `har env eject` / `har env adopt` — taking (or returning) ownership of the runtime
  scripts is a deliberate human policy decision with an interactive confirmation.
- Hooks / commit-gate onboarding (`har hooks …`, init/maintain onboarding prompts) —
  installs git hooks and records user policy preferences; a policy decision for humans.
- Onboarding/preferences, telemetry toggles, the personal worktree setting, portal
  login and the repositories Kerno receives (`har onboard`, `har preferences`,
  `har telemetry`, `har worktree`, `har kerno connect|repos|disconnect`) — account- and
  machine-level state. Only `har kerno status` has an MCP twin (read-only).
- `har tui` — the interactive terminal UI; agents read the same data through
  `har_get_status`, `har_list_runs` and Mission Control, and its slot keys run
  `har env launch|verify|complete|teardown|recover`, which agents reach through
  their own MCP tools.
- `har upgrade` — replaces the globally installed package (and with it a running MCP
  server); a machine-level step for humans.
- OTLP destinations (`har telemetry destination add|list|remove|test`) — machine-level
  config that holds backend credentials and decides where telemetry leaves the machine;
  a human choice, never an agent tool call.

## Anti-patterns

- Orchestration logic in `mcp/server.ts` or `cli/commands/` — adapters delegate to `core/`
- Stack-specific stages or MCP tools in core (Playwright, Cypress, migrations, etc.)
- Implementing line apply by calling `applyPlugin` / `patchStageRegistry` — those exist to widen the verify plan; a line must never
- Adding a line's gate stages to `verificationStages` or to the `verify` line's gate (that is a verification plugin, not a line). Only the `verify` line joins verify
- A plugin that does or asks for more than producing evidence: a stage that pushes, comments, edits a PR or ticket, or calls a model API itself (running a vendor analysis tool such as the CodeRabbit CLI is fine when its docs say what it sends), or `nextSteps`/`sessionNotes`/stage output that ask the agent to open or paste into a PR, push or complete. PR and handoff rules belong in each team's AGENTS.md. See [Writing a plugin](docs/src/content/docs/docs/guides/plugins.md#writing-a-plugin); `tests/plugin-contract.test.ts` checks bundled plugins
- `harness/` importing from `core/` — keeps the contract layer independent
- Domain types or HAR concepts in `utils/`
- Deep barrel re-exports inside `src/` — prefer explicit imports; public surface is `run-service.ts` / `run.ts`
- Weakening `strict: true` or using `any` instead of `unknown` + Zod narrowing

## Tests

- Unit tests in `tests/*.test.ts`; fixtures under `tests/fixtures/`
- Mock `.har/` layouts with fixtures — avoid real Docker in unit tests
- When CLI and core share a code path, keep parity tests (see `tests/run-service-parity.test.ts`)
- After changes: run the harness verify stage (see below)

## Branch names, CI, and releases

Git **branch names do not skip CI or releases**. Name the base branch for clarity, then match the **commit / squash-merge title** to [CONTRIBUTING.md](./CONTRIBUTING.md#commit-messages-required-for-releases) (that title becomes the commit on `main`).

### Recommended base-branch prefixes

| Work | Base branch | Commit / PR title |
|------|-------------|-------------------|
| Docs site or markdown only (`docs/**`, `*.md`) | `docs/<short-topic>` | `docs: …` |
| CI / workflows only | `ci/<short-topic>` | `ci: …` |
| Benchmarks only | `benchmark/<short-topic>` | any type with `(benchmark)` scope, e.g. `chore(benchmark): …` |
| Product changes | `feat/…`, `fix/…`, etc. | `feat:` / `fix:` (these **do** release) |

HAR session branches are derived from whatever base you launch from (`docs-…-har-agent-…`). Prefer starting from a `docs/…` or `ci/…` base when the change is non-releasing.

### What actually avoids a release

[semantic-release](./release.config.cjs) cuts a version from Conventional Commits on `main`. Matching [CONTRIBUTING.md](./CONTRIBUTING.md#commit-messages-required-for-releases):

| Commit prefix | Release |
|---------------|---------|
| `fix:` | Patch |
| `feat:` | Minor |
| `feat!:` / `fix!:` (`!` on any type) or a `BREAKING CHANGE:` footer | Major |
| `chore:`, `docs:`, `test:`, `refactor:`, `ci:` | No release |
| `feat(benchmark):`, `*(ci):`, `docs(*):` | No release ([release.config.cjs](./release.config.cjs) rules) |

Explicit analyzer rules in [release.config.cjs](./release.config.cjs): type `ci`, type `docs`, scope `ci`, and scope `benchmark` all set `release: false`. The analyzer uses the `conventionalcommits` preset so `!` alone marks a breaking change (#311) — put it in the **squash-merge title**, since a squash drops `BREAKING CHANGE:` footers written in commit bodies. Prefer type `ci:` / `docs:` for those-only PRs — not `feat(docs):` or `fix(docs):` (type `feat`/`fix` still releases unless the scope is `ci` or `benchmark`). Squash-merge PR titles must follow the same format.

### What actually skips CI jobs

| Workflow | When it runs | How to skip / limit |
|----------|--------------|---------------------|
| [Test](.github/workflows/test.yml) | Every PR → `main` | Not skipped by branch name or `docs:` / `ci:` commits today |
| [Release](.github/workflows/release.yml) | Push to `main` | Add `[skip ci]` to the merge commit message to skip verify + release jobs |
| [Docs](.github/workflows/docs.yml) | Push/PR touching `docs/**` (and related paths) | Path-filtered — only runs when those paths change |

For docs-only updates: branch `docs/<topic>`, title `docs: …`. For CI-only updates: branch `ci/<topic>`, title `ci: …`. To also skip the Release workflow after merge, add `[skip ci]` to the squash message (e.g. `docs: refresh landing copy [skip ci]`). The Docs workflow may still run when `docs/**` changes — that is intentional.

## Before finishing

```bash
har env launch 1                # if not already launched this session
har env verify 1                # typecheck + build + docs check/build
har env verify 1 --full         # + unit tests, lint, docs-drift — required before declaring done
# then: session handoff → wait for user → on approval of default (complete + PR):
# push + open PR, then:
har env complete 1              # reuse last passing full validation + teardown; branch kept
# har env complete 1 --verify   # re-run full verify first if the tree may have changed
```

Or use MCP `har_run_verification` / `har_complete_environment` (preferred in Cursor). Prefer `complete` over bare `teardown` — it closes the work attempt.

Do not end the session without a handoff prompt. Never autonomously run `complete`, push, or open a PR. The default handoff recommendation is complete + PR when tooling is available.

If you changed `src/templates/`: `npm run build`, then `har env init --force --profile cli` on a fixture (or `--profile default` for web apps).
