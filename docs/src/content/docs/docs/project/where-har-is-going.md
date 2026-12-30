---
title: Where HAR is going
description: "The ideas behind HAR 3.0, explained for solo founders, small startups and large companies."
---

HAR lets coding agents work on your project in parallel, and shows you that their work was
checked. HAR 3.0 keeps that and makes it easier to understand: fewer words, one name for
each thing, and one command that proves the work is ready.

This page describes a direction. Each section separates what works **today** from what is
**planned**. Planned work has no date here and can change.

## Six words to know

| Word | What it is | Name in 2.x |
| --- | --- | --- |
| **Harness** | The `.har/` folder that says how to run and check your project | Harness |
| **Work unit** | One piece of work you gave an agent, usually a ticket | Work unit |
| **Workspace** | A separate copy of your project for one work unit, with its own branch, ports and database | Slot |
| **Check** | One command that passes or fails, such as your tests | Stage |
| **Pipeline** | A named, ordered list of checks | Verify line, factory line |
| **Proof** | The record that one exact version of your code passed one pipeline | Validation, attestation |

They fit together like this:

<pre class="mermaid">
flowchart LR
  unit["Work unit"] --> workspace["Workspace"]
  workspace --> pipeline["Pipeline of checks"]
  pipeline -->|a check fails| workspace
  pipeline -->|all pass| proof["Proof"]
  proof --> commit["Commit accepted"]
</pre>

The [full glossary](https://github.com/os-factory/har/blob/main/docs/spec/glossary.md) has
every other word, with an example for each.

## What each word does for you

The words are the same for everyone. What you get from them depends on your team.

| Word | Solo founder | Small startup | Large company |
| --- | --- | --- | --- |
| **Harness** | Set up once, and any agent knows how to run your project | Everyone's agents work the same way | One reviewed definition of "checked" in each repository |
| **Work unit** | See which agent is doing what | Link each change to its ticket | Trace a change back to the request behind it |
| **Workspace** | Run several agents at once without conflicts | Work in parallel without a shared staging server | Keep agent work out of the main checkout |
| **Check** | Catch mistakes before you read the code | Run the tests CI would run, earlier | Add security scans to code written by AI |
| **Pipeline** | One command to know if work is ready | One standard for the team | Require specific pipelines before a commit |
| **Proof** | Skip repeating checks you already ran | Let CI skip tests that already passed | Keep a record of what was checked, on which code |

## Solo founders: ship more, in parallel

You want to hand over more work without spending the day untangling it.

**Today**

- Each agent gets its own branch, ports and database, so two agents can run your app at
  the same time.
- The [commit gate](/docs/guides/verification/) can stop an agent from committing work that
  has not passed your checks.
- [`har tui`](/docs/guides/terminal-ui/) shows every agent's work in your terminal.

**Planned for 3.0**

- **A better start.** HAR picks a template from what your project contains, and writes only
  checks that can run.
- **Less to type.** `har launch` picks a free workspace for you.
- **Lighter workspaces.** Your app starts when you or a check needs it, not every time.
- **Two clear commands.** `har run` tries something. `har verify` proves the work is ready.

## Small startups: less waiting, lower CI bills

You want safe changes to merge quickly, and you do not want to pay CI to repeat tests that
just passed.

**Today**

- CI can [skip tests a proof already covers](/docs/guides/factory-commits/#in-ci-skip-the-tests-a-proof-already-ran).
  The proof must match the exact code in the pull request. Proofs are off until you turn
  them on.
- [Usage attribution](/docs/guides/usage-attribution/) links tokens and cost to the work
  your agents did.

**Planned for 3.0**

- **One proof per required pipeline**, so CI can skip exactly what was covered.

**Planned after 3.0**

- **Automatic approval.** Your team decides which changes can be approved when their proofs
  cover every required pipeline. HAR does not approve pull requests today.

:::caution
Today's proofs are **self-reported**: they come from the machine where the agent works, and
an agent could alter them. They save time on work you already trust. Keep a human review or
a CI run for changes that carry risk.
:::

## Large companies: rules that hold on every repository

You want the same rules wherever AI writes code, and evidence that they were followed.

**Today**

- **Security checks as plugins.** [Plugins](/docs/guides/plugins/) add tools such as
  Semgrep, CodeQL, Gitleaks, Trivy and Snyk to a harness.
- **Required pipelines in a repository.** The commit gate blocks a change that has not
  passed them, or only warns, depending on its setting.
  [Commits that skip the gate are recorded](/docs/guides/verification/#commits-past-the-gate-are-recorded).
- **Evidence tied to code.** Each proof names the exact code, the checks and their results.

**Planned after 3.0**

- **Policies for the whole organization.** You list the pipelines every repository must
  pass and the date each one applies. HAR warns before that date.
- **Signed proofs.** A signature shows who vouches for a proof and that nobody changed it.
- **Independent proofs.** A signature alone does not show that the checks ran. For that,
  the checks must run where the agent cannot change the result.

A commit gate runs on a developer's machine and can be bypassed. For a rule that must always
hold, also require it in CI or in your branch protection.

## If you already use HAR

Most of 3.0 is new names for things you know, and nothing asks you to change today.

- Your commands, files and scripts keep working through every 3.x release. Old names are
  removed in 4.0.
- `har env verify` without `--full` stays the quick run until then.
- Existing harnesses keep starting the app at launch.
- **One exception:** [Mission Control](/docs/guides/mission-control/) is removed in 3.0.

[ADR 0006](https://github.com/os-factory/har/blob/main/docs/architecture/decisions/0006-har-3-concepts.md)
records the reasons and the options we turned down. To disagree or suggest something, open
an issue on [GitHub](https://github.com/os-factory/har/issues).
