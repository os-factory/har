# ticket-review plugin

Checks a change against its ticket's acceptance criteria, and writes the result
as verify evidence: `report.md` (a short table) and `report.json` (full detail).

```bash
har env add-plugin ticket-review
har env launch 1 --work-id ENG-42 --work-url <ticket url>
```

From then on the agent is reminded at every launch to:

1. run `har env run-stage 1 ticket-review`, then copy the ticket's criteria
   word for word, or draft them when the ticket has none;
2. record a result and evidence per criterion before finishing.

- One stage, `ticket-review` (kind `custom`, tier `full`). No core logic, no
  ticket-specific MCP tool. HAR never calls a model and doesn't parse
  tickets: the agent finds the criteria, and the stage checks that criteria
  marked as from the ticket are really in it.
- GitHub issues are read with `gh`. For other trackers the agent saves the ticket.
- Skips and passes when no ticket is bound. Warns by default:
  `TICKET_REVIEW_STRICT=1` fails verify on gaps, and
  `TICKET_REVIEW_CONFIRM=required` requires the user to confirm drafted criteria.
- The ticket can change while the code does not, so the stage has
  `"reuse": false`: a line gate always runs it, never "already passed on this tree".
- Only produces evidence. It never opens, edits or comments on a PR, and
  doesn't tell the agent to. Where the report goes is up to your team (see
  "Using the report" in the full guide).

Full guide: `.har/stages/TICKET-REVIEW.md`.
