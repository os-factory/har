---
title: "Qodo"
description: "Qodo local review of the slot diff (fails on action_required findings)."
---

```bash
har env add-plugin qodo
```

This adds a `local-review` test stage (tier `full`) that runs
[`qodo review`](https://docs.qodo.ai/agentic-toolbox/agentic-toolbox-codebase-review-skill)
on the session worktree and fails when an open finding is `action_required`.

The Qodo Agentic Toolbox CLI 2.0.0 or newer is an external requirement
(`curl -fsSL https://get.qodo.ai | sh`, then `qodo login`). Node.js 20 or newer.
`har onboard` adds the plugin when the repository already has a `.qodo` directory.

`qodo review` sends the local diff, and `.qodo/session-context.json` when that
file exists, to Qodo's review engine. It is not an offline check.
`HARNESS_QODO_SKIP=1` in `.har/harness.env` passes the stage without sending
the diff. A clean worktree (nothing outside `.har/` and `.qodo/` changed
against the base) passes without calling Qodo.

The raw result lands in `.har/artifacts/local-review/review.json`. Severities,
the comparison base and the effort (`auto`, `fast`, `deep`) are covered in
`.har/stages/QODO.md`. The stage sets `"reuse": false`: the review engine lives
outside the git tree, so a line gate runs it every time.
