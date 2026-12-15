Adapt the `.har/` harness in this repository so AI coding agents can run the project in isolated development environments.

## Your mission

Explore this repository, then edit files in `.har/` directly to make the harness runnable for this project.

`.har/` is a **configuration surface** — the runtime machinery lives in the HAR
package. CLI and MCP are the only entry points. Never add lifecycle wrappers
or invent new config files; every customization has a sanctioned home:

| Customization | Home |
|---------------|------|
| Settings (app, services, ports, commands) | `harness.env` (schema-validated config) |
| Verification steps | Registered stages in `stages.json` + `.har/stages/` |
| Lifecycle side effects | Hooks in `.har/hooks/` |
| Anything bigger | Plugins (`har env add-plugin`, `har plugin create` for local) |
| Full runtime ownership (rare) | `har env eject` |

## HAR profiles (pick the right one at scaffold)

The scaffold comes from one of four boilerplate profiles — **choose the profile that matches this repository**:

| Profile | Best for | What you get |
|---------|----------|--------------|
| `default` | **SaaS / web apps** (Next.js, Rails, full-stack, etc.) | Docker Compose shared infra, PM2 for primary app, per-slot ports and preview URLs |
| `cli` | **CLI tools, libraries, test-suite repos** (typical SWE-bench) | Git worktree by default, no PM2; optional Docker for databases; run project commands in isolation |
| `ios` | **Mobile iOS / Swift** | xcodebuild + iOS Simulator; scheme/project/simulator in `harness.env` |
| `light` | **Any repo where agents only need static checks and unit tests** (fast demos, many parallel slots) | Git worktree and toolchain only; starts no app and no containers, no Docker needed; quick = typecheck + lint, full = + unit tests |

If you must re-scaffold (destructive): `har env init --force --profile default|cli|ios|light`.

Do **not** disable worktrees, rewrite launch into repo-root-only mode, or pick the wrong profile unless the project truly requires it.

## Profile: {{PROFILE}}

{{PROFILE_HINT}}

## Step 1 — Explore the repository

Read key files to understand the stack and how developers run the project today:

- Root manifests (`package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml`, `Makefile`, etc.)
- Docker / compose files, CI config, README
- Existing test, lint, and build commands

## Step 2 — Adapt `.har/` files

Replace all TODO placeholders. Key files:

### Primary application & shared services (decide this FIRST)

Identify the **primary application** — the ONE app coding agents will modify and run per-slot. Everything else is shared and runs once for all slots:

