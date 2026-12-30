---
title: Plugins
description: Install framework-specific verification bundles that register stages in your harness — shipped with HAR or from path, npm, or git.
---

## Plugins vs stages vs profiles

| Concept | What it is | Command |
|---|---|---|
| **Profile** | Ordered runtime bundles composing a stack scaffold (`default`, `cli`, `ios`) | `har onboard --profile …` |
| **Stage** | Runtime operation in `.har/stages.json` | `har_run_stage`, `har env verify` |
| **Plugin** | Installable bundle that *registers* one or more stages **and adds them to verify** (the `verify` pipeline, or `verificationStages`) | `har env add-plugin …` |
| **Verification pipeline** | Installable *program* — stations plus a cumulative gate. Registers stages but **never** joins `verificationStages` | `har pipeline add …` |

Profiles are defined in `templates/profiles/<id>/profile.manifest.json` as an ordered
list of runtime bundles (shared kernel, PM2, Xcode, profile overlay). Core detects
capabilities from marker files (e.g. `ecosystem.agent.template.cjs` → PM2), not from
the profile name. See [Profiles](/docs/guides/profiles/).

Plugins compile down to generic stage kinds. Agents interact with the stage
registry — never with stack-specific MCP tools like `run_playwright`.

Profiles and plugins share one ledger file (`.har/plugins.json`): init records
`profile` + `bundles`; each `add-plugin` appends to `plugins[]`. They are still
different layers — profiles scaffold the environment; plugins add verification stages.
Verification pipelines keep their own ledger (`.har/lines.json`) for the same reason they
have their own command: installing one must not widen verification.

**Which one do I want?** Ask whether the check should run on every
`har env verify --full`. Yes → a plugin (this guide). No, it gates a *station*
of a program → a [verification pipeline](/docs/guides/verification-pipelines/), installed with
`har pipeline add`. Programs install with `har pipeline add`, not `add-plugin` —
`add-plugin` refuses a pipeline bundle and points you at the right command.

## Discovery and install

```bash
har env add-plugin --list
```

Bundled plugins are **discovered from disk**: every directory under the CLI’s
`templates/plugins/` that contains a valid `template.manifest.json` appears in
`--list`. There is no hardcoded allowlist in core — shipping a new plugin in a HAR
release is add-the-folder and publish.

You can also install from outside the CLI package:

```bash
har env add-plugin playwright                    # bundled id
har env add-plugin ./my-har-plugin               # local path
har env add-plugin @myorg/har-cypress            # npm package
har env add-plugin github:myorg/har-plugin-cypress  # git
```

Resolution order: path → git → bundled id → npm. The target must expose
`template.manifest.json`. Installs are recorded in `.har/plugins.json` (source,
stage ids, timestamp). `har env maintain` uses the ledger when present, otherwise
falls back to matching stage ids in `stages.json`.

Every successful install also writes `.har/ADAPT-PROMPT-<id>.md` — a structured
adaptation prompt for your coding agent (install dependencies with the repo's
real package manager, adapt the scaffolded files, prove the stage green via full
verify) — and offers to copy it to the clipboard, like `har onboard` does.
A `package.json` merge declares dependencies but does **not** install them; the
prompt leads with the install command.

## Detected at onboarding

`har onboard` does not ask which plugins you want. Each plugin says in its own
manifest how to tell that its tool is already in use, and onboarding adds the
plugins that match to the verify pipeline:

```text
Verification tools found in this repository; their stages join the verify pipeline:
  gitleaks    → secrets-scan  (found: .gitleaks.toml)
  playwright  → browser-e2e  (found: playwright.config.ts, @playwright/test in package.json)
Your own config and tests are kept: HAR only adds the stage under .har/.
```

A detected plugin installs only HAR's side: its `.har/` files and its stages.
Your config, tests, `package.json` and CI workflows stay as they are. Plugins the
harness already has are skipped. `--plugins a,b` names the plugins instead (each
with its full scaffold, as `add-plugin` does) and `--no-plugins` adds none.

The rule is the optional `detect` block in `template.manifest.json`. Any match counts:

```json
"detect": {
  "paths": ["playwright.config.ts", "playwright.config.js"],
  "packageDependencies": ["@playwright/test", "playwright"]
}
```

- `paths`: exact files or directories (no globs).
- `packageDependencies`: names in `package.json` (`dependencies`,
  `devDependencies`, `peerDependencies`, `optionalDependencies`).
- `contents`: `{ "path", "pattern" }` pairs, matching when the file's text
  matches the regex (multiline), such as an `.npmrc` that names a registry.

Each rule is checked at the repo root and in every workspace package of a
monorepo: the folders with a `package.json` that match `workspaces` in the root
`package.json` (npm, Yarn, Bun) or `packages` in `pnpm-workspace.yaml`, with `*`,
`**` and `!` exclusions. The reason names the package, such as
`@wdio/cli in apps/web/package.json`.

Detection only reads files; it never runs code. A plugin without `detect` (RocketSim
today) is never added on its own; install it with `har env add-plugin`.

