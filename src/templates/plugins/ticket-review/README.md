# ticket-review plugin

Checks a change against its ticket's acceptance criteria. This gives the coding
agent a fast feedback loop on scope, not only on build and tests.

```bash
har env add-plugin ticket-review
har env launch 1 --work-id gh-42 --work-url https://github.com/org/repo/issues/42
har env run-stage 1 ticket-review   # pull criteria → confirm with the user
# … implement, then fill .har/artifacts/ticket-review/assessment.json in the work dir
har env verify 1 --full             # report.json + report.md
```

- Adds one stage, `ticket-review` (kind `custom`, tier `full`), and lists it in
  `verificationStages`. It needs no core changes and no ticket-specific MCP tool.
- Reads GitHub issues with `gh`. For other trackers, use the manual criteria file.
- Skips and passes when no ticket is bound.
- Warns by default. `TICKET_REVIEW_STRICT=1` fails verify on gaps.
- Never opens or edits a PR.

Full guide: `.har/stages/TICKET-REVIEW.md`.
