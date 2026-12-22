# HAR Stages — authoring guide

Stages are the harness's single vocabulary for runnable checks and lifecycle
actions. Everything — shipped plugins (`playwright`, `cypress`, `rocketsim`, `gitleaks`, `hadolint`, `shellcheck`, `trivy`, `osv-scanner`, `semgrep`, `codeql`, `sonarcloud`, `wiz`, `snyk`, `gosec`, `knip`, `cloudsmith`, `zap`, `zizmor`, `nuclei`, `bandit`, `brakeman`, `opengrep`, `checkov`, `grype`, `trufflehog`, `actionlint`, `axe`, `lighthouse`, `ticket-review`, `coderabbit`), your
project's test/lint commands, bespoke validation scripts — registers in
`.har/stages.json` with the same schema, and agents interact with stages only
through that registry (CLI `har env verify`, MCP `har_run_stage` /
`har_run_verification`), never through stack-specific tooling.

Philosophy: *plugins install stages; agents only talk to the stage registry.*

## The registry: `.har/stages.json`

```jsonc
{
  "stages": [
    {
      "id": "browser-e2e",              // stable, shell-friendly slug
      "kind": "test",                   // setup | launch | verify | test | inspect | reset | teardown | custom
      "description": "Playwright E2E",
      "script": "stages/browser-e2e.sh", // relative to .har/ — OR use "command"
      "requiresAgentId": true,           // default true for test/verify/custom kinds
      "artifacts": [{ "path": ".har/artifacts/browser-e2e", "kind": "directory" }]
    },
    {
      "id": "unit-tests-fast",
      "kind": "test",
      "command": "npm test -- --agent {agentId}"   // {agentId} is substituted at run time
    }
  ]
}
```

Optional stage fields: `cwd` (working directory), `env` (extra env vars),
`group`, `acceptsArgs` (extra CLI args the stage accepts, e.g. `["--full"]`),
`timeoutMs` (time limit in ms).

Every stage run is time-limited: its `timeoutMs`, else
`HARNESS_STAGE_TIMEOUT_MS` in `harness.env`, else 30 minutes. Past the limit
HAR kills the stage's whole process tree (SIGTERM, then SIGKILL) and records
the stage as failed with reason `timeout`. Raise `timeoutMs` for a stage that
legitimately runs longer; do not rely on it to end a command that never exits.

## Two ways to define a stage

**Command stages** — the default for simple checks (`npm test`, `swiftlint`,
`make check`). One JSON entry in `.har/stages.json`, zero files:

```json
{ "id": "unit-tests-fast", "kind": "test", "command": "npm test", "tier": "quick" }
```