1. **Primary app** → set `HARNESS_PRIMARY_APP` in `harness.env`; wire ONLY its dev processes into `ecosystem.agent.template.cjs` (a primary app may still need several processes, e.g. api + frontend of the same app).
2. **External dependencies** (database, cache, queue, mail, ...) → keep/add them as services in `docker-compose.agent.yml`, delete the menu entries the project doesn't use, and list the needed ones in `HARNESS_INFRA_SERVICES` (e.g. `"db redis"`). They start once via `har env setup-infra` on fixed ports and serve every slot.
3. **Internal supporting services** (a monolith/monorepo's other services the agent depends on but is not changing) → do NOT start them per-slot. Run them once and shared: as compose services in `docker-compose.agent.yml`, or as PM2 processes in `.har/ecosystem.shared.config.cjs` (processes named `har-shared-<name>`, started automatically by `har env setup-infra` when the file exists). Point the primary app at them through `env.template`.

Simple single-app repos need none of the extra machinery: one primary app, usually one `db` in `HARNESS_INFRA_SERVICES`, no shared ecosystem file.

### `.har/README.md` (required)
Clear index of the harness: what each file does, quick start, architecture, how to maintain. Update when anything in the harness changes.

### `.har/harness.env`
Primary app, ports, `HARNESS_INFRA_SERVICES`, migrate/seed commands, health check path.

**Toolchain provisioning:** set `HARNESS_ECOSYSTEM` (`auto` detects from manifests) and optional `HARNESS_INSTALL_CMD`. Launch provisions the toolchain and writes resolved paths (`PYTHON_BIN`, `NODE_BIN`, `NPM_BIN`, `XCODEBUILD_BIN`, …) into `.env.agent.<id>`. Verify steps **must** use those paths — never hardcode venv or interpreter locations.

### `.har/ecosystem.agent.template.cjs` (default profile only)
PM2 processes for the primary application only, matching how it runs in dev. Skip entirely for the CLI profile.

### Verification stages (`.har/stages.json`)
Verification is data. `.har/stages.json` defines each stage (command or
script, `"tier": "quick" | "full"`), and the `verify` factory line
(`.har/lines/verify/line.json`) lists which stages verify runs, in execution
order: `gate.stages[]`, each with `fromStation: "quick"` (what `har env verify`
runs) or `"full"` (added by `--full`). Every gate id must resolve to a
registered stage. The line is required up to `full`, so the commit gate needs
it green on the exact change. Adapt verification by editing the stage entries
(commands, tiers) and the line's gate (which stages, their order and station),
or by adding stage scripts (see `.har/STAGES.md`). Do not add lifecycle
wrappers: `har env verify` runs the line. (A harness that still has a
`verificationStages` list in `.har/stages.json` runs that list instead.) The scaffolded defaults (`typecheck`, `unit-tests`, `lint`,
`readiness`, plus `api-health` on web profiles) are derived from
`HARNESS_ECOSYSTEM` — a starting point, not the repo's final contract. Replace
conventions that do not match this project. Use toolchain variables from
`.env.agent.<id>` (e.g. `${NPM_BIN:-npm}`, `${PYTHON_BIN:-python3}`,
`${XCODEBUILD_BIN:-xcodebuild}`).

`${NPM_BIN}` may resolve to bun, pnpm, or yarn as well as npm, so keep Node steps
package-manager agnostic: always `${NPM_BIN:-npm} run <script>` (never bare
`${NPM_BIN} test`, which runs bun's own test runner), and never npm-only flags
such as `--prefix` — use a subshell like `(cd docs && ${NPM_BIN:-npm} run build)`.

**Tier contract:**

| Mode | Command | Intent |
|------|---------|--------|
| Quick (default) | `har env verify 1` | Smoke — compile / import / build / health only |
| Full | `har env verify 1 --full` | Stricter — unit tests, lint, readiness, optional browser-e2e |

- **Quick** must stay fast and minimal (syntax, compile, import smoke) — not the full test suite.
- **Full** holds unit tests, lint, and heavier checks; optional Playwright runs on `--full` when installed.
- Reuse real commands from `package.json`, `Makefile`, CI, `pyproject.toml`, etc.
- Remove stock stage commands that do not apply (and their gate entries); keep every gate id resolvable.
- Replace all TODO placeholders in both tiers.

### Match the CI test environment (required)

Read the project's CI config (GitHub Actions, GitLab CI, CircleCI, and the rest) before writing test and lint stages. A slot inherits the developer's machine, and a suite that depends on CI's environment fails there. Copy what those jobs set:

- **Time zone.** CI often sets `TZ=UTC`. Date formatting and tests that cross midnight follow the host zone when the stage does not.
- **Locale.** Copy `LANG` and `LC_ALL` when CI sets them (commonly `C.UTF-8`).
- **Variables CI sets, and variables CI unsets or overrides** so a developer shell cannot leak into the run. An explicit empty value matches a workflow step that clears a variable.

Put them on the stage with `env` in `.har/stages.json`. Stage `env` is merged over the slot environment:

```json
{
  "id": "unit-tests",
  "kind": "test",
  "command": "npm test",
  "tier": "full",
  "env": { "TZ": "UTC", "LANG": "C.UTF-8" }
}
```

A script stage can export the same variables. When CI sets nothing special, say so in `.har/README.md` and leave `env` off.

### Readiness vs liveness (required)
Do not treat a passing health check as adaptation complete. Before finishing,
make the harness explicit about the layers that apply to this repository:

1. **Infra ready** — shared services are running and template data stores exist.
2. **Slot data ready** — every per-slot data store is created or cloned, not only
   the primary database.
3. **Process ready** — the primary app processes are online and
   `HARNESS_HEALTH_CHECK_PATH` passes.
4. **Agent usable** — a real workflow an agent needs is possible: documented
   credentials work, a tenant/org/project exists when the app requires one, the
   UI is not blocked by dev-server overlays, or an authenticated API smoke works.

Compare the harness against the project's full local-dev setup. If the harness
intentionally skips slow or heavy steps (full seed, optional services, asset
mode, background daemons), add the minimum substitute directly in `.har/`
scripts or document why no substitute is needed. In particular:

- If `HARNESS_DB_SEED_CMD` is empty or schema-only, add an idempotent minimal
  bootstrap step for required tenants/users/settings, or document why schema-only
  is enough.
- If the app has multiple databases, schemas, queues, object stores, search
  indexes, or other per-slot state, provision all of them: shared template
  stores via `docker-compose.agent.yml` + config, per-slot state via
  `HARNESS_DB_MIGRATE_CMD` / `HARNESS_DB_SEED_CMD` or a `post-launch.sh` hook.
- If launch generates config, validate the nested keys the app actually reads
  against upstream examples/defaults, not only top-level keys.
- If the dev server can block agents with overlays or noisy HMR failures,
  choose and document an agent-friendly asset mode.
- Put Layer 3 checks in `verify --full`, a project-owned readiness script, or
  documented smoke URLs. Health alone is not sufficient for UI/auth apps.

### Optional Playwright stage
If the user ran `har env add-plugin playwright` (or `@playwright/test` is in package.json):

- Adapt `tests/**` selectors and API paths for this stack
- Ensure `HARNESS_HEALTH_CHECK_PATH` matches the app health route used in API smoke tests
- `verify --full` runs `browser-e2e` automatically when `.har/stages/browser-e2e.sh` exists
- Do not wire Playwright into quick `verify` unless the team wants e2e on every loop

See `.har/stages/PLAYWRIGHT.md` when present.

### Custom lifecycle behavior — `.har/hooks/` (optional)

Need something custom at launch/verify/teardown time (warm a cache, prep test
fixtures, prepare screenshots, clean up external resources)? Do **not** edit
harness machinery — drop an executable script into `.har/hooks/`:

`pre-launch.sh` · `post-launch.sh` · `pre-verify.sh` · `pre-teardown.sh` · `post-teardown.sh`

Hooks receive a stable env contract (`HAR_HOOK_CONTRACT=1`): `AGENT_ID`,
`WORK_DIR`, `ENV_FILE` (once the session has one), `HAR_HARNESS_DIR`, and
`HAR_PORT_<NAME>` for allocated ports. A failing `pre-*` hook aborts the
operation with attribution; `post-*` failures warn by default (set
`HARNESS_HOOK_POST_FAILURE=fail` in `harness.env` to make them fatal). Hooks
are user-owned: never drift-checked; `har env doctor` only validates names and
executability. Use registered stages for verification steps; use hooks for
lifecycle side effects.

### `.har/README.md`
The harness reference agents read: slot environment, readiness / what "agent
usable" means here, definition of done, project commands, architecture.

### `.har/env.template`, `docker-compose.agent.yml`
Adapt as needed for the project's infra (`har env setup-infra` starts
services from these two files plus `HARNESS_INFRA_SERVICES`).

### Port allocation & shared services

Document and configure ports in `.har/harness.env` and `.har/README.md`. Use the bundled template's port-allocation block as the contract — do not hardcode ports in app code or tests.

**Per-slot app ports** (default / PM2 profile only):

| Layer | Scope | Rule | On conflict |
|-------|-------|------|-------------|
| Frontend | Per slot | `HARNESS_FE_BASE_PORT + (AGENT_ID × HARNESS_PORT_STEP)` | Scan `STEP` increments within the slot lane |
| API | Per slot | `HARNESS_API_BASE_PORT + (AGENT_ID × STEP)` | Same scan policy |
| Node debug | Per slot | `HARNESS_DEBUG_BASE_PORT` (default 9200) `+ (AGENT_ID × STEP)` | Same scan policy |

**Shared infra ports** (one per machine, all profiles when the service is in `HARNESS_INFRA_SERVICES`):

Each shared service gets one lane in `HARNESS_INFRA_PORT_LANES`
(`<lane>=<default>:<scan_start>-<scan_end>`): `db`, `minio`, `minio-console`,
`browser`, `mailpit-web`, `mailpit-smtp`. Infra setup tries the default
first and scans the range on conflict.

Onboarding may set an initial `agentSlots.max` in `.har/stages.json`. After you know the real stack cost, **re-tune** that limit for machine capacity (lighter stack → you can raise; heavy Docker/DB → lower). `har env maintain --finalize` syncs legacy `HARNESS_AGENT_SLOT_*` exports in `harness.env`.

**Port / infra checklist:**

- [ ] `.har/harness.env` has `HARNESS_FE_BASE_PORT`, `HARNESS_API_BASE_PORT`, `HARNESS_PORT_STEP` (default profile) or explains why they are absent (CLI/iOS)
- [ ] For each service in `HARNESS_INFRA_SERVICES`, a matching lane exists in `HARNESS_INFRA_PORT_LANES` in `harness.env`
- [ ] `.har/README.md` has a **Port & shared services** section (allocation table, shared vs per-slot, do-not rules)
- [ ] App code and tests read ports from `.env.agent.<id>`, `har env agent <id> url`, or the slot registry — no hardcoded `3000`, `15432`, `3847`, etc.
- [ ] `env.template` and `.har/README.md` show resolved ports via variables, not literals
- [ ] Monorepos with `har control up`: document slot-1 conflict if the app port overlaps (e.g. Mission Control on 3847)

### Git worktree
Launch creates an isolated session worktree at `~/worktrees/<base>-<sha4>-har-agent-<id>-<rand4>` by default (`HARNESS_USE_WORKTREE=true`) and records it in `.har/slots/agent-<id>.json`. Agents should commit from that worktree, not the main checkout.

## Step 3 — Update repo-root `AGENTS.md`

Coding agents discover the harness through two files:

1. **`AGENTS.md`** (repo root) — shared agent instructions (Codex and Claude Code both auto-load this)
2. **`.har/README.md`** — full index of what's in the harness

Do **not** create `AGENT.md` (singular) — that legacy name is obsolete. If `AGENT.md` exists, merge any unique notes into `AGENTS.md` and delete `AGENT.md`.

If **the scaffold already created `AGENTS.md`**, refresh the **HAR / agent environment** section and fill in **Project-specific notes** — do not wipe unrelated content.

If **no `AGENTS.md` exists**, create one at the repo root using this structure:

- Link to `.har/README.md`
- State plainly: **the harness is how you run this project** — to see the app live (manual testing, browser, screenshots), `launch` a slot; never hand-roll docker/dev-server startup, and never work around a failing harness command with ad-hoc setup (fix or report it instead)
- Commands: HAR MCP tools or `har env launch/verify/teardown`
- Rules (no hardcoded ports, use `har env agent <id> …`, do not touch other agents' resources)
- Project-specific notes (stack, credentials, definition of done)

If **`AGENTS.md` already exists** (project-owned), add or update a concise **HAR / agent environment** section — do not replace unrelated content.

Do **not** create or edit `CLAUDE.md` — Claude Code reads `AGENTS.md` directly. Leave an existing one as the project wrote it: never add an `@AGENTS.md` import or paste the harness workflow into it — `AGENTS.md` is the single instruction file.

### Monorepos / multiple harnesses

If this repository contains **more than one project or `.har` harness** (check for `.har/` directories above or below this one):

- Maintain a **"Harnesses in this repo"** table in the ROOT `AGENTS.md` — one row per harness: path, profile, what it runs, launch/verify commands, link to its `.har/README.md`. Lead with "pick the harness that owns the files you are changing."
- Keep a small `AGENTS.md` **inside each project directory** for local discovery, with a back-link to the root index.
- Keep ONE Cursor rule at the repo root (`.cursor/rules/har-workflow.mdc`) listing all harnesses — not one rule per project.

Include a **Run history** subsection:

- Every entry point (`har env …`, MCP) writes the same run records to `.har/runs/YYYY-MM-DD/HH-mm-ss_<stageId>_agent-<id>.json`
- With worktrees, code runs in the worktree but run JSON lives in the main checkout `.har/runs/`
- CLI and MCP are the only entry points — evidence records are identical from either surface

## Step 4 — Adaptation completeness (required)

Before finishing, confirm the harness describes this project truthfully — do
**not** go hunting for machinery to prune (the packaged runtime is
not yours to trim, and wholesale deletion just manufactures drift):

- [ ] No `TODO` placeholders remain anywhere in `.har/`
- [ ] Test and lint stages copy CI's time zone, locale, and any env CI sets or unsets (`env` on the stage), or `.har/README.md` says CI sets none
- [ ] `HARNESS_INFRA_SERVICES` lists exactly the services this project uses, each with a lane in `HARNESS_INFRA_PORT_LANES`
- [ ] All per-slot data stores are provisioned, not just the primary database
- [ ] If full seed/setup is skipped, `.har/` provides a minimal bootstrap or documents why none is needed
- [ ] `.har/README.md` defines what "agent usable" means for this repo (credentials, default data, smoke workflow) and shows only real URLs/ports/commands
- [ ] `.har/README.md` documents port allocation and the shared-service model
- [ ] No hardcoded default ports (`3000`, `15432`, `3847`, …) in app code, tests, or harness docs — use agent env / slot registry

## Rules

1. Customize only through the contract: config in `harness.env`, stages in `stages.json` / `.har/stages/`, hooks in `.har/hooks/`, plugins in `.har/plugins/` — never add lifecycle `.sh` wrappers
2. Always update `.har/README.md` to reflect current harness state
3. Reuse existing project commands from package.json, Makefile, CI, etc.
4. Replace all TODO placeholders
5. Do not edit `.har/manifest.json` — managed by the har CLI

When finished, summarize what you changed, confirm verification commands (`har env verify 1 --full`) are correct for this stack, and record the adaptation with `har env maintain --finalize --summary "<what changed>"`.
