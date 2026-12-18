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

Every `har env verify` is a new **factory run**: its own run id, its own stage logs
in `.har/artifacts/<factory-run-id>/` and its own verification trace, even when the
tree was verified before. A failed verify followed by a passing one of the same tree
(for example after a [verification pipeline](/docs/guides/verification-pipelines/) gate) is two runs,
and both reach Mission Control and every other receiver. The validation record of a
tree points at its **latest** run: that is the verify the commit gate checks, and
the run a commit of that tree binds to, in its proof and trailers.

`har env verify <id> --full` is the way to verify a change: it runs the `verify`
pipeline up to `full`, then every other required line. To run one line on its own, use
`har pipeline gate`; a run of the `verify` pipeline with `--agent <id>` is recorded as a
verify, exactly as `har env verify` records it.

## Install the commit gate

The gate's choice (`off`, `warn` or `block`) lives in `.har/stages.json`, which
you commit. Its hooks do not: git keeps hooks per clone and never shares them. So
HAR installs them wherever the committed config records `warn` or `block` as chosen
(`"recordedBy"`, see [Configure policy](#configure-policy)) and this clone has none:

- `har onboard` and `har env maintain` install them when you choose `warn` or
  `block`, and when the gate was chosen earlier (by a teammate, on another clone,
  or by an earlier HAR): `Commit gate: block (chosen earlier) — installing its
  hooks in this clone`. `har env maintain --finalize` installs none.
- `har env launch` (and MCP `har_launch_environment`) installs them before it
  opens the environment, and says so in one launch line. It never asks. A clone
  whose hooks are already installed sees no change and no extra line. A
  `commitGate` nobody chose yet (the scaffold default, a 1.x harness) gets no
  hooks: launch prints one line saying how to choose.

To keep HAR from installing them on your machine, set the `never` preference
(`har preferences configure`), or pass `--commit-gate never` to onboard or
maintain. To turn the gate off for everyone, record it:
`har env maintain --commit-gate off`.

Install or inspect them directly at any time:

```bash
har hooks install
har hooks status
```

HAR writes them to this clone's hooks directory (`git rev-parse --git-path hooks`),
which every worktree of the checkout shares:

- pre-commit hashes the staged change batch and compares it with successful full
  validation;
- post-commit associates the new commit SHA with that validation.

A hook already there keeps its content: HAR adds a marked block to it.
`har hooks uninstall` removes the block. When `core.hooksPath` is set (husky), HAR
writes nothing there on launch and prints one line pointing at
`har hooks install --managed` (see below).

The gate is intentionally based on content, not timestamps or branch names.

When the repo marks [verification pipelines](/docs/guides/verification-pipelines/) as required
(`har pipeline require <id>`), the gate also checks that each required pipeline passed on
the same tree, at its required station or a later one: run them with
`har pipeline gate --agent <agentId>` after the full verify. `har env complete`
checks the same, and `complete --verify` runs the required lines after the verify.
A repo with no required pipeline commits exactly as before.

A repository onboarded with a HAR that has the `verify` pipeline gets that line, required
up to `full`, instead of a `verificationStages` list. There, `har env verify <id>
--full` is all the gate needs: it runs the `verify` pipeline up to `full`, records
the result for the tree, then runs every other required line.

### Husky and other managed hooks (`core.hooksPath`)

When `core.hooksPath` is set, git runs hooks only from that directory, not
`.git/hooks`. Husky sets it: v9 to `.husky/_`, a relative path that each worktree
resolves against its own root and that `husky` generates on install, so it may not
exist yet. HAR does not write into such a directory unless you ask it to.

`har hooks install` always installs the workers (`har-pre-commit`, `har-post-commit`
and, for `notes+trailers`, `har-commit-msg`) in `<git-common-dir>/hooks`, which every
worktree shares, and always runs the Factory Commits proof setup. Under a managed
`core.hooksPath` it then reports which hooks are **not active** and prints the block
for each one; it does not fail.

With husky, let HAR add the blocks to husky's tracked hooks:

```bash
har hooks install --managed      # appends a HAR block to .husky/pre-commit, post-commit (and commit-msg)
git add .husky && git commit -m "chore: run the har commit gate from husky"
```

Each block calls `"$(git rev-parse --git-common-dir)/hooks/har-<hook>"` only when
that worker exists, so the same tracked files work in every worktree and do nothing
in a clone without HAR. Re-running is idempotent; `har hooks uninstall` removes the
blocks (commit that change too). `har hooks status` names the file each hook runs
from, and says when `core.hooksPath` keeps the gate from running.

For another hook manager, add the printed blocks to its pre-commit, post-commit
and, with `notes+trailers`, commit-msg hooks. `--force` writes into the
`core.hooksPath` directory itself, which a manager like husky regenerates.

The workers re-enter the `har` that installed them and fall back to `har` on
`PATH`, then `node_modules/.bin/har`, when that one is gone (for example after a
Node version manager moves it). If none is found they skip with a notice and
never block the commit.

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
`"enabled": false` turns the gate off.

`har onboard` and `har env maintain` ask for the gate (`off`, `warn` or `block`)
when nobody chose it yet, and record the answer with `"recordedBy": "onboard"` or
`"maintain"`. From then on `har env maintain` never changes the gate unless you
pass `--commit-gate off|warn|block`; it only installs the hooks of a `warn` or
`block` gate that this clone lacks. A gate set to `"enabled": false` by hand counts
as chosen too. `har env init` records `"enabled": false` when you decline the hooks
(or your preference is `never`), so the committed config never says the gate is on
when nobody chose it.

## Correct sequence

```bash
har env verify 1 --full
git add -A
git commit -m "fix: explain the validated change"
```

Stage everything that was verified. A partially staged tree is a different batch
and should not pass the gate. Never bypass hooks to force an agent commit; run the
required validation against the intended state.

### Commits past the gate are recorded

A human can get past the gate in two ways, and while the gate is on HAR records
both:

```bash
HAR_SKIP_GATE=1 HAR_SKIP_GATE_REASON="hotfix for the outage" git commit -m "…"
git commit --no-verify -m "…"
```

`HAR_SKIP_GATE=1` needs a reason: where the gate would warn or block, the
pre-commit hook refuses it without `HAR_SKIP_GATE_REASON`. Where the gate lets the
commit through anyway, `HAR_SKIP_GATE=1` changes nothing and nothing is recorded.
`--no-verify` skips the pre-commit hook altogether, so HAR cannot ask for a reason
or refuse the commit: those records never carry one, by design.

The post-commit hook writes one record per commit the gate would have warned
about or blocked, under `.har/gate-skips/` in the main checkout: the commit, its
tree, branch, author (as written in the commit, so it matches what the git host
reports), commit time, how it got past (`skip-env`
or `no-verify`) and the reason, plus the slot's agent and work unit when the
commit was made in one. A `--no-verify` commit is one the pre-commit gate never
let through: git still runs post-commit. Initial and merge commits, and commits
made by rebase, cherry-pick or revert, are not recorded, since the gate does not
check them either. Kerno gets each record as a `CommitGateSkip`, and again when
the repository is chosen for it.

Hooks installed before HAR recorded skips never run the pre-commit check for
`HAR_SKIP_GATE=1`, so they cannot ask for a reason. `har env launch`,
`har env verify` and `har env maintain` update HAR's block in the clone's hooks
directory; a block in husky's tracked `.husky/` files is a change to commit, so
they print `har hooks install --managed` for it instead. A commit made through an
outdated block before then is still recorded, without a reason.

The first harness commit is the exception: it lands in the main checkout before a
slot exists, so it has no proof yet. See
[Quick start](/docs/getting-started/quick-start/#2-adapt-then-commit-the-harness).

## Run HAR in CI

CI runs the same full verify as a developer: `har env verify <id> --full` runs
the `verify` pipeline up to `full`, then every line you marked with
`har pipeline require`, and fails when any of them fails:

```yaml
name: Verify
on: pull_request
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm install -g @osfactory/har
      # --no-worktree: run the stages in this checkout, where the dependencies are installed.
      - run: har env launch 1 --no-worktree
      - run: har env verify 1 --full
```

To run one line that is not required, name it and the station to run up to:
`har pipeline gate S1 --pipeline usage-integrity --agent 1`. Call `har pipeline gate`
rather than a station's script: HAR exports the slot environment the stages
need, records the run, and applies the same rules as on a developer's machine.

How CI checks pipelines is a setting in `.har/stages.json`:

```json
{
  "ci": { "lines": "rerun" }
}
```

`rerun`, the default and for now the only value, runs every line in CI (in
`har env verify --full` and in `har pipeline gate`) and never takes a pass recorded
earlier for the same tree. HAR knows it is in CI
from the `CI` environment variable, which GitHub Actions and most CI services
set. A value that checks the pipelines' [proofs](#factory-commits-proofs) instead
of running them again is planned.

When `har pipeline gate` runs in CI and the repository has no required pipeline (it
still lists `verificationStages`, or nothing is required), nothing runs: HAR
prints a warning and the step passes. To make that a failure, set
`"ci": { "lines": "rerun", "requireLines": true }`. A repository on the
`verify` pipeline always has `verify` required, so it never gets here.

## Factory Commits proofs

Setup, levels, pushing notes and squash merges are covered in
[Record Factory Commits proofs](/docs/guides/factory-commits/). In short:

HAR can record its validations as [Factory Commits](https://github.com/os-factory/factory-commits)
proofs in git. HAR builds a `factory-run` predicate from each full validation.
The `git-factory` executable (`HAR_FACTORY_PROOF_BIN`, else the copy HAR installs in
`~/.har/factory-proof`, else `PATH`) builds the
statement and writes notes, trailers and verification. The mode is set per
repository in the main checkout's `.har/harness.env` (slot worktrees use it too):

```bash
HAR_FACTORY_PROOF=notes            # off | notes | notes+trailers (unset: off)
```

- Unset (the default) or `off`: no proofs. Nothing is attested, noted or installed,
  even when a `git-factory` is on the machine. `har hooks install` removes the proof
  setup an earlier mode added (fetch refspec, `notes.rewriteRef`, the trailer
  `commit-msg` hook) and keeps the notes; `har proof disable` sets `off` and does
  the same.
- `notes`:
  - every `har env verify --full` attests the validated tree, stored next to
    the validation record;
  - post-commit adds that attestation to `refs/notes/factory` on the new commit;
    when HEAD already has the verified tree (re-verify after a rebase or amend),
    verify adds it to HEAD's note itself;
  - `har hooks install` runs `git factory setup` (a fetch refspec into the
    tracking ref `refs/notes/remotes/<remote>/factory`, `notes.rewriteRef`), and
    `har hooks uninstall` undoes it;
  - `har hooks install` also adds a `pre-push` hook: on `git push`, it publishes
    the pushed commits' proofs before the branch (notes with
    `HAR_FACTORY_PROOF_PUSH=on`, Kerno when connected), never blocking the push.
    `har proof publish` does the same without a push; see
    [Push and fetch notes](/docs/guides/factory-commits/#push-and-fetch-notes).
- `notes+trailers`: everything in `notes`, plus a managed commit-msg hook that
  adds `Factory-Run` and `Factory-Attestation` trailers for a verified tree, and a
  `Work-Unit` trailer when the slot was bound to a work unit (`--work-id` at
  launch, or `har env work-bind`). Re-run `har hooks install` after changing the
  mode.

A proof names a work unit and an attempt only when the slot is bound to one. A full
verify that writes a proof with no work unit says so in one line; see
[Bind a work unit](/docs/guides/factory-commits/#bind-a-work-unit).

Proofs never block verify or a commit. When `git-factory` fails, or is missing
under an explicit mode, HAR prints one line and carries on. Predicates never contain absolute paths,
prompts, or work-unit titles or URLs.

Under `notes` or `notes+trailers`, HAR installs factory-proof 0.4.1 in
`~/.har/factory-proof` on `har env launch` and `har hooks install`, needs 0.2.0 or newer, and treats an older `git-factory` as
missing; `har hooks status` shows what it found.
Every HAR proof has `environment.trust: self-reported`, in CI too: the agent runs as
the developer, so a proof records what this checkout reports, not an independent
attestation. See [Trust](/docs/guides/factory-commits/#trust-proofs-are-self-reported).

Inspect and verify proofs with `har proof show [rev]` and
`har proof verify [rev|A..B] [--min-level L0|L1|L2|L3] [--allowed-signers <file>] [--covers <policy>[:<stage>]] [--wait <duration>] [--json]`
(`--covers` and `--wait`: see [In CI](/docs/guides/factory-commits/#in-ci-skip-the-tests-a-proof-already-ran)).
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