`add-plugin` reads the same rule. When it matches, the plugin's optional starter
config (such as a `sonar-project.properties`) is left out, so it never competes
with the settings the repository already has. Optional CI workflows still follow
`--with-ci`.

## Multi-stage plugins

A plugin manifest may declare `stages: [...]` (preferred) or the legacy single
`stage` + `stageId` pair. All registered stage ids are written to the ledger.

## Bundled plugins

Each plugin HAR ships has a page of its own, listed under **Plugins** in the
sidebar. `har env add-plugin --list` prints the same plugins with what each one
checks. A new bundled plugin brings its page with it
(`docs/src/content/docs/docs/guides/plugins/<id>.md`); no other page lists the
plugins, so adding one never edits a shared file.

## Upgrading installed plugins

`har env maintain` compares **installed plugins** (from `.har/plugins.json` when
present, otherwise registered stage ids in `stages.json`) against the bundled
plugin templates shipped with your HAR version.

When plugin files drift:

1. Run `har env maintain`
2. Review `.har/maintain/plugins/<plugin-id>/` (templates, installed copies, diffs)
3. Merge the diffs into your repo **or** refresh everything with:

```bash
har env add-plugin playwright --force
```

Use `--force` only when you are OK overwriting plugin-owned paths listed in the
plugin manifest (config, stage scripts, scaffold specs, merged `package.json` keys).

## Writing a plugin

A plugin produces evidence, and nothing else. Its stages check the change and
write what they found under `.har/artifacts/<stage>/` in the slot's work dir. HAR
[saves a copy per run](/docs/reference/cli/) in the main checkout. What happens to that
evidence, in a PR, a ticket or a chat, is up to each team. HAR will put
evidence on PRs itself, once, for every plugin.

**A stage may:**

- read the repo, the slot's work dir, git and the slot's env;
- run local tools and the app in the slot (test runners, scanners, a local agent);
- read a tracker or code host to get its inputs (`gh issue view`, `gh pr view`, a ticket URL);
- write under `.har/artifacts/<stage>/` and print its JSON result.

**A stage never:**

- commits, pushes or merges;
- opens, edits or comments on a PR, issue or ticket, or posts to a chat;
- calls a language model API itself. A stage may run a vendor's analysis tool
  that uses one on the vendor's side (the coderabbit plugin runs CodeRabbit's
  CLI), when the stage docs say what the tool sends and what it costs;
