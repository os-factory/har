# CodeRabbit code review (`code-review` stage)

Installed by `har env add-plugin coderabbit`. The `code-review` stage (kind
`custom`, tier `full`) makes a [CodeRabbit CLI](https://docs.coderabbit.ai/cli)
review of the session part of `har env verify --full`.

HAR never calls a model, and this stage never runs CodeRabbit. The coding agent
runs `coderabbit review --agent` and saves its output. The stage reads that file
and checks it.

## Workflow

1. **Get the command.** When the change is done, run
   `har env run-stage <slot> code-review`. With no review saved it fails and
   prints the command for this slot:

   ```bash
   coderabbit review --agent --base-commit <slot base> --include-untracked \
     > .har/artifacts/code-review/review.ndjson
   ```

   Run it in the slot's work dir. `--base-commit` is the commit the slot was
   launched from, so the review covers the whole session: committed,
   uncommitted and new files. A review can take several minutes. Sign in
   first (`coderabbit auth status`): without a saved sign-in the CLI starts a
   browser login and ends without a review.
2. **Handle findings.** Run the stage again. It lists every finding at or above
   the gate with a short id. For each one, either:
   - fix it, then run the review again (a fixed finding is no longer reported), or
   - decline it with a reason in `.har/artifacts/code-review/declined.json`:

     ```json
     { "3f2a9c1d0b": "The input is validated by the caller in api/routes.ts" }
     ```

3. **Verify.** `har env verify <slot> --full` runs the stage.

## What fails the stage

| Check | Fails when |
|---|---|
| Review saved | `review.ndjson` is missing (the error also says when the `coderabbit` CLI is not installed) |
| Review is current | a file the session changed was modified after `review.ndjson` was saved |
| Review is complete | CodeRabbit reported an `error`, stopped to wait for a person (`action_required`: sign-in or paid-review confirmation), there is no `complete` event, the outcome is `failed`, files were left unreviewed, or the review ran in another directory than the slot's work dir |
| Findings | a finding at or above `CODE_REVIEW_GATE` is not declined with a reason |

With no changes in the session, the stage skips and passes. Findings below the
gate are listed in the report and never block. A `reused: true` review, findings
declined that the latest review no longer reports, and lines that are not JSON
are warnings.

## Configuration

In `.har/harness.env`:

| Variable | Default | Meaning |
|---|---|---|
| `CODE_REVIEW_GATE` | `major` | Lowest severity that blocks: `critical`, `major`, `minor`, `trivial` or `info` |

Review behaviour itself (profile, path filters, instructions) is configured in
CodeRabbit's own `.coderabbit.yaml`, which the CLI reads.

## Files

Per slot, under `<work dir>/.har/artifacts/code-review/`:

| File | Written by | Content |
|---|---|---|
| `review.ndjson` | the agent | `coderabbit review --agent` output |
| `declined.json` | the agent | `{ "<finding id>": "<reason>" }` |
| `findings.json` | the stage | every finding: id, severity, location, title, whether it blocks |
| `report.json` | the stage | the stage result |
| `report.md` | the stage | a summary and the findings table |

A finding id is a hash of the file name and the finding's title, so it stays the
same when a later review reports the same issue again.

## What CodeRabbit receives

Running `coderabbit review` uploads the selected diff to CodeRabbit's service,
where a model reviews it, and uses your organization's review allowance. HAR
does not send anything to CodeRabbit: the agent's own run of the CLI does. If
your code must not leave the machine, do not install this plugin. See
CodeRabbit's docs for data handling, the EU region (`coderabbit auth login
--region eu`) and self-hosted installs.

## Using the report

The plugin only produces evidence. Where `report.md` goes is up to your team.
To have it on your PRs, say so in your own `AGENTS.md`, for example:

```markdown
When you open a PR, include .har/artifacts/code-review/report.md in its description.
```
