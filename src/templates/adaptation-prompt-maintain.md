Update the `.har/` harness in this repository to reflect current codebase changes.

## Your mission

The harness already exists. Inspect what changed in the repo since the harness was last updated, then edit `.har/` files so coding agents can still run and verify the project correctly.

`.har/` is a **configuration surface** — the runtime machinery lives in the HAR
package. Reconcile through the contract only: config in `harness.env`, stages
in `stages.json` / `.har/stages/`, hooks in `.har/hooks/`, plugins in
`.har/plugins/`. Drive the harness with `har env …` or MCP. `har env eject`
is the sanctioned route to vendoring the runtime.

{{MAINTAIN_BUNDLE_SECTION}}

## Step 1 — Inspect the repository

Compare the current repo against the existing harness:

- Root manifests, CI, Docker, README
- New or changed test, lint, build, migrate, or seed commands
- New services, ports, or environment variables
- Review `.har/maintain/drift-report.json` (two-signal drift, **missing port documentation vars**).
  Drift statuses: `upstream-updated` (bundled template moved since your last finalize — apply the diff),
  `merged` (upstream change already written into `.har/` by maintain — do not re-apply, check `git diff .har/`),
  `conflict` (upstream change overlaps local edits — merge, keep repo customizations),
  `adapted` (local edits only — **no action**, never revert to stock; finalize blesses them).

## Step 2 — Update `.har/` files

Prefer targeted edits over full rewrites. Key files to review:

### `.har/README.md` (required)
Keep this accurate — it is the harness index. Update whenever scripts, stages, or workflow change.

### `.har/harness.env`, `stages.json`, `ecosystem.agent.template.cjs`, `README.md`
Align commands and instructions with the current stack. Verify steps must use toolchain paths from `.env.agent.<id>` (`PYTHON_BIN`, `NPM_BIN`, `XCODEBUILD_BIN`, …) — never hardcoded venv or interpreter paths. `NPM_BIN` may be bun, pnpm, or yarn, so Node steps must use `${NPM_BIN:-npm} run <script>` and avoid npm-only flags such as `--prefix`. Replace stock ecosystem conventions that do not match the repository; do not leave npm/pytest/go/cargo/maven/gradle examples in place by accident.

Re-read CI for the test environment and mirror it on the test and lint stages: time zone (`TZ`, often `UTC`), locale (`LANG`, `LC_ALL`), and variables the job sets or unsets. Put them in the stage `env` object in `.har/stages.json` so a slot does not inherit the developer's machine. A suite that formats dates or crosses midnight fails when the host zone differs from CI. When CI sets nothing special, say so in `.har/README.md`.

### `.har/env.template`, `docker-compose.agent.yml`
Update only if infra changed.

### Readiness vs liveness regression check
Do not treat a passing health check as proof that the harness is still usable.
When maintaining an existing harness, re-check the layers that apply:

1. **Infra ready** — shared services and template data stores still match the app.
2. **Slot data ready** — every per-slot data store is created or cloned, not only
   the primary database.
3. **Process ready** — app processes are online and `HARNESS_HEALTH_CHECK_PATH`
   passes.
4. **Agent usable** — documented credentials/workflows still work, required
   default data exists, UI/API smoke is not blocked by asset/dev-server issues,
   and any skipped full-dev setup has a minimal substitute or clear limitation.

Look specifically for drift introduced since the last adaptation:

- A seed command was removed or made schema-only without a minimal bootstrap.
- A new database, schema, queue, object store, search index, or other per-slot
  dependency was added but launch only provisions the original primary store.
- Config generation writes plausible top-level keys while the app reads nested
  defaults from another file.
- The dev server mode is fine for humans but blocks browser automation or agents
  with overlays/noisy HMR.
- The verify plan (the `verify` pipeline's gate, or `verificationStages`) became health-only and no longer checks the key workflow
  that makes the slot usable.

Update `.har/README.md` with skipped setup steps, substitutes, credentials,
and the repo-specific definition of "agent usable."

### Custom lifecycle behavior — `.har/hooks/`

Custom launch/verify/teardown needs belong in lifecycle hooks, never in edits
to harness machinery: `.har/hooks/pre-launch.sh`, `post-launch.sh`,
`pre-verify.sh`, `pre-teardown.sh`, `post-teardown.sh`. Hooks receive
`AGENT_ID`, `WORK_DIR`, `ENV_FILE`, `HAR_HARNESS_DIR`, and `HAR_PORT_<NAME>`
(contract `HAR_HOOK_CONTRACT=1`). Failing `pre-*` hooks abort the operation;
`post-*` failures warn unless `HARNESS_HOOK_POST_FAILURE=fail`. Hooks are
user-owned and never drift-checked — if a past adaptation patched machinery
scripts for a lifecycle side effect, move that code into a hook.

### HAR platform upgrades

Platform-shape upgrades are **code, not a checklist**: the har CLI carries a
versioned migration registry keyed on the manifest's `runtimeVersion`.
`har env maintain` detects an old harness shape, writes `.har/MIGRATE-PROMPT.md`,
and `har env maintain --migrate` applies the mechanical steps (delete leftover wrappers, pure-config
`harness.env` with `HARNESS_INFRA_SERVICES` / `HARNESS_INFRA_PORT_LANES`
conversions, machinery removal) with backups under `.har/migrate/backup/`.

If a `.har/MIGRATE-PROMPT.md` exists, **follow it instead of this prompt** and
come back here afterwards. Two standing rules:

- Verification customization lives in `stages.json` / `.har/stages/`.
  Helpers under `.har/stages/` (including `.har/stages/lib/`) are project-owned.
  They are not stale. Do not delete them because they are absent from the template.
- Repo-root agent docs (`AGENTS.md`) follow Step 3 below.

## Step 3 — Refresh repo-root `AGENTS.md`

If harness commands, rules, or workflow changed, update the **HAR / agent environment** section in repo-root `AGENTS.md`:

- Links to `.har/README.md`
- Commands: HAR MCP tools or `har env …`
- Run history (worktree runs record to the main checkout `.har/runs/`)
- Agent rules (ports from `.env.agent.<id>` or `har env agent <id> url`, isolation)
- Project-specific notes

If `AGENTS.md` does not mention HAR yet, add a concise section. If it already has a HAR section, update it minimally — do not replace unrelated content.

Do **not** create `AGENT.md` (singular). If legacy `AGENT.md` exists, merge unique notes into `AGENTS.md` and delete `AGENT.md`. Do not create or edit `CLAUDE.md` — Claude Code reads `AGENTS.md` directly; never add an `@AGENTS.md` import to an existing one.

## Rules

1. Prefer targeted edits through the contract (config / stages / hooks / plugins) — keep working harness behavior where still valid. Project-owned helpers (for example `.har/stages/lib/`) are not stale; do not delete them
2. Always update `.har/README.md` when anything in the harness changes
3. Reuse existing project commands from package.json, Makefile, CI, etc.
4. Replace any remaining TODO placeholders
5. Do not edit `.har/manifest.json` — managed by the har CLI

When finished, summarize what you changed, confirm verification commands still match the repo, and record the adaptation with `har env maintain --finalize --summary "<what changed>"` (updates the manifest checksums).
