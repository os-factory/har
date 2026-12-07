# Ticket review stage

Installed by `har env add-plugin ticket-review`. Stage id `ticket-review`
(kind `custom`, tier `full`): it runs in `har env verify <slot> --full`, and you
can run it on its own with `har env run-stage <slot> ticket-review`.

It answers one question: **does this change do what the ticket asked?** HAR
never calls a model. You, the coding agent, read the ticket and judge the
change. The stage records that, checks it, and writes a report as verify evidence.

## Workflow for the agent

1. **Right after launch**, run `har env run-stage <slot> ticket-review` and do
   what its `→` lines say:
   - **Before you write code**, read `ticket.md` and write the criteria to
     `criteria.json`, then run the stage again:
     - If the ticket states criteria, under any heading or as a list, copy
       each one **word for word** with `"source": "ticket"`.
     - If it states none, **draft 3–8 testable criteria** with
       `"source": "agent"`.
   - If the ticket is in Linear, Jira or another tracker, fetch it with your
     tracker tool and save it to `ticket.md` (`# <title>`, then the
     description), then run the stage again.
2. **Confirm drafted criteria** (default `TICKET_REVIEW_CONFIRM=ask`): show them
   to the user. If they agree, run
   `har env run-stage <slot> ticket-review -- --confirm`. Don't wait if they're
   away.
3. **Implement the change.**
4. **Assess** every criterion in `assessment.json`:

   ```json
   {
     "criteria": {
       "AC-1": {
         "result": "met",
         "title": "CSV export button",
         "evidence": ["src/export.ts:10-42", "test: tests/export.test.ts › downloads a csv", "stage: unit-tests"]
       },
       "AC-2": {
         "result": "partial",
         "title": "Respects filters",
         "evidence": ["src/export.ts"],
         "notes": "Date filter only; the status filter needs an API change (#613)."
       }
     }
   }
   ```

   - `result`: `met`, `partial`, `not_met` or `not_verifiable`.
   - `title`: a few words. It is the "What" column of the report table.
   - `evidence`: file refs (`path` or `path:lines`), `test: <file> › <name>`,
     `test: <name>`, `stage: <id>`, `commit: …`, or `note: …`.
   - `notes`: the "Why" column. Required for every result except `met`.
5. **Run `har env verify <slot> --full`**, then **read `report.md`**: a passing
   verify does not show this stage's warnings. Fix what it flags.

## Files

All in `<work dir>/.har/artifacts/ticket-review/` (gitignored, one set per slot):

| File | Written by | Purpose |
|------|------------|---------|
| `ticket.md` | stage (GitHub, manual file) or agent (other trackers) | The ticket text |
| `criteria.json` | agent (criteria), stage (lock, confirmation) | Criteria, their source (`ticket`, `agent`, `human`), the lock, confirmation |
| `assessment.json` | agent | Result, title, evidence and notes per criterion |
| `report.json` | stage | Everything, with warnings and checks; sent with the verify evidence |
| `report.md` | stage | A short table: AC, title, result, and why for gaps |

Each run also copies these files to the main checkout, under
`.har/artifacts/ticket-review/<work id>/`, because teardown deletes the slot's
work dir. That copy is not committed (`.har/artifacts/` is ignored).

## What the stage checks

- A criterion marked `"source": "ticket"` must appear in `ticket.md` (markdown,
  bullets, spacing and a final period are ignored). If it doesn't, it counts as
  drafted by the agent: it needs confirmation, and the report says so.
- Every criterion has a result. A missing one shows as **Not assessed**.
- `met` / `partial` cite evidence; anything but `met` has notes.
- Evidence is confirmed:

  | Evidence | Confirmed when |
  |----------|----------------|
  | file | it exists and changed in this session (diff against the slot's base commit, plus uncommitted and untracked files) |
  | `test: tests/a.test.ts › suite › case` | the file exists and contains `case` (separators `›`, `>`, `::`, `#`) |
  | `test: case` | `git grep` finds `case` in the work dir |
  | `stage: unit-tests` | the stage passed earlier in this verify, or in its latest run in this session |

  Tests are found, not run. Add a `stage:` when you need proof they pass.
- A `met` whose file/test/stage evidence all fails these checks shows as
  **Met, unverified**.
- Evidence files edited after `assessment.json` was last written are flagged.
- **Criteria lock**: the first time the stage sees criteria it records a hash,
  the commit, and whether code had already changed. Later edits to the
  criteria, and criteria set after coding started, are shown in the report.
  `--confirm` keeps the original lock time.
- **Ticket changes**: if the ticket text changes, the stage says so. Run with
  `--refresh` to write the criteria again (this clears them, and resets the
  lock and confirmation).

## Settings (`.har/harness.env`)

| Variable | Values | Effect |
|----------|--------|--------|
| `TICKET_REVIEW_CONFIRM` | `ask` (default), `none`, `required` | `ask`: tell the agent to show drafted criteria to the user, without waiting. `none`: don't ask. `required`: verify fails until drafted criteria are confirmed |
| `TICKET_REVIEW_STRICT` | `1` | Gaps fail verify: not met, partial, not assessed, unverified, missing criteria, criteria edited after the lock, ticket changed |
| `TICKET_REVIEW_CRITERIA_FILE` | path (relative to the work dir) | Read the ticket from this file instead of the tracker |

With no ticket bound, the stage skips and passes. Criteria taken straight from
the ticket never need confirmation.

## Using the report

The stage only produces evidence. It never opens, edits or comments on a PR,
and it doesn't tell the agent to. `report.json` and `report.md` are collected
with the other verify evidence.

To have the agent put the table on the PR, say so in your own `AGENTS.md`, for
example:

```markdown
When you open a PR, add `.har/artifacts/ticket-review/report.md` to its description.
```
