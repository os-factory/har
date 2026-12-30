# ADR 0006: HAR 3.0 has six words to learn, and one command writes proofs

- Status: Proposed
- Date: 2026-12-30
- Defines: [the glossary](../../spec/glossary.md)
- For users: [Where HAR is going](https://harproject.dev/docs/project/where-har-is-going/)
- Builds on: [ADR 0002](0002-shim-runtime.md) (the runtime lives in the package)

## Context

HAR works, but it is hard to explain. A new user meets slots, environments, stages,
kinds, tiers, lines, stations, validations and profiles before their first
commit. Three problems come up again and again:

- **One thing, several names.** A slot is also an environment, an agent id and a work
  dir. A validation is also an attestation and a proof.
- **One name, several things.** A stage can be a test or the operation that starts the
  app.
- **One command, two meanings.** `har env verify` gives feedback; the same command with
  `--full` decides whether you can commit.

HAR 3.0 has one goal: a new user understands how it works, and what each concept is,
without help. People already use HAR, so they must be able to follow without anything
breaking.

Three groups must recognize themselves in the same words:

| Who | Wants | The words that matter most |
|---|---|---|
| Solo founder | Ship faster, with several agents working at once | Workspace, check |
| Small startup | Merge safe changes with less review, and pay less for CI | Pipeline, proof |
| Large company | The same rules on every repository, security checks on code written by AI, signed proofs | Policy, proof, trust level |

One model serves all three. A larger team adds words; it does not learn different ones.

## Decision

### 1. A closed list of words, learned in order

The [glossary](../../spec/glossary.md) is the full list. Six words come first: harness,
work unit, workspace, check, pipeline, proof. The rest appear when a user needs them. A new
word needs an ADR.

### 2. `har run` tries, `har verify` proves

| Command | Runs | Writes a proof |
|---|---|---|
| `har run <name…>` | The checks or pipelines you name | Never |
| `har verify` | Every required pipeline, on one version of the code | One per pipeline that passes |

`har verify` takes no check or pipeline name. The commit gate reads proofs only, so
`har run` can never satisfy it. Results from several runs never add up to a proof.

A check and a pipeline cannot share a name in one harness.

### 3. Most changes are new names

| 2.x | 3.0 | What changes besides the name |
|---|---|---|
| Harness | Harness | Nothing |
| Work unit | Work unit | Nothing |
| Slot, environment, agent id | Workspace | HAR picks the number; you no longer pass it |
| Stage that tests something | Check | Nothing |
| Stage that starts something | Service | It starts when asked for, not at every launch |
| Verify line, factory line | Pipeline | No stations and no quick or full levels. A shorter list is its own pipeline |
| Validation, attestation | Proof | One for each required pipeline |
| Profile | Template | Chosen from what the repository contains, not from three names |
| Agent telemetry | Trajectory | Nothing |

### 4. Launching a workspace starts no service

`har launch` creates the workspace and installs dependencies. `har start` starts
services. A check that needs a service says so, and HAR starts it for that check. A
check is never skipped because a service is off.

A repository or a user can choose to start services at launch. Harnesses that exist today
keep doing so.

### 5. A check that does not say what it needs is treated as needing the app

Existing browser tests then get a running app instead of a confusing failure.

### 6. A template is a starting point, not a dependency

It is copied once and then belongs to the repository. Rules for a whole organization go
in a policy, not in a template.

### 7. Old names work through 3.x

Every old command, MCP tool, file and variable keeps its behavior until 4.0. The one
exception is Mission Control, removed in 3.0 after a notice of at least 30 days. No old
command changes meaning: `har env verify` without `--full` stays the quick run.

## Consequences

- A user of 2.x learns new words. Each glossary entry gives the old one.
- 3.x carries two names for many things. The code pays for that until 4.0.
- `har verify` is slower than the 2.x quick run people may expect. Its output must name
  `har run` as the way to get quick feedback.
- "Pipeline" can be confused with CI. The docs say once that a HAR pipeline runs on your
  machine.
- Factory Commits keeps its own words in proofs and records.

## Alternatives considered

- **Keep "stage" and narrow its meaning.** Costs less, because the word is in the CLI,
  the proofs and every plugin. Rejected: new users would still find it in 2.x material
  with its wider meaning.
- **Rename "work unit" to "task".** Shorter, but "work unit" is the term in Factory
  Commits, in trailers and in `--work-id`, and "task" already means other things in agent
  tools. Kept for now; it can be reopened.
- **`har verify <check>` for feedback.** Rejected: the same command would write a proof or
  not depending on its arguments.
- **Start the app at launch, with `--no-app` to skip it.** Rejected as the default for new
  harnesses: a lot of work never needs the app. The choice stays available.
- **Templates that keep receiving updates and extend one another.** Rejected for 3.0: a
  user would need to know which parts of the harness are theirs.

## Not decided here

- Whether the files in `.har/` change format.
- Machine-wide workspace numbers, and ports for repositories with several apps.
- Signed proofs, and trust levels above `self-reported`. They need checks to run where the
  agent cannot change the result. The model leaves room for them: proofs already carry a
  trust level.
- Approving pull requests from a proof.
- How an organization sets a policy, and from when it applies.

## How we know it worked

Two people new to HAR read "HAR in one minute" and the six first entries, then explain
each word and say which command lets them commit. If either cannot, we change the words
before writing code.
