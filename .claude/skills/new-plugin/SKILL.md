---
name: new-plugin
description: Factory line for adding a new HAR verification plugin (like playwright or rocketsim) for any framework — research the framework docs, build the template under src/templates/plugins/ with its docs page and samples, validate on a real repository, and open a PR. Use when asked to add/create a plugin, plugin template, or framework integration (e.g. "add a Cypress plugin", "support Maestro", "new plugin for vitest browser mode").
---

# New HAR plugin factory line

> **Instance of the [factory-line](../factory-line/SKILL.md) template.**
> Program data: [`new-plugin.line.json`](../factory-line/examples/new-plugin.line.json).
> Stations here are sequential phases, not GitHub issues. The product is a
> plugin, not a runtime migration — that is why this line exists as a second
> instance.

Ship a new verification plugin `<id>` for framework `<framework>` end-to-end:
research → template → registration → samples + plugin-ready line → real-repo validation → PR.

A plugin is an installable bundle under `src/templates/plugins/<id>/` applied by
`har env add-plugin <id>`. It registers **generic stage kinds** (`test`, `verify`,
`custom`, …) in the target repo's `.har/stages.json`. Philosophy (AGENTS.md):
*plugins install stages; agents only talk to the stage registry.* Never add
stack-specific MCP tools or core stages.

