# ticket-review plugin

Checks a change against its ticket's acceptance criteria, and gives the agent a
short table to put in the PR description.

```bash
har env add-plugin ticket-review
har env launch 1 --work-id ENG-42 --work-url <ticket url>
```

From then on the agent is reminded at every launch to:

1. run `har env run-stage 1 ticket-review`, then copy the ticket's criteria
   word for word, or draft them when the ticket has none;
2. record a result and evidence per criterion before finishing;
3. paste `.har/artifacts/ticket-review/report.md` into the PR.

- One stage, `ticket-review` (kind `custom`, tier `full`). No core logic, no
  ticket-specific MCP tool. HAR never calls a model and doesn't parse
  tickets: the agent finds the criteria, and the stage checks that criteria
  marked as from the ticket are really in it.
- GitHub issues are read with `gh`. For other trackers the agent saves the ticket.
- Skips and passes when no ticket is bound. Warns by default:
  `TICKET_REVIEW_STRICT=1` fails verify on gaps, and
  `TICKET_REVIEW_CONFIRM=required` requires the user to confirm drafted criteria.
- Never opens or edits a PR itself.

Full guide: `.har/stages/TICKET-REVIEW.md`.
