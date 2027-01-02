# Clearance stored review (`stored-review` stage)

Installed by `har env add-plugin clearance`. The `stored-review` stage (kind
`test`, tier `full`) reads a [Clearance](https://tryclearance.app/) review of
the slot's commit range on every `har env verify --full`.

Clearance is a Mac app. Its `clearance` command reads and writes the same
on-disk review store as the app. The command does not run a review: a review
is written earlier, in Clearance, and this stage checks that record.

## What it runs

In the slot's work dir, against the main working tree (`-C`), because a linked
worktree keys an empty store:

```bash
clearance context -C <main-worktree> --json
clearance list -C <main-worktree> --json
clearance show -C <main-worktree> <review-id> --json
```

Clearance takes `-C` after the verb. A leading `-C` exits 64.

`--json` is on every command. The stage picks the stored review whose resolved
base and head commits are the slot's `baseCommit` (or the merge-base with
`origin/HEAD`, then `origin/main`, then `main`) and `HEAD`. With no changes
outside `.har/`, the stage skips and passes without calling Clearance.

Run it on its own with `./.har/stages/stored-review.sh <id>` or
`har env run-stage stored-review`.

## Setup

1. Install Clearance 1.0 for macOS 26 or later from
   <https://tryclearance.app/download>. The app and the `clearance` helper
   require macOS 26. Windows and Linux builds are not available yet. On a
   machine without the `clearance` command, this stage fails.
2. Put `clearance` on `PATH` from Clearance Settings, Integration. It is
   `Clearance.app/Contents/Helpers/clearance`.
3. Have a review of this slot's commit range in the store before full verify.
   The stage reads it. It does not create it. A later commit changes `HEAD`,
   so the earlier review no longer covers the range. Store a review of the new
   range before the next full verify.

Clearance's skill suggests `clearance create --head-branch <branch>`. With the
git that ships with macOS (2.39.5), that flag fails with
`fatal: unrecognized email option: mailmap,trim`. Use a newer git, or create
the review without `--head-branch`.

## What fails the stage

| Check | Fails when |
|---|---|
| Diff | the worktree has uncommitted or untracked files outside `.har/` (a Clearance review is a commit range, so those files are outside it) |
| CLI | `clearance` (or `HARNESS_CLEARANCE_BIN`) is not an executable file |
| Store | `context` or `list` exits non-zero, times out, prints something other than JSON, or waits for a person |
| Coverage | no stored review resolves to this slot's base and head commits |
| Review | `show` fails, times out, or has no `findings` array |
| Findings | a finding at or above the gate is `pending`, or `accepted` and not applied, and it is not declined with a reason |

A `dismissed` finding passes. Findings below the gate are listed and do not block. An empty `findings` array passes.

## Declining a finding

Dismissing the finding in Clearance is the decision the stage reads.

To decline from the work dir instead, add the finding's id and a reason to
`.har/artifacts/stored-review/declined.json`:

```json
{ "3f2a9c1d0b": "The query value is fixed in the caller" }
```

The stage keeps this file across runs. A finding id is a hash of the file path
and the title, so it still matches when a later review stores the same issue
under a new Clearance id. The report copies each decline reason into
`findings.json` and `report.json`.

## Configuration

In `.har/harness.env`:

| Variable | Default | Meaning |
|---|---|---|
| `HARNESS_CLEARANCE_GATE` | `must-fix` | Lowest severity that blocks: `must-fix`, `should-fix`, or `nit` |
| `HARNESS_CLEARANCE_TIMEOUT_MS` | `60000` | Time limit for the `clearance` commands together. The stage's own `timeoutMs` in `stages.json` is 120000 |
| `HARNESS_CLEARANCE_BIN` | `clearance` on PATH | CLI to run. A relative path is taken from the work dir |

Clearance has no API key and no account. Do not put secrets in `.har/harness.env`.

## Files

Per slot, under `<work dir>/.har/artifacts/stored-review/`:

| File | Content |
|---|---|
| `review.json` | `clearance show --json` for the matching review, rewritten each run |
| `clearance.log` | the CLI's stderr |
| `declined.json` | yours, optional: `{ "<id>": "<reason>" }` |
| `findings.json` | every finding: id, severity, status, location, title, whether it blocks, and any decline reason |
| `report.json` | the stage result |
| `report.md` | a summary and the findings table |

Home directories and email addresses are rewritten to `<home>` and `<email>` in those files.

## What a run sends, and what it costs

This stage sends nothing to a vendor. It reads the local store and writes the
artifacts above. Clearance has no server of its own.

The review in the store was written earlier by the coding agent configured in
Clearance (Claude Code, Codex, OpenCode, Antigravity, or GitHub Copilot CLI).
That agent sends the diff to its model provider under that provider's terms, or
keeps it on the machine when the model is local. Clearance adds no separate
bill. The cost was that agent's usage, paid when the review was written. This
stage does not start that agent.

The stage only reads the review. HAR records the stage result with the rest of
the full verify.

## Using the report

Where `report.md` goes is up to your team. A line you can put in your own
`AGENTS.md`:

```markdown
When you finish a change, read .har/artifacts/stored-review/report.md.
```
