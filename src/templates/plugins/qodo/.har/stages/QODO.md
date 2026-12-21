# Qodo local review: authoring and adaptation guide

The `local-review` stage runs [`qodo review`](https://docs.qodo.ai/agentic-toolbox/agentic-toolbox-codebase-review-skill)
on the agent's work dir and fails when an open finding is at a blocking
severity. Qodo reviews committed, uncommitted and untracked changes. The stage
does not modify the tree.

## Prerequisite

- Node.js 20 or newer
- Qodo Agentic Toolbox CLI 2.0.0 or newer:

  ```bash
  curl -fsSL https://get.qodo.ai | sh
  qodo login
  qodo --version
  ```

The installer puts `qodo` on PATH, or at `$QODO_HOME/bin/qodo` (`~/.qodo/bin/qodo`
when `QODO_HOME` is unset). `HARNESS_QODO_BIN` overrides that with an absolute
path, a work-dir-relative path, or another command name.

The stage fails fast with the install hint when the CLI is missing, and when
the version is older than 2.0.0.

## What leaves the machine

`qodo review` sends the local diff to Qodo's review engine. Only the comparison
base has to exist on the remote; the local changes stay uncommitted. When
`.qodo/session-context.json` exists, or `HARNESS_QODO_CONTEXT` points at a
file, that file is sent too. A bound ticket URL (`HAR_WORK_URL`) is sent as
`--ticket`.

This cannot run offline. To keep the diff on the machine, set
`HARNESS_QODO_SKIP=1` (or `true`) in `.har/harness.env`. The stage then passes
and records that the review was skipped.

## Running

```bash
./.har/stages/local-review.sh <agent-id>
```

A work dir with no changes against the base (ignoring `.har/` and `.qodo/`)
passes with `reason: "nothing to review"` and does not call Qodo.

The stage asks for a synchronous JSON result. If the CLI returns an operation
receipt instead, the stage polls `qodo review status` until the findings arrive
or the receipt expires.

## What fails

Open findings whose `action_level` is listed in `HARNESS_QODO_FAIL_ON` fail the
stage. The default is `action_required` (Qodo's high severity). Other levels
Qodo returns:

| action_level | Usual label |
|---|---|
| `action_required` | High |
| `remediation_recommended` | Medium |
| `informational` | Low |

Set `HARNESS_QODO_FAIL_ON` in `.har/harness.env`:

- `action_required` (default)
- a comma-separated list, for example `action_required,remediation_recommended`
- `any`, so every open finding fails
- `none`, so findings are recorded and the stage still passes

Findings Qodo reports as resolved or dismissed do not fail the stage.
Incomplete coverage (`finding_state.complete` or `meta.coverage.complete` is
false) is an error, not a pass. A tool or auth failure is `status: "error"`.

Exit code 0 = pass, 1 = blocking findings or an error.

## Comparison base

`HARNESS_QODO_BASE` is a branch, tag or commit. When it is unset, the stage
uses the upstream of `HEAD`, then `origin/main`, `origin/master`, `main` or
`master`, and asks git for the common ancestor with `HEAD`. With none of
those, it uses `HEAD` and says so. Qodo's engine clones the base from the
remote, so that commit has to be there already.

## Effort and paths

`HARNESS_QODO_EFFORT`:

- `auto` (default): omit `--fast` and `--deep`, and let Qodo choose
- `fast`: one pass (`--fast`)
- `deep`: a deeper review (`--deep`)

`HARNESS_QODO_PATHS` is a space-separated list of git pathspecs. The default
is the whole work dir except `.har/` and `.qodo/`. Paths cannot contain spaces.

## Context file

A file at `.qodo/session-context.json` in the work dir is passed as
`--context-file`. `HARNESS_QODO_CONTEXT` names a different file. Keep secrets
out of it. Shape Qodo accepts:

```json
{
  "decisions": ["The user asked for a dry-run flag so existing callers stay safe."],
  "notes": "Expected: add returns the sum. Verification: unit tests passed.",
  "recent_work": ["Added the dry-run flag."]
}
```

`har onboard` adds this plugin when the repo already has a `.qodo` directory.

## Artifacts

Written to the main repo root, not only the worktree:

| Path | Content |
|---|---|
| `.har/artifacts/local-review/review.json` | Raw Qodo JSON (or a short note when the stage did not call Qodo) |
| `.har/artifacts/local-review/review.log` | Qodo stderr |

The stage prints a JSON summary to stdout: `status`, `findings_count`,
`open_count`, `blocking_count`, the open findings (id, title, category,
action level, file, line) and any `comment`.

The stage sets `"reuse": false`. Qodo's engine and the context file are outside
the git tree, so a line gate runs the stage every time instead of reusing an
earlier pass.

## Using the report

The plugin only produces evidence. It does not open, edit or comment on a
ticket. To put the findings on your reviews, say so in your own `AGENTS.md`,
for example:

```markdown
When you open a PR, include .har/artifacts/local-review/review.json in its description.
```
