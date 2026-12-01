---
title: Verification and commit gate
description: Bind successful checks to exact code and enforce the result at commit time.
---

## Quick and full verification

```bash
har env verify 1
har env verify 1 --full
har env verify 1 --full --json   # structured result only
```

Quick verification should be fast enough for iteration. Full verification is the
repository's completion contract. The exact commands are adapted in
`.har/stages.json`; typical full checks include unit tests, lint, readiness, browser
E2E, and project-specific stages.

`har env verify` streams progress to stderr. It does not dump the per-step JSON
contract afterward — that duplicated CI logs and agent context. Scripts that
need the object can pass `--json`. Passing steps omit `output`; failed steps
include a truncated excerpt.

HAR records CLI and MCP verification as run JSON and records the exact Git tree state
for full verification. A later source edit invalidates that validation.

## Install the commit gate

Init and maintain now offer to install the gate according to the user's onboarding
preferences. Configure that default once:

```bash
har preferences configure
```

Install or inspect it directly at any time:

```bash
har hooks install
har hooks status
```

HAR installs pre-commit and post-commit hooks:

- pre-commit hashes the staged change batch and compares it with successful full
  validation;
- post-commit associates the new commit SHA with that validation.

Git shares one hooks directory across every worktree of a clone, so the managed
hook blocks only run where the gate is enabled. Installing from the main checkout
enables it for every worktree, HAR slots included. Installing from a linked
worktree enables it for that worktree only; the others run the shared hook as a
no-op. Pass `--scope all-worktrees` or `--scope worktree` to choose explicitly.
`har hooks uninstall` uses the same default scope, and removes the shared hook
blocks once no worktree has the gate enabled. When `core.hooksPath` is set (for
example by husky), HAR leaves that directory alone unless you pass `--force`, and
prints the blocks to paste into your managed hooks; those run wherever your hooks
manager runs them.

The gate is intentionally based on content, not timestamps or branch names.

## Configure policy

In `.har/stages.json`:

```json
{
  "commitGate": {
    "enabled": true,
    "mode": "block",
    "scope": "worktrees"
  }
}
```

`mode` can be `block` or `warn`. `scope` can be `worktrees` or `all`; the default
worktree scope enforces agent sessions while warning in ordinary checkouts.

## Correct sequence

```bash
har env verify 1 --full
git add -A
git commit -m "fix: explain the validated change"
```

Stage everything that was verified. A partially staged tree is a different batch
and should not pass the gate. Never bypass hooks to force an agent commit; run the
required validation against the intended state.

## Factory Commits proofs

Setup, levels, pushing notes and squash merges are covered in
[Record Factory Commits proofs](/docs/guides/factory-commits/). In short:

HAR can record its validations as [Factory Commits](https://github.com/os-factory/factory-commits)
proofs in git. HAR builds a `factory-run` predicate from each full validation.
The `git-factory` executable (`HAR_FACTORY_PROOF_BIN`, else `PATH`) builds the
statement and writes notes, trailers and verification. The mode is set per
repository in the main checkout's `.har/harness.env` (slot worktrees use it too):

```bash
HAR_FACTORY_PROOF=notes            # off | notes | notes+trailers (unset: notes, local only)
```

- Unset (the 2.0 default): local notes when `git-factory` is installed, silent
  when it is not. `har hooks install` leaves git config alone.
- `off` changes nothing.
- `notes`, set explicitly:
  - every `har env verify --full` attests the validated tree, stored next to
    the validation record;
  - post-commit adds that attestation to `refs/notes/factory` on the new commit;
    when HEAD already has the verified tree (re-verify after a rebase or amend),
    verify adds it to HEAD's note itself;
  - `har hooks install` runs `git factory setup` (fetch refspec,
    `notes.rewriteRef`), and `har hooks uninstall` undoes it.
- `notes+trailers`: everything in `notes`, plus a managed commit-msg hook that
  adds `Work-Unit`, `Factory-Run` and `Factory-Attestation` trailers for a
  verified tree. Re-run `har hooks install` after changing the mode.

Proofs never block verify or a commit. When `git-factory` fails, or is missing
under an explicit mode, HAR prints one line and carries on. Predicates never contain absolute paths,
prompts, or work-unit titles or URLs.

HAR needs factory-proof 0.2.0 or newer (`npm install -g @osfactory/factory-proof`)
and treats an older `git-factory` as missing; `har hooks status` shows what it found.
Every HAR proof has `environment.trust: self-reported`, in CI too: the agent runs as
the developer, so a proof records what this checkout reports, not an independent
attestation. See [Trust](/docs/guides/factory-commits/#trust-proofs-are-self-reported).

Inspect and verify proofs with `har proof show [rev]` and
`har proof verify [rev|A..B] [--min-level L0|L1|L2|L3] [--allowed-signers <file>] [--json]`.
MCP agents use `har_proof_show` and `har_proof_verify`. Both pass `git factory`
output and exit codes through. The minimum level defaults to L1 for one commit and
for a range.

## Completion

`har env complete 1` reuses the last passing **full** validation whose tree hash
matches the current worktree, then tears the slot down and keeps the session
branch. Verify-before-done already recorded that proof — complete does not
re-run the suite by default.

If the tree changed after that verify (or there is no matching passing full
validation), complete refuses and tells you to re-run:

```bash
har env complete 1 --verify
```

`--verify` is the previous default: full verification, record validation, then
teardown. Use `har env teardown 1` for cleanup without claiming completion.
`--skip-verify` is a deprecated no-op; skip is already the default.
