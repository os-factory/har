---
title: "Clearance"
description: "Reads the Clearance review already stored for the slot's commit range and fails while a finding at or above the gate is still open"
---

```bash
har env add-plugin clearance
```

This adds a `stored-review` test stage (tier `full`, `reuse: false`). On
`har env verify --full` the stage reads the Clearance review already stored
for the slot's commit range:

```bash
clearance context -C <main-worktree> --json
clearance list -C <main-worktree> --json
clearance show -C <main-worktree> <review-id> --json
```

Clearance's command reads and writes the review store. It does not run a
review. The stage picks the stored review whose base and head commits are the
slot's base and `HEAD`, and fails when a finding at or above
`HARNESS_CLEARANCE_GATE` (default `must-fix`) is still pending, or accepted and
not applied. A dismissed finding passes. An empty diff passes without calling
Clearance. Uncommitted and untracked files outside `.har/` fail the stage,
because a Clearance review is a commit range.

The store is keyed on the main working tree, so a linked worktree (a HAR slot)
gets `-C` of that tree, after the verb. Clearance 1.0 is a Mac app and requires
macOS 26. On a machine without the `clearance` command the stage fails.

Clearance has no account and no API key. A run of this stage sends nothing to
a vendor: it reads the local store and writes `.har/artifacts/stored-review/`.
The review in the store was written earlier by the coding agent configured in
Clearance, under that agent's own usage. This stage does not start that agent.
Clearance adds no separate bill.

Settings, in `.har/harness.env`: `HARNESS_CLEARANCE_GATE` (`must-fix`,
`should-fix`, or `nit`), `HARNESS_CLEARANCE_TIMEOUT_MS` (default 60 seconds),
and `HARNESS_CLEARANCE_BIN`. A finding can also be declined with a reason in
`.har/artifacts/stored-review/declined.json`. See `.har/stages/CLEARANCE.md`
after install.
