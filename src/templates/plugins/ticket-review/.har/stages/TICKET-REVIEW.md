# Ticket review stage

Installed by `har env add-plugin ticket-review`. Stage id `ticket-review`
(kind `custom`, tier `full`), so it runs in `har env verify <id> --full`.

It answers one question for the coding agent's feedback loop: **does this
change do what the ticket asked?** It does not open, edit or comment on PRs.
HAR never calls a model. The coding agent makes the judgment, and this stage
records it, checks it against the diff, and flags the gaps.

## Flow

1. **Bind a ticket** when you launch the slot:
   `har env launch 1 --work-id gh-42 --work-url https://github.com/org/repo/issues/42`
   (or later with `har env work-bind`). HAR exports `HAR_WORK_URL`,
   `HAR_WORK_SOURCE` and `HAR_WORK_TITLE` into the slot env.
2. **Pull and confirm the criteria right after launch**:
   `har env run-stage 1 ticket-review`. The stage reads the issue with `gh`
   and writes `<work dir>/.har/artifacts/ticket-review/criteria.json`. It
   prints the criteria. **Show them to the user and ask them to confirm** before
   you write code. To fix a wrong reading, edit `criteria.json`. It is reused on
   later runs until you pass `--refresh`.
3. **Implement the change.**
4. **Assess every criterion** in
   `<work dir>/.har/artifacts/ticket-review/assessment.json` (a skeleton is
   created for you):

   ```json
   {
     "criteria": {
       "AC-1": {
         "result": "met",
         "evidence": ["src/feature.ts:10-42", "test: tests/feature.test.ts › handles empty input", "stage: unit-tests"],
         "notes": ""
       },
       "AC-2": {
         "result": "not_met",
         "evidence": [],
         "notes": "Linear support is out of scope for this PR (agreed with the user)."
       }
     }
   }
   ```

   - `result`: `met`, `partial`, `not_met` or `not_verifiable`.
   - `evidence`: file refs (`path` or `path:lines`), `test: …`, `stage: …`,
     `commit: …`, or objects `{ "type": "file", "path": "…", "lines": "10-20" }`.
   - `notes`: required for every result except `met`. Say why.
5. **Run `har env verify 1 --full`.** The stage writes `report.json` and
   `report.md` (also copied to the main checkout's `.har/artifacts/ticket-review/`).
   Fix what it flags and run it again.

## How criteria are extracted

Order of preference:

1. An explicit **Acceptance criteria** (or *Definition of done*) section: a
   heading, a bold line or a bare `Acceptance criteria:` line, followed by a
   list or task list.
2. Any **task list** (`- [ ]` / `- [x]`) in the ticket.
3. **Derived**: list items (or paragraphs) from the description, marked
   `"derived": true`. Confirm these with the user. They are a guess.

Code blocks, HTML comments, `+++` collapsible sections (for example
*Agent notes*) and ~~struck-through~~ lines are ignored. Nested list items are
folded into their parent.

## What the stage checks

- Every criterion has a result. A missing one shows as **unassessed**.
- `met` / `partial` cite at least one piece of evidence.
- Any result other than `met` has notes.
- Evidence is checked. Confirmed evidence gets a ✓ in `report.md`:

  | Evidence | Confirmed when |
  |----------|----------------|
  | file (`src/a.ts:10-40`) | it exists in the work dir and changed in this session (diff against the slot's base commit, plus uncommitted and untracked files) |
  | `test: tests/a.test.ts › suite › case` | the file exists and contains the test's last title (`case`). Separators: `›`, `>`, `::`, `#` |
  | `test: case` (no file) | `git grep` finds the title somewhere in the work dir |
  | `stage: unit-tests` | the stage is in `.har/stages.json` and passed earlier in this verify, or in its latest run in this slot's session |

  Tests are found, not run. Cite a `stage:` too when you need proof that they pass.
  For stage evidence from the current verify, `ticket-review` must come after
  the stages it cites in `verificationStages`. `add-plugin` appends it last.
- A `met` criterion whose file/test/stage evidence all fails these checks
  counts as a gap, like `not_met`.

## Gate policy

| Setting | Unmet / partial / unassessed / unconfirmed `met` | Result |
|---------|----------------------------------------------|--------|
| default | warning on stderr and in `report.md` | pass |
| `TICKET_REVIEW_STRICT=1` in `.har/harness.env` | blocking | fail |

With no ticket bound (and no manual file), the stage skips and passes.

## Without tracker access

Set `TICKET_REVIEW_CRITERIA_FILE` in `.har/harness.env` (relative to the work
dir) to either:

- a Markdown file: it is parsed like a ticket body, or
- a JSON file: `["criterion one", "criterion two"]` or
  `{ "criteria": [{ "id": "AC-1", "text": "…" }] }`.

Linear and Jira tickets are not fetched yet. Use the manual file for them.

## Files

| File | Written by | Purpose |
|------|------------|---------|
| `criteria.json` | stage (editable) | What the ticket asks for |
| `assessment.json` | coding agent | Result + evidence per criterion |
| `report.json` | stage | Merged result, warnings, counts, diff context |
| `report.md` | stage | Human-readable summary |

All four live under `<work dir>/.har/artifacts/ticket-review/` (gitignored).