**A plugin only produces evidence.** Full rules: [Writing a plugin](../../../docs/src/content/docs/docs/guides/plugins.md#writing-a-plugin).
In short:

- Stages read (repo, git, slot env, tracker or `gh` to get inputs), run local
  tools, and write under `.har/artifacts/<stage-id>/`. Nothing more.
- A stage never commits, pushes, opens, edits or comments on a PR or ticket,
  calls a model API itself, or sends data outside HAR's evidence pipeline. A
  vendor analysis tool the stage runs (SonarCloud scanner, CodeRabbit CLI) may
  talk to its vendor when the stage docs say what it sends.
- `nextSteps` (shown once, after install) is one-time setup. `sessionNotes`
  (shown at every launch) and the stage's printed actions may only ask for
  what the stage needs to produce its evidence.
- None of them asks for a handoff or publishing step: open a PR, paste into a
  PR or ticket, comment, push, commit, complete. That belongs in each team's
  own `AGENTS.md`. Your stage docs may show an example line a team can copy.
- `tests/plugin-contract.test.ts` checks this for every bundled plugin.

Reference implementations: `src/templates/plugins/playwright/` (web e2e, package.json
merge, CI workflow) and `src/templates/plugins/rocketsim/` (external-tool flows,
no package merge). Pick whichever is closer to `<framework>` as your baseline.

## Phase 0 — Inputs

Establish before doing anything (ask the user only if not inferable):

- **Plugin id** — short lowercase slug (`cypress`, `maestro`, `k6`).
- **Framework** — what it tests and on which stack (web, iOS, API, load…).
- **Stage id** — what the stage does, not the brand (`browser-e2e`, `mobile-flows`,
  `load-test`). Brand goes in the description and docs filename.
- **Validation repo** — a real repository that uses `<framework>` to prove the plugin
  works (Phase 5). An existing example/OSS repo, or a minimal app you scaffold.

## Phase 1 — Research the framework

Do this **before** writing any template file. Use WebSearch/WebFetch on the
framework's official docs and answer:

1. **Headless CLI invocation** — exact command to run tests non-interactively in CI
   (e.g. `npx cypress run`, `maestro test flows/`). Flags for reporter/output dir.
2. **Config file** — name, format, and the minimal config needed; how to inject
   `BASE_URL`/ports via env vars (HAR slots compute ports per agent id).
3. **Artifacts** — where reports/screenshots/videos land and how to redirect them
   into `.har/artifacts/<stage-id>/`.
4. **Install** — npm devDependencies (+ current stable version) or external binary
   (then document a doctor/preflight check instead of a package merge).
5. **CI recipe** — official GitHub Actions setup, for the optional workflow file.
6. **Exit codes** — how failure is signaled so the stage script can pass it through.

Also read both existing plugins in full (`template.manifest.json`, stage script,
stage `.md` doc, README) — copy their structure, don't reinvent.

## Phase 2 — Launch a HAR session

This repo dogfoods HAR. Follow `.har/README.md`: launch first, edit only under the
session work dir, verify before done.

```bash
har env launch 1        # profile cli (.har/ at repo root owns src/, tests/, docs/)
```

Bind `--work-id/--work-source/--work-url/--work-title` if the task names a ticket.

## Phase 3 — Build the template

Create `src/templates/plugins/<id>/` containing:

### 3a. `template.manifest.json` (required — validated by `PluginManifestSchema` in `src/harness/plugins.ts`)

Fields: `id`, `stageId`, `verificationStages` (existing stage ids + the new one —
copy the profile's defaults, e.g. `typecheck`/`unit-tests`/`lint` + `<stage-id>`),
`stage` (a full `HarnessStageSchema` object: `id`, `kind` (usually `"test"`),
`description`, `script: "stages/<stage-id>.sh"`, `requiresAgentId: true`,
`artifacts`), `files` (src→dest copies; stage script gets `"executable": true`),
optional `optionalFiles` (CI workflow with `"skipFlag": "skipCi"`), optional
`merge: { "package.json": "package.fragment.json" }`, `nextSteps` (install →
launch → run stage → view artifacts), `docsPath` (`.har/stages/<STAGE>.md`), and
`detect` (`paths` and/or `packageDependencies` that show the tool is already in use, so
`har onboard` adds the plugin on its own; keep every file the stage needs under `.har/`,
since a detected install writes only those).

### 3b. `.har/stages/<stage-id>.sh` (required)

Model it on a recent plugin: `hadolint/.har/stages/dockerfile-lint.sh` (a tool on
files) or `zap/.har/stages/dast.sh` (a tool against the running slot app). Hard
conventions (unit-tested, and checked by the plugin-ready line):

- `#!/usr/bin/env bash` + `set -euo pipefail`; JSON result to stdout, progress to stderr.
- The runner exports `WORK_DIR`, `ENV_FILE`, `AGENT_ID` and `HAR_HARNESS_DIR`, with
  `harness.env` and the slot env file already sourced. Don't source `agent-slot.sh`.
- Read the slot's ports from its env (`FE_PORT`, `API_PORT`) rather than computing them.
- Write all artifacts under `.har/artifacts/<stage-id>/` (main repo root, not worktree).
- **Timing: use `$(now_ms)`; never `date +%s%3N`** (GNU-only).
- **No `mapfile`/`readarray`** (absent in macOS bash 3.2); use `while read` loops.
- Capture the framework's exit code with `set +e … set -e` and propagate it.

### 3c. Docs + scaffold

- `.har/stages/<STAGE>.md` — agent-facing authoring/adaptation guide (what to adapt
  per repo, env vars, artifact layout). This is `docsPath`.
- Minimal working example tests/flows/config the framework actually runs
  (playwright ships smoke specs; rocketsim ships `flows/example-smoke.sh`).
- `README.md` for humans.
- If npm-based: `package.fragment.json` with `scripts` + pinned `devDependencies`.
- Optional `.github/workflows/<id>.yml` from the official CI recipe.

## Phase 4 — Add the plugin's own files (checklist)

A plugin adds only files of its own (#780): two plugins written at the same time
never conflict, so never edit a shared list to register one. Tests, docs drift,
onboarding and `harness.env` validation all read the manifests.

| Where | What |
|---|---|
| `src/templates/plugins/<id>/` | Bundle with valid `template.manifest.json`, **discovered automatically** after `npm run build` |
| `template.manifest.json` → `settings` | Every `HARNESS_*` key the plugin reads, e.g. `"HARNESS_<ID>_SEVERITY"`, or `{ "key": "HARNESS_<ID>_MODE", "values": ["a", "b"] }` for fixed values. `har env launch` accepts them from here; never edit `packages/schemas/src/harness-env.ts` for a plugin |
| `docs/src/content/docs/docs/guides/plugins/<id>.md` | The plugin's page (frontmatter `title` + `description`): install command, what it adds, settings, adaptation notes. It joins the sidebar on its own |
| `tests/fixtures/plugin-samples/<id>/` | Samples for the plugin-ready line (Phase 5) |
| `tests/<id>-plugin.test.ts` | Only for behaviour no other plugin has (see `tests/nuclei-plugin.test.ts`). `tests/plugin-bundles.test.ts` already applies every bundle and checks its files, stages, tiers, ledger entry and `settings` |
| `src/harness/adaptation-prompt.ts` | Optional: mention the plugin if it's the natural fit for a profile (like rocketsim ↔ ios) |

Then run the suites that cover every bundle: `npx jest tests/plugin-bundles.test.ts
tests/plugin-contract.test.ts tests/verify-shell-timing.test.ts` and
`node docs/check-drift.mjs`.

## Phase 5 — Validate with the plugin-ready line, then on a real repository

**Samples and the plugin-ready line (required).** Add
`tests/fixtures/plugin-samples/<id>/`: a `fixture/` starting repo and a
`sample.json` with at least one `pass`, one `fail` and one `tool-missing` case,
each asserting the reason in the output. Format and station details:
[`.har/lines/plugin-ready/README.md`](../../../.har/lines/plugin-ready/README.md).

```bash
npm run build
scripts/plugin-ready.sh <id>      # S1 static, S2 install, S3 behaviour, S4 verify
```

All four stations must pass; CI runs the same line for every plugin a PR changes.
Then break the stage on purpose (for example report `pass` where it should fail),
check that S3 fails, and restore it.

**Local (fixture), by hand when debugging:**

```bash
npm run build   # templates are copied to dist/ — required before add-plugin sees it
har env verify 1                              # typecheck + unit tests
mkdir -p <scratchpad>/fixture && cd <scratchpad>/fixture
git init -q && npm init -y                    # if the plugin merges package.json
node <repo>/dist/index.js env init --profile default --yes
node <repo>/dist/index.js env add-plugin <id>
cat .har/stages.json                          # stage + verificationStages present
bash -n .har/stages/<stage-id>.sh             # syntax check
```

**Real repo (required — the plugin must be proven to work):**

1. Clone/scaffold the validation repo from Phase 0 into the scratchpad — a repo
   that genuinely uses `<framework>` (e.g. the framework's official example app).
2. `har env init` there (pick the right profile), then `har env add-plugin <id>`.
3. Follow the manifest's own `nextSteps` verbatim: install deps, `har env launch 1`,
   run `./.har/stages/<stage-id>.sh 1`.
4. The stage must **pass** and populate `.har/artifacts/<stage-id>/`. If external
   hardware/tooling is unavailable (e.g. iOS simulator on Linux), validate as far as
   the environment allows and state exactly what was and wasn't executed — never
   claim it works untested.
5. Fold every adaptation you needed back into the template or the `<STAGE>.md`
   adaptation guide, rebuild, and re-run until `nextSteps` succeed as written.

## Phase 6 — Verify and hand off

```bash
har env verify 1 --full     # typecheck + unit tests + lint + build — required
```

Then present a session handoff (per `.har/README.md`) and **wait for approval** —
never run `complete`, push, or open a PR autonomously. On approval:

- Branch `feat/plugin-<id>`, commit/PR title `feat: add <framework> plugin` (this
  releases a minor — intended for a new plugin).
- PR body: what the plugin installs, the registration checklist, and **validation
  evidence** — the plugin-ready result, the real repo used, and anything not
  executable in this environment.
- `har env complete 1` after the PR is up.
