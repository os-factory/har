# CodeRabbit code review (`code-review` stage)

Installed by `har env add-plugin coderabbit`. The `code-review` stage (kind
`test`, tier `full`) runs a [CodeRabbit CLI](https://docs.coderabbit.ai/cli)
review of the slot's diff on every `har env verify --full`.

## What it runs

In the slot's work dir:

```bash
coderabbit review --agent --base-commit <slot base> --include-untracked
```

`--base-commit` is the commit the slot was launched from, so the review covers
the whole session: committed, uncommitted and new files. Before the review the
stage runs `coderabbit auth status --agent`, and fails straight away when the
CLI is not signed in (otherwise the CLI would start a browser login and wait).
With `CODERABBIT_API_KEY` set, it skips that check and adds
`--api-key <key>` (and `--region` from `HARNESS_CODERABBIT_REGION`) to the review.
With no changes in the session, the stage skips and passes without calling
CodeRabbit.

Run it on its own with `./.har/stages/code-review.sh <slot>` or
`har env run-stage <slot> code-review`.

## Setup

1. Install: `curl -fsSL https://cli.coderabbit.ai/install.sh | sh`, or
   `brew install coderabbit`.
2. Sign in, one of:
   - `coderabbit auth login` (browser);
   - save an Agentic API key once: `coderabbit auth login --api-key <key>`
     (EU: add `--region eu`);
   - export `CODERABBIT_API_KEY` from your shell profile or CI secret (EU
     accounts: also set `HARNESS_CODERABBIT_REGION=eu` in `.har/harness.env`). The stage then passes the key to
     `coderabbit review --api-key` and needs no saved sign-in. Keep the key out
     of `.har/harness.env`, which is committed.
3. Optional: `.coderabbit.yaml` at the repo root configures the review itself
   (profile, path filters, instructions); the CLI reads it.

## What fails the stage

| Check | Fails when |
|---|---|
| CLI | `coderabbit` (or `HARNESS_CODERABBIT_BIN`) is not found, or is not signed in and `CODERABBIT_API_KEY` is not set |
| Review is complete | the CLI printed no `--agent` output, reported an `error`, stopped to wait for a person (`action_required`: sign-in or paid-review confirmation), printed no `complete` event, reported outcome `failed` or unreviewed files, exited non-zero, or hit the time limit |
| Findings | a finding at or above `HARNESS_CODERABBIT_GATE` is not declined with a reason |

Findings below the gate are listed in the report and never block. A review
CodeRabbit reused (`reused: true`) and lines that are not JSON are warnings.

## Declining a finding

When a finding at or above the gate does not apply, add its id (from the stage
output, `findings.json` or `report.md`) and a reason to
`.har/artifacts/code-review/declined.json` in the work dir:

```json
{ "3f2a9c1d0b": "The input is validated by the caller in api/routes.ts" }
```

The stage keeps this file across runs. A finding id is a hash of the file name
and the finding's title, so it stays the same when a later review reports the
same issue again. The report shows each declined finding with its reason.

## Configuration

In `.har/harness.env`:

| Variable | Default | Meaning |
|---|---|---|
| `HARNESS_CODERABBIT_GATE` | `major` | Lowest severity that blocks: `critical`, `major`, `minor`, `trivial` or `info` |
| `HARNESS_CODERABBIT_TIMEOUT_MS` | `1500000` (25 min) | Time limit for the review. The stage's own `timeoutMs` in `stages.json` is 30 min; raise both together |
| `HARNESS_CODERABBIT_BIN` | `coderabbit` on PATH | CLI to run; a relative path is taken from the work dir |
| `HARNESS_CODERABBIT_REGION` | `us` | `us` or `eu`: the region of `CODERABBIT_API_KEY` |

In the environment (shell profile or CI secret, never `harness.env`):

| Variable | Meaning |
|---|---|
| `CODERABBIT_API_KEY` | Agentic API key to review with instead of a saved sign-in |

The key is masked as `***` in the stage output, `report.json` and the saved
CLI output. While the review runs it is on the CLI's command line, so other
processes on the same machine can see it; on a shared machine, prefer saving it
with `coderabbit auth login --api-key`.

## Files

Per slot, under `<work dir>/.har/artifacts/code-review/`:

| File | Content |
|---|---|
| `review.ndjson` | `coderabbit review --agent` output of the last run |
| `coderabbit.log` | the CLI's stderr |
| `declined.json` | yours, optional: `{ "<finding id>": "<reason>" }` |
| `findings.json` | every finding: id, severity, location, title, whether it blocks |
| `report.json` | the stage result |
| `report.md` | a summary and the findings table |

## What CodeRabbit receives, and what it costs

The review uploads the slot's diff to CodeRabbit's service, where a model
reviews it. Every run of the stage is a new review and uses your
organization's review allowance (or usage credits, depending on your plan), and
can take several minutes. If your code must not leave the machine, do not
install this plugin. See CodeRabbit's docs for data handling, the EU region
(`coderabbit auth login --region eu`) and self-hosted installs.

The stage only reads the review. It never comments on or edits a PR, and HAR
does not send the report anywhere.

## Using the report

Where `report.md` goes is up to your team. To have it on your PRs, say so in
your own `AGENTS.md`, for example:

```markdown
When you open a PR, include .har/artifacts/code-review/report.md in its description.
```
