---
title: "Ticket review"
description: "Ticket review — has the agent copy the bound ticket's acceptance criteria (or draft them), checks the agent's per-criterion assessment against the session, and writes report.md and report.json as verify evidence."
---

```bash
har env add-plugin ticket-review
```

This adds a `ticket-review` custom stage (tier `full`). It checks a change
against the acceptance criteria of the ticket bound to the slot and writes the
result as verify evidence. HAR never calls a model: the coding agent
already in the session does the judgment, and the stage records and checks it.

1. **Bind a ticket** at launch (`--work-url`) or later (`har env work-bind`).
   HAR exports `HAR_WORK_URL`, `HAR_WORK_SOURCE` and `HAR_WORK_TITLE` to stages.
2. **Get the criteria.** `har env launch` reminds the agent to run
   `har env run-stage <slot> ticket-review` first.
   - The agent reads the ticket. If it states criteria, under any heading or
     as a list, the agent copies them word for word. If not, it drafts
     testable criteria.
   - The stage checks that criteria marked as from the ticket are in it.
     Anything else counts as drafted by the agent.
   - GitHub issues are read with `gh`. For Linear, Jira and other trackers, the
     agent saves the ticket text with its own connector.
3. **Confirmation** of agent-drafted criteria is set by `TICKET_REVIEW_CONFIRM`:
   `ask` (default: show them to the user, don't wait), `none`, or `required`
   (verify fails until the user confirms). Criteria are locked when first set;
   later edits, and criteria set after coding started, show in the report.
4. **Assess.** The agent records a result (`met`, `partial`, `not_met`,
   `not_verifiable`), a short title and evidence for each criterion. The stage
   checks the evidence: files changed in the session, tests that exist, stages
   that passed, and evidence edited after the assessment.
5. **Report.** `har env verify <slot> --full` writes `report.md`, a table of AC,
   title, result and the reason for any gap.
   `report.json` keeps the detail and travels with the other verify evidence.
   A copy of the stage's files stays in the main checkout, under
   `.har/artifacts/ticket-review/<work id>/`, after the slot is torn down.

With no ticket bound, the stage skips and passes. Gaps are warnings by default.
`TICKET_REVIEW_STRICT=1` in `.har/harness.env` makes them fail verify.

The plugin only produces evidence. It never opens, edits or comments on a PR,
and it doesn't tell the agent to. To have the table on your PRs, say so in your
own `AGENTS.md` (for example: "When you open a PR, add
`.har/artifacts/ticket-review/report.md` to its description").
