---
title: Stages and artifacts
description: Expose project-specific operations through HAR's generic stage contract.
---

## Define a stage

Stages are registered in `.har/stages.json`:

```jsonc
{
  "id": "migration-check",
  "kind": "test",
  "description": "Apply migrations to an empty database",
  "script": "stages/migration-check.sh",
  "requiresAgentId": true,
  "group": "database",
  "acceptsArgs": ["--from"],
  "artifacts": [
    {
      "path": ".har/artifacts/migration-check",
      "kind": "report",
      "description": "Migration report"
    }
  ]
}
```

A stage has an `id`, `kind`, and either `script` (relative to `.har/`) or `command`.
Other fields are `description`, `cwd`, `env`, `resultPath`, `requiresAgentId`,
`group`, `acceptsArgs`, `tier`, `timeoutMs`, `reuse`, and `artifacts`. `{agentId}` is expanded in
commands at execution. `tier` (`"quick"` or `"full"`, default `"full"`) controls
whether a verification stage runs on every `har env verify` or only on `--full`.

`"reuse": false` marks a stage that reads input from outside the repository's
files: a ticket, a server's analysis, any remote service. A pipeline gate does not
repeat a line that already passed on the same files, but that pass says nothing
about input that may have changed since, so a line that needs such a stage always
runs. The ticket-review, sonarcloud and coderabbit plugins set it; `har env maintain` adds it to
those plugins' stages when they were installed before it existed.

## Stage time limit

Every stage run has a time limit, so one command that never exits (a test
runner kept alive by open handles, a server started in the foreground) cannot
hang `har env verify`, `har pipeline gate` or `har env run-stage`. The limit is the
stage's `timeoutMs` (a positive number of milliseconds), else
`HARNESS_STAGE_TIMEOUT_MS` in `.har/harness.env`, else 30 minutes:

```json
{ "id": "e2e", "kind": "test", "command": "npm run e2e", "timeoutMs": 3600000 }
```

Past the limit HAR stops the stage's whole process tree — the shell and
everything it started — with `SIGTERM`, then `SIGKILL` 5 seconds later. The
stage fails with reason `timeout` ("timed out after 30m"), the run record is
written, and the rest of the plan follows the usual failure rules: quick verify
stops, `--full` and pipeline gates carry on with the next stage.

Kinds are `setup`, `launch`, `verify`, `test`, `inspect`, `reset`, `teardown`, and
`custom`. Artifact kinds are `file`, `directory`, `log`, `report`, `screenshot`,
`trace`, `video`, and `url`.

## Add a custom stage