- sends data anywhere but HAR's own evidence pipeline (run records, verification
  traces). If a tool it runs talks to its vendor (rule downloads, metrics, as
  Semgrep's `auto` config does), say so in the stage docs and offer a
  `harness.env` setting that avoids it.

Optional CI workflows (`--with-ci`) are the team's own CI, not a stage, and may
report to the vendor when the team sets that up.

**What a plugin may tell the agent.** Three things reach the agent:

| Where | Shown | Use it for |
|---|---|---|
| `nextSteps` | once, after `add-plugin` | one-time setup: install the tool, the first run, where the report lands |
| `sessionNotes` | at every launch | what the agent must do in each session so the stage can produce its evidence |
| stage output (actions, warnings) | each run | what is still missing from the evidence |

All three may only ask for what the stage needs to produce its evidence. For
example, ticket-review needs the agent to write the criteria and its assessment.
None of them may ask for a handoff or publishing step: open a PR, paste into a PR
or ticket, comment, push, commit, complete or tear down.

**Where the rest goes.** Rules about PRs and handoff belong in the team's own
`AGENTS.md`. A plugin's docs may show a pipeline a team can copy, for example:

```markdown
When you open a PR, include .har/artifacts/ticket-review/report.md in its description.
```

HAR's tests check every bundled plugin's `nextSteps`, `sessionNotes` and stage
scripts for publishing wording and commands (`tests/plugin-contract.test.ts`).

**Adding a bundled plugin.** A new plugin only adds files of its own, so two
plugins written at the same time never conflict:

| Path | What it holds |
|---|---|
| `src/templates/plugins/<id>/` | the bundle: `template.manifest.json`, stage scripts, stage docs |
| `tests/fixtures/plugin-samples/<id>/` | the samples below |
| `docs/src/content/docs/docs/guides/plugins/<id>.md` | the plugin's page on this site |

Everything that lists plugins reads the manifests. The `harness.env` keys a
plugin reads go in its manifest's `settings`, and `har env launch` accepts them
from there:

```json
"settings": [
  "HARNESS_ACME_VERSION",
  { "key": "HARNESS_ACME_LEVEL", "values": ["low", "medium", "high"] }
]
```

A key with `values` rejects anything else. HAR's tests apply every bundled plugin
and check that it declares each `HARNESS_*` key its files name
(`tests/plugin-bundles.test.ts`); a behaviour only one plugin has gets its own
test file, such as `tests/nuclei-plugin.test.ts`.

**Proving a bundled plugin works.** Each plugin in `src/templates/plugins/` ships
samples in `tests/fixtures/plugin-samples/<id>/`: a starting repo and a list of
cases, with at least one that passes, one that fails and one where the tool is
missing. The `plugin-ready` verification pipeline installs the plugin into throwaway repos
and runs every case in a real slot, then checks that `har env verify` passes and
fails with it. Run it with `scripts/plugin-ready.sh <id>`; CI runs it for every
plugin a pull request changes, and on the
[plugin template](https://github.com/os-factory/har-plugin) for every CLI change, so a
change that breaks outside plugins fails in HAR's CI first. Details are in `.har/lines/plugin-ready/README.md`.

## Your own checks

Two paths — pick based on whether the check is project-private or reusable.

### Command stages (not plugins)

Project-specific one-liners (`npm test`, domain scripts) do **not** need a
plugin — register a command stage directly in `.har/stages.json`:

```json
{ "id": "unit-tests-fast", "kind": "test", "command": "npm test", "tier": "quick" }
```

See [Stages and artifacts](/docs/guides/stages/) and `.har/STAGES.md`.

### Local plugins

Anything bigger — a script that needs the slot's env, ports, or artifacts —
is a **local plugin**, project-owned under `.har/plugins/<id>/`:

```bash
har plugin create db-integrity
har env add-plugin db-integrity
```

The scaffold is a complete plugin (manifest, stage script, README, optional
`package.fragment.json`), recorded in `.har/plugins.json` with source `local`.
Publishing it later to npm or git requires zero format changes. Full guide:
[Local plugins](/docs/guides/local-plugins/).

### Publish your own plugin

HAR is open source. Anyone can ship a verification plugin without changing HAR core.

**Start from a local plugin** — `har plugin create <id>` scaffolds the exact
publishable format in `.har/plugins/<id>/`; move it to its own repo or package
when ready.

**Or start from the template repository** (the same format, plus an npm package layout,
samples and CI):

- Repository: [os-factory/har-plugin](https://github.com/os-factory/har-plugin) (*Use this template*)
- Agent guide (fit + examples): [AGENTS.md](https://github.com/os-factory/har-plugin/blob/main/AGENTS.md)
- Authoring guide: [docs/AUTHORING.md](https://github.com/os-factory/har-plugin/blob/main/docs/AUTHORING.md)
- Try the example: `har env add-plugin github:os-factory/har-plugin`

**1. Author a bundle** — a directory with:

- `template.manifest.json` (required) — `id`, `stages` (or legacy `stage` + `stageId`),
  each with a `tier` (`quick` or `full`), `verificationStages`, `files`, `nextSteps`,
  `docsPath`; `settings` for every `HARNESS_*` key the plugin reads
  ([see above](#writing-a-plugin)); optional `detect` so
  onboarding adds it where the tool is already used ([see above](#detected-at-onboarding));
  optional `sessionNotes`: short instructions HAR shows the agent at every `har env launch`
  (CLI output and the MCP launch result), for workflow the agent must follow
  during the session (`<slot>` becomes the launched slot's id)
- Stage script(s) under `.har/stages/`
- Optional: `package.fragment.json`, CI workflow, smoke fixtures, adaptation guide

In the template, rename the example `id` / stage, implement the script and run
`npm run check-manifest`. Then run the gate every bundled plugin passes, from a HAR
checkout: `scripts/plugin-ready.sh --path /path/to/your-plugin` installs it into
throwaway repos built from its `samples/` and runs every case in a real slot. The
template's CI does this on every push. You can also copy an existing bundled plugin under HAR’s
`src/templates/plugins/` (e.g. Gitleaks or Bandit). Manifests prefer `stages: [...]`
for one or more stages.

**Settings of a plugin outside HAR.** `har env launch` accepts a plugin's `settings`
from the manifests it can read: bundled plugins, local plugins in `.har/plugins/<id>/`,
and the copy `add-plugin` records in `.har/plugins.json` for a path, npm or git
install. When a new version of such a plugin adds a setting, reinstall it with
`har env add-plugin <spec> --force`. A plugin that declares `settings` needs a HAR
release with them ([#780](https://github.com/os-factory/har/issues/780)): an older HAR installs it but rejects its keys in
`harness.env`.

**2. Distribute**

| Channel | How users install |
|---|---|
| Upstream HAR | PR into `src/templates/plugins/<id>/` — after release it appears in `add-plugin --list` |
| Local path | `har env add-plugin ./path/to/plugin` |
| npm | Publish a package whose root has `template.manifest.json` → `har env add-plugin @org/har-…` |
| Git | `har env add-plugin github:org/har-plugin-…` |

**3. Consumers** still only run stages — `har env verify --full`, MCP `har_run_stage` —
never a stack-specific tool API.

There is no separate remote app-store yet: discovery is **bundled with the CLI** or an
**explicit** path / npm / git spec. `har env add-plugin --list` shows the shipped
plugins; community packages install the same way once published.

## Deprecated alias

`har env add-stage playwright` (and `rocketsim`) still works for one release as an
alias of `har env add-plugin`, and prints a deprecation warning. Prefer
`add-plugin` for new docs and skills.
