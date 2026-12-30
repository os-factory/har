# HAR glossary

The words HAR 3.0 uses, and the only ones. From 3.0, the CLI, the MCP tools and the docs
use them with the meaning given here. HAR 2.x still shows the older names, listed under
each word.

- **Why these words:** [ADR 0006](../architecture/decisions/0006-har-3-concepts.md)
- **What they mean for your team:** [Where HAR is going](https://harproject.dev/docs/project/where-har-is-going/)

Examples use the 3.0 commands.

## HAR in one minute

Your repository has a **harness**: a folder that says how to run and check your
project. You give an agent a **work unit**, such as a ticket. The agent launches a
**workspace**, its own copy of the project, so several agents can work without getting in
each other's way.

When the work is ready, HAR runs a **pipeline**: a list of **checks**, such as your
tests and your linter. If they all pass, HAR writes a **proof** that this exact code
passed. The commit gate looks for that proof before it accepts the commit.

Those six words are enough to use HAR. You meet the others when you need them.

## Start here

### Harness
The `.har/` folder in your repository. It says how to run and check your project.
- **Example:** you commit `.har/`, and every teammate and agent works the same way.
- **In 2.x:** harness.

### Work unit
One piece of work you gave an agent, usually a ticket.
- **Example:** "Fix the login timeout", linked to ticket ABC-123.
- **In 2.x:** work unit.

### Workspace
A separate copy of your project for one work unit, with its own branch, ports and database.
- **Example:** workspace 1 fixes the login while workspace 2 adds a page. Both run the
  app at the same time.
- **In 2.x:** slot, agent slot, environment, agent id, work dir.
- **Technically:** a Git worktree with a number.

### Check
One command that passes or fails.
- **Example:** `unit-tests` runs `npm test`.
- **In 2.x:** stage, verification stage.

### Pipeline
A named, ordered list of checks. The one called `verify` decides whether work is ready.
- **Example:** `verify` runs `typecheck`, then `unit-tests`, then `lint`.
- **In 2.x:** factory line, verify line, `verificationStages`. Stations have no
  replacement.

### Proof
The record that one exact version of your code passed one pipeline.
- **Example:** change one line after the proof, and you need a new one.
- **In 2.x:** validation, attestation.
- **Limit:** in 3.0 a proof is written by the machine that ran the checks. It shows what
  HAR ran there. It does not protect against someone who sets out to forge it.

## When you need more

### Run
One execution of checks, in one workspace, on one version of the code.
- **Example:** `har run unit-tests` gives quick feedback and writes no proof. `har verify`
  runs every required pipeline and writes a proof for each one that passes.
- **In 2.x:** run, verification run, factory run.

### Commit gate
The Git hook that looks for the required proofs when you commit. It blocks or warns, as
you choose.
- **Example:** an agent commits before `har verify`, and the gate stops the commit.
- **In 2.x:** commit gate.

### Service
Something that keeps running while you work, such as your app or a database.
- **Example:** `har start` starts the app in your workspace and prints its URL.
- **In 2.x:** setup and launch stages.

### Artifact
A file a check leaves behind, such as a report, a log or a screenshot.
- **Example:** `browser-e2e` leaves a screenshot of each page.
- **In 2.x:** artifact.

### Template
A starting harness for one type of project. It is copied into your repository, and from
then on it is yours to change.
- **Example:** the Python template starts with `pytest` as a check.
- **In 2.x:** profile, boilerplate.

### Plugin
A package that adds a check, a pipeline or a template to your harness.
- **Example:** the Playwright plugin adds a `browser-e2e` check.
- **In 2.x:** plugin, line bundle.

## For teams

### Attempt
One workspace's try at a work unit. A work unit tried twice has two attempts.
- **Example:** you abandon the first attempt and complete the second.
- **In 2.x:** work attempt.

### Trajectory
The record of what an agent did: its steps, tokens and model. It stays on your machine
unless you send it somewhere.
- **Example:** you compare the tokens two agents used on similar work units.
- **In 2.x:** agent telemetry.

### Policy
The pipelines your organization requires or recommends, set in Kerno.
- **Example:** every repository must pass `security` from 1 March. Before that date, HAR
  warns.
- **In 2.x:** no equivalent. A repository can already require pipelines for itself.

### Trust level
How a proof was produced, and so how far to rely on it. HAR 3.0 writes one level:
`self-reported`, which means the agent's own machine produced it.
- **In 2.x:** the `environment.trust` field of a proof.

## Words we no longer use

| Do not write | Write |
|---|---|
| slot, agent slot, environment, agent id | workspace |
| stage | check, or service if it keeps running |
| factory line, line, `verificationStages` | pipeline |
| station, tier, quick or full | the name of a pipeline |
| validation, attestation | proof |
| profile, boilerplate | template |
| agent telemetry | trajectory |

The old names keep working in 3.x. These words may still appear in upgrade guides, the
list of deprecated names, the Factory Commits format and records HAR sends.