For a simple command, register a command stage directly in `.har/stages.json`
(and add its id to the `verify` pipeline's gate, or to `verificationStages` in a
repository that still has that list; see [Verification stages](#verification-stages)):

```json
{ "id": "unit-tests-fast", "kind": "test", "command": "npm test", "tier": "quick" }
```

For a workflow that needs slot environment, ports, or artifacts, scaffold a
project-owned plugin:

```bash
har plugin create db-integrity --description "Check database invariants"
har env add-plugin db-integrity
```

`har plugin create` scaffolds `.har/plugins/db-integrity/` — manifest, a stage
script from HAR's normalized stage contract, and a README — and
`har env add-plugin` installs it exactly like a bundled, npm, or git plugin.
Every generated harness includes the complete authoring guide at
`.har/STAGES.md`.

:::note
`har env add-stage <id> --custom` was removed in 1.0 — custom stages are local
plugins (or plain `stages.json` entries for one-liners).
:::

## Run a stage

MCP-capable agents use the generic stage tool:

```text
har_run_stage({ stageId: "migration-check", agentId: 1 })
```

The MCP tool can select by `stageId` or generic `kind` and can pass an argument
array. The result normalizes status, timing, logs, errors, artifacts, and URLs.

Humans can run the project-owned script directly:

```bash
./.har/stages/migration-check.sh 1
```

## Verification stages

A newly onboarded repository says which stages verify runs with the `verify`
[verification pipeline](/docs/guides/verification-pipelines/), in `.har/lines/verify/line.json`:

```json
{
  "id": "verify",
  "stations": [{ "id": "quick", "title": "Quick checks" }, { "id": "full", "title": "Full verification" }],
  "gate": {
    "cumulative": true,
    "stages": [
      { "id": "typecheck", "fromStation": "quick" },
      { "id": "unit", "fromStation": "full" },
      { "id": "browser-e2e", "fromStation": "full" }
    ]
  }
}
```

`har env verify <id>` runs the gate up to `quick`. `--full` runs it up to
`full` (which includes `quick`), then every other required line. Every gate id
must resolve to a registered `test` or `custom` stage, and the gate order is
the execution order. Onboarding requires the pipeline up to `full`, so the commit
gate needs it green on the exact change. `har env add-plugin` adds a plugin's
stages to the line. The stages themselves stay in `stages.json`.

Repositories onboarded before the `verify` pipeline existed list the stages in `stages.json` instead,
until `har env maintain` moves the list to the `verify` pipeline
([Moving to the verify pipeline](/docs/guides/upgrading/#moving-to-the-verify-pipeline)):

```json
{
  "verificationStages": ["typecheck", "unit", "browser-e2e"]
}
```

`verificationStages` is the pipeline: every id must resolve to a registered
`test` or `custom` stage, and the list order is the execution order. Quick
verification (`har env verify <id>`) runs the stages marked `tier: "quick"`;
`--full` runs the whole list. The ecosystem defaults (`typecheck`, `unit-tests`,
`lint`, `readiness`, and `api-health` on web profiles) are ordinary registered
stages written at init from `HARNESS_ECOSYSTEM` — there are no inline steps.
Unresolvable ids are reported by validation and skipped with a warning at run
time. Lifecycle and `verify` stages are never nested into verification. Mission
Control uses the same list to render the expected pipeline.

## Install plugins

Framework integrations (Playwright, Cypress, RocketSim, Gitleaks, Hadolint, ShellCheck, Trivy, OSV-Scanner, Semgrep, CodeQL, SonarQube Cloud, Wiz, Snyk, gosec, Knip, Cloudsmith, OWASP ZAP, zizmor, Nuclei, Bandit, Brakeman, OpenGrep, Checkov, Grype, TruffleHog, actionlint, axe, Lighthouse CI, ticket review, Qodo, CodeRabbit, …)
ship as **plugins**. They install files and register stages — agents still only
talk to the stage registry.

```bash
har env add-plugin --list
har env add-plugin playwright
har env add-plugin cypress
har env add-plugin rocketsim
har env add-plugin gitleaks
har env add-plugin hadolint
har env add-plugin shellcheck
har env add-plugin trivy
har env add-plugin osv-scanner
har env add-plugin semgrep
har env add-plugin codeql
har env add-plugin sonarcloud
har env add-plugin wiz
har env add-plugin snyk
har env add-plugin gosec
har env add-plugin knip
har env add-plugin cloudsmith
har env add-plugin zap
har env add-plugin zizmor
har env add-plugin nuclei
har env add-plugin bandit
har env add-plugin brakeman
har env add-plugin opengrep
har env add-plugin checkov
har env add-plugin grype
har env add-plugin trufflehog
har env add-plugin actionlint
har env add-plugin axe
har env add-plugin lighthouse
har env add-plugin ticket-review
har env add-plugin qodo
har env add-plugin coderabbit
```

See [Plugins](/docs/guides/plugins/) for details.

## Custom stages

Do not wait for a HAR-specific integration. Add shell scripts for domain workflows
such as:

- migration compatibility;
- contract or integration tests;
- accessibility checks;
- visual regression;
- load smoke tests;
- fixture reset;
- log collection.

Keeping the core generic makes those workflows usable from the CLI, MCP, CI, and
Mission Control without adding stack-specific APIs.