(add the id to the `verify` line's gate to run it during verify; see
[Verification membership](#verification-membership)).

**Script stages** — for anything that needs the slot's env, ports, or
artifacts. Scaffold a project-owned plugin with a contract-compliant skeleton:

```bash
har plugin create db-integrity --description "Check DB invariants"
har env add-plugin db-integrity
```

then implement the TODO block in `.har/plugins/db-integrity/stages/db-integrity.sh`
and reinstall with `har env add-plugin db-integrity --force`.

## The stage script contract

Every script under `.har/stages/` must:

1. Assume the 1.0 stage surface: the runner exports `WORK_DIR`, `ENV_FILE`,
   `AGENT_ID` and `HAR_HARNESS_DIR`, with `harness.env` and the slot env file
   already sourced. Never source `agent-slot.sh` — it is retired in 1.0.
2. Take the agent slot id as `$1`, falling back to the exported `AGENT_ID`
   (`AGENT_ID="${1:-${AGENT_ID:?...}}"`); extra args may follow.
3. Guard the runner contract with `${ENV_FILE:?...}` / `${WORK_DIR:?...}`
   (pointing at `har env launch <id>`) and run checks from `$WORK_DIR`.
4. Write artifacts (reports, screenshots, logs) under `.har/artifacts/<id>/`.
5. Print **only** the normalized JSON result object on stdout
   (`status`, `stageId`, `agent_id`, `total_ms`, …); log progress to stderr.
6. Exit with the real status code (0 = pass).

The scaffolded skeleton implements all of this — replace its TODO block.

## Verification membership

What verify runs is the `verify` factory line, in `.har/lines/verify/line.json`:
its gate lists stage ids, each from the station it starts at.

```json
{
  "id": "verify",
  "stations": [{ "id": "quick", "title": "Quick checks" }, { "id": "full", "title": "Full verification" }],
  "gate": {
    "cumulative": true,
    "stages": [
      { "id": "typecheck", "fromStation": "quick" },
      { "id": "unit-tests", "fromStation": "full" },
      { "id": "browser-e2e", "fromStation": "full" }
    ]
  }
}
```

To run a stage during verify, add its id to that gate. Every id must resolve to
a registered stage of kind `test` or `custom`, and the gate order is the
execution order. Plain `har env verify <id>` runs the gate up to `quick`;
`--full` runs it up to `full`, then every other required line. `har env
add-plugin` adds a plugin's stages to the line for you. The stage definitions
stay in `stages.json`. The ecosystem defaults (`typecheck`, `unit-tests`,
`lint`, `readiness`, and `api-health` on web profiles) are ordinary registered
stages, written at init from `HARNESS_ECOSYSTEM`.

Do not add a `verificationStages` list to `stages.json`: that is how
repositories onboarded before the `verify` line said what verify runs, and a
list overrides the line. Such a repository moves to the line with
`har env maintain`.

## Commit gate

The registry also holds the optional `commitGate` config (installed via
`har hooks install`): `{ "commitGate": { "mode": "block" | "warn", "scope":
"worktrees" | "all" } }` controls whether unverified change batches may be
committed.

## Shipped plugins

`har env add-plugin --list` shows available plugins; `har env add-plugin
playwright` (web), `har env add-plugin rocketsim` (iOS),
`har env add-plugin gitleaks` (secrets scanning, any
stack), or `har env add-plugin hadolint` (Dockerfile lint, any stack),
or `har env add-plugin shellcheck` (shell script lint, any stack),
or `har env add-plugin trivy` (dependency + IaC security scan, any stack),
or `har env add-plugin osv-scanner` (dependency vulnerability scan against OSV, any stack),
or `har env add-plugin semgrep` (SAST, any stack),
or `har env add-plugin codeql` (CodeQL code scanning, any stack CodeQL supports),
or `har env add-plugin sonarcloud` (SonarQube Cloud quality gate, any stack),
or `har env add-plugin wiz` (Wiz CLI scan against the team's Wiz policies, any stack),
or `har env add-plugin snyk` (Snyk Open Source, Code and IaC scans, any stack),
or `har env add-plugin gosec` (Go security scan),
or `har env add-plugin knip` (Knip unused files, exports and dependencies, JavaScript and TypeScript),
or `har env add-plugin cloudsmith` (npm packages against the team's Cloudsmith policies),
or `har env add-plugin zap` (OWASP ZAP passive scan of the running app),
or `har env add-plugin zizmor` (GitHub Actions workflow security, any stack),
or `har env add-plugin nuclei` (Nuclei template scan of the running app),
or `har env add-plugin bandit` (Python security lint),
or `har env add-plugin brakeman` (Rails security scan),
or `har env add-plugin opengrep` (code scan with the repo's OpenGrep rules, any stack),
or `har env add-plugin checkov` (infrastructure-as-code misconfiguration scan, any stack),
or `har env add-plugin grype` (dependency vulnerability scan, any stack),
or `har env add-plugin trufflehog` (secrets scanning with optional live verification, any stack),
or `har env add-plugin actionlint` (GitHub Actions workflow check, any stack),
or `har env add-plugin axe` (axe-core accessibility scan of the running app),
or `har env add-plugin lighthouse` (Lighthouse CI audit of the running app with the repo's lighthouserc),
or `har env add-plugin cypress` (browser e2e),
or `har env add-plugin ticket-review` (checks the change against its ticket's acceptance criteria, any stack),
or `har env add-plugin qodo` (Qodo local review of the slot diff, any stack)
or `har env add-plugin coderabbit` (CodeRabbit CLI review of the slot's diff, any stack)
installs one. A
plugin is just packaging: it copies files, merges `package.json` fragments,
and registers stages through the exact same registry as everything else.
Project-owned plugins live in `.har/plugins/<id>/` (`har plugin create <id>`)
and install from any of four sources — bundled, local, npm, or git — with the
same format.
