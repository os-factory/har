# clearance plugin

`har env add-plugin clearance` adds a `stored-review` stage (kind `test`, tier `full`, `reuse: false`).

On `har env verify --full` the stage runs the Clearance CLI against the review store for the slot's commit range:

```bash
clearance context -C <main-worktree> --json
clearance list -C <main-worktree> --json
clearance show -C <main-worktree> <review-id> --json
```

Clearance 1.0 requires macOS 26. `-C` comes after the verb.

Clearance's CLI stores reviews. It does not run one. The stage reads a review that is already in the store and fails when a finding at or above `HARNESS_CLEARANCE_GATE` (default `must-fix`) is still `pending`, or `accepted` and not applied. A `dismissed` finding passes. An empty diff passes without calling Clearance.

The store is keyed on the main working tree, so every command gets `-C` even when the slot is a linked worktree. Uncommitted and untracked files outside `.har/` fail the stage, because a Clearance review is a commit range.

Clearance has no account and no API key. A run of this stage sends nothing to a vendor. Creating the review, earlier, uses whichever coding agent wrote it and that agent's usage.

Settings live in `.har/harness.env`: `HARNESS_CLEARANCE_GATE`, `HARNESS_CLEARANCE_TIMEOUT_MS`, `HARNESS_CLEARANCE_BIN`. See `.har/stages/CLEARANCE.md`.
