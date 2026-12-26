---
title: Record Factory Commits proofs
description: Record each full verification as a Factory Commits proof in git notes, then show and verify it.
---

[Factory Commits](https://github.com/os-factory/factory-commits) is an open
convention for recording in git how each change was produced and verified. A proof
says which work unit a change belongs to, which checks ran on the exact tree and
whether they passed. It uses git trailers, git notes and
[in-toto](https://in-toto.io/) statements. HAR is one producer. Any tool that
follows the spec can write or verify the same proofs.

Since HAR 2.0, when `git factory` is installed, every `har env verify --full`
becomes a `factory-run` statement about the verified tree, and the commit of that
tree gets the statement as a note in `refs/notes/factory`. The note stays local
until you push it.

## Levels

Each commit is reported at one level:

| Level | Name | The commit has… |
|---|---|---|
| **L0** | Linked | a `Work-Unit` or `Factory-Run` trailer |
| **L1** | Recorded | a note with a valid statement for its exact tree, verdict `pass` |
| **L2** | Signed | L1, signed by a trusted signer |
| **L3** | Gated | L2, plus a statement from a trusted merge gate |

HAR writes unsigned statements, so HAR-produced commits reach **L1**. L2 and L3 need
a signer and a merge gate, defined in the
[spec](https://github.com/os-factory/factory-commits/blob/main/SPEC.md).

A signature means accountability: it proves the statement was not changed and who
vouches for it, not that the stages ran.

## Trust: proofs are self-reported

Every statement says how far to trust the environment that produced it, in
`environment.trust`:

- **`self-reported`**: the agent could have altered the run or the statement.
- **`independent`**: neither the run nor its signing key was within the agent's reach.

HAR runs verification as the developer, with the agent on the same machine and no
sandbox, so it always writes `self-reported`, in CI too. Read a HAR proof as "this
checkout says these stages passed on this exact tree", not as an independent attestation.
The spec lists these limits, and optional mitigations, in
[§11 Limitations](https://github.com/os-factory/factory-commits/blob/main/SPEC.md#11-limitations).

## Install `git factory`

HAR builds the predicate. The `git-factory` executable does everything else: the
statement, the envelope, notes, trailers and verification. HAR installs it:
`har env launch` and `har hooks install` put `@osfactory/factory-proof@0.4.1` in
`~/.har/factory-proof`, and replace a different version there. They install it only
when the repository sets `HAR_FACTORY_PROOF` to `notes` or `notes+trailers`. A
`git-factory` already on your machine (on `PATH`, or an older copy in
`~/.har/factory-proof`) never turns proofs on and never makes HAR install or upgrade
one.

HAR needs **factory-proof 0.2.0 or newer**, 0.3.0 for carried proofs, and 0.4.0 for
`har proof sync`, publishing notes on push and `har proof verify --wait`. With
0.4.1, a statement that a rebase copied onto the new commit (`notes.rewriteRef`) is
reported and skipped instead of failing the commit. 0.2.0
renamed the trust values, and older and newer versions reject each other's
statements, so HAR treats an older `git-factory` as missing. `har hooks status`
shows the version HAR found.

HAR uses, in order: `HAR_FACTORY_PROOF_BIN`, the copy in `~/.har/factory-proof`, then
`git-factory` on `PATH`. If `HAR_FACTORY_PROOF_BIN` is not executable, HAR treats
`git-factory` as missing and does not fall back. To install an unreleased build, set
`HAR_FACTORY_PROOF_PACKAGE` to any spec npm accepts (a `.tgz`, a directory);
`HAR_FACTORY_PROOF_HOME` moves the install.

## Choose a mode

The mode is set per repository in `.har/harness.env`:

```bash
HAR_FACTORY_PROOF=notes            # off | notes | notes+trailers (unset: off)
```

Proofs are off by default. They are on only when this line says `notes` or
`notes+trailers`. `har onboard` and `har env maintain` explain the modes, ask, and
write the pipeline (`--proofs off|notes|notes+trailers` answers without asking).

HAR reads the mode from the main checkout's `.har/harness.env`, also inside slot
worktrees. Set it there once: verify, the commit hooks and `har hooks status` in every
slot use the same mode, even when a worktree's own copy of `harness.env` lacks the line.
The stage list and the policy digest in a slot's proof come from the slot's own tree
instead, so the proof describes the configuration that tree carries (the main
checkout's copy is used only when the slot has no `.har/stages.json`).

- **Unset (the default)** is `off`, whatever is installed on the machine. The launch
  banner says `git factory: skipped (proofs not enabled; enable with
  HAR_FACTORY_PROOF=notes in .har/harness.env)`.
- **`off`** turns proofs off: no attestation, no note, and nothing installed.
  `har hooks install` removes the proof setup HAR added under an earlier mode (see
  [Turn proofs off](#turn-proofs-off)).
- **`notes`** writes a note for each commit of a verified tree.
  `har hooks install` also runs `git factory setup`, which adds a fetch refspec that
  brings the remote's notes into the tracking ref
  `refs/notes/remotes/<remote>/factory` (never over your own `refs/notes/factory`),
  and sets `notes.rewriteRef` so notes survive a rebase. HAR also sets `notes.rewrite.amend false`
  (when `refs/notes/factory` is the only rewritten ref and the repo has no value of its own):
  an amended commit gets its own proof from the `post-commit` hook, and git copying the old
  note onto it would make the note unreadable. When `git-factory` is missing, HAR prints a one-line hint.
- **`notes+trailers`** does the same, and adds a `commit-msg` hook that writes
  `Factory-Run` and `Factory-Attestation` trailers on commits of a verified tree,
  plus a `Work-Unit` trailer when the verify ran in a slot bound to a work unit
  (see [Bind a work unit](#bind-a-work-unit)). `Factory-Run` names the run and its
  verification trace: `Factory-Run: <run-id>; trace=<trace-id>`. Trailers rewrite
  commit messages, so they are never on by default.

The `post-commit` hook writes the notes, so install, or re-install, the commit hooks:

```bash
har hooks install
```

Re-run `har hooks install` after changing the mode. `har hooks uninstall` removes the
hooks and the git config `git factory setup` added.

### Turn proofs off

```bash
har proof disable
```

This sets `HAR_FACTORY_PROOF=off` in `.har/harness.env` (commit that change) and
removes what HAR added for proofs, printing each item:

- the notes fetch refspec of each remote (`+refs/notes/factory:refs/notes/remotes/<remote>/factory`,
  or an older one into `refs/notes/factory`);
- `notes.rewriteRef` for `refs/notes/factory`, and HAR's `notes.rewrite.amend false`;
- the `commit-msg` trailer hook: HAR's worker, and HAR's block in the `commit-msg` git
  runs or in husky's `.husky/commit-msg` (the rest of that file is kept).

It never touches `refs/notes/factory` or any note. Setting `HAR_FACTORY_PROOF=off`, or
removing the pipeline, and re-running `har hooks install` (or `har env maintain`, when it
reinstalls the hooks) does the same; `har hooks status` lists what is left until then.
Going from `notes+trailers` to `notes` removes only the trailer hook.

With husky or another manager that sets `core.hooksPath`, `har hooks install` still
runs `git factory setup`, but the hooks that write proofs (`post-commit`, and
`commit-msg` for trailers) are not active until the managed hooks call HAR's
workers. Run `har hooks install --managed` for husky, or add the printed blocks; see
[Husky and other managed hooks](/docs/guides/verification/#husky-and-other-managed-hooks-corehookspath).
`har hooks status` shows the mode and whether it comes from `harness.env` or the
default (off).

## What happens on verify and commit

1. `har env verify 1 --full` records the validation as usual. HAR then builds a
   `factory-run` predicate from it (stage ids, statuses, durations, verdict, and the
   work unit and attempt when the slot is bound to one) and calls
   `git factory attest`. The attestation is stored next to
   the validation record, in `.har/validations/<tree>.attestation.json`. When the
   repository is connected to Kerno, the proof is sent there at once, pushed or not,
   so it is there before the pull request and its CI exist.
2. You commit the verified tree. With `notes+trailers`, the `commit-msg` hook adds
   the trailers first.
3. The `post-commit` hook adds the attestation to the new commit's note in
   `refs/notes/factory`.
4. You push the branch. The `pre-push` hook publishes the note first (with
   `HAR_FACTORY_PROOF_PUSH=on`) and sends to Kerno any proof of the pushed commits
   still queued (offline at verify time, for example); see
   [Push and fetch notes](#push-and-fetch-notes).

If HEAD already has the verified tree when the full verify passes, HAR adds the
attestation to HEAD's note right away and prints
`har: factory note sha256:… added to HEAD <sha>`. This happens when you re-verify after
a rebase or an amend: the rewritten commits have no proof, and no commit follows to run
the `post-commit` hook. HAR only notes HEAD, not older commits in the branch. If HEAD's
note already holds a passing attestation for that tree, HAR leaves it alone, so repeated
verifies (for example `har env complete --verify`) do not grow the note. A working tree that differs from
HEAD gets no note until you commit it. When that HEAD is already on its upstream branch
(you verified after pushing), HAR also publishes its proof right away, since no later
push will.

The first harness commit is the same shape. [Quick start](/docs/getting-started/quick-start/)
commits `.har/` before any full verify, because a session worktree is cut from HEAD
and would otherwise miss an untracked harness. That setup commit is made in the
main checkout, where the commit gate only warns, so it gets no trailers and
`har proof verify` reports level **none**. A later full verify of that exact tree
adds the note to HEAD through the path above, which can raise the commit to L1.
Trailers stay absent.

If you [send telemetry to a backend](/docs/guides/otlp-backends/), the same verify
also emits a verification trace whose `factory.run.id` and `factory.git.tree` match
the proof's run id and tree.

Each verify is its own factory run, with its own run id, stage logs and trace. Verify
the same tree twice and you get two runs: a failed verify stays on record next to the
passing one that followed it. The commit binds the tree's **latest** verify, so the
note, the `Factory-Run` and `Factory-Attestation` trailers and the proof's `run.id`
name the run that passed. Re-verifying a tree that is already committed starts a new
run too, but leaves the commit's note alone when it already holds a passing proof for
that tree.

Only a passing full validation of the exact committed tree gets a note or trailers.
Commit a different tree, or commit after a failed verify, and nothing is added.

## Proofs for verification pipelines

Each `har pipeline gate` run that runs stages gets its own proof, in the same modes and
with the same fail-open rules as a verify:

- its policy is `line:<line>/<station>` (for example `line:security/scan`), and the
  policy's required stages are every stage the station's gate needs. The policy hash
  is a hash of the pipeline's program, the same hash HAR sends Kerno for the pipeline;
- its run id is the gate run's id (`.har/line-gates/`);
- the attestation is stored next to the pipeline's result for the tree, in
  `.har/validations/<tree>.<line>@<station>.attestation.json`.

The `verify` pipeline is the exception: in a slot, a run of it is a verify, whichever
command runs it. `har pipeline gate --agent <id>` up to `full` records what
`har env verify <id> --full` records (the full verification the commit gate reads,
and the `har-verify-full` proof); up to `quick`, a quick verify. Such a run gets no
`line:verify/…` proof. Any other run of the pipeline is an ordinary pipeline run, with a
`line:verify/<station>` proof: one without `--agent`, one at a station after `full`,
or one in a repo that still has a `verificationStages` list (verify runs the list
there, not the pipeline).

The `post-commit` hook adds one statement to the commit's note for each proof of its
tree: the full verify's (`har-verify-full`), then each team line that passed a station
on that tree. Pipeline proofs only go **with** the full verify's: every statement in a
note counts toward its [level](#levels), so a note holding only a pipeline proof
would read as L1 for a commit no full verify ever passed. A tree that only passed
other pipelines gets no note.

A failed pipeline run is attested, but never added to a note. A pipeline run that reused an
earlier pass on the same tree (`already passed on this tree`) makes no new proof: the
commit gets the proof of the run it reused. Personal pipelines are never added to a note.
As with verify, a run on a tree that HEAD already has adds its proof to HEAD's note
right away, once that note holds the full verify's proof (a pipeline proof made before it
goes in together with it), unless the note already holds a passing proof of the same
pipeline and station for that tree.

Trailers come from the full verify only.

Each team pipeline run is also sent to Mission Control and HAR HQ as its own factory run,
with its line, station and policy, and carries its proof when one was attested. A
`verify` pipeline run is sent as the verify it is: policy `har-verify-full`, or
`har-verify-quick` up to `quick`.

## Bind a work unit

A proof names a work unit, and the attempt that worked on it, **only when the slot
is bound to a work unit**. A slot launched without `--work-id` and never bound writes
proofs with no `workUnit` in the predicate, and with `notes+trailers` its commits get
no `Work-Unit` trailer. The proof is still valid, and a commit of the tree still
reaches L1.

Bind at launch:

```bash
har env launch 1 --work-id widget-123 --work-source github \
  --work-url https://github.com/acme/widget/issues/123
```

Or bind a slot that is already running (from its work dir, or pass the slot id):

```bash
har env work-bind 1 --work-id widget-123 --work-source github
```

Each binding starts an attempt, and the attempt id goes into the predicate next to
the work unit:

```json
"workUnit": { "id": "widget-123", "source": "github", "attemptId": "a09efc28-e0d4-499d-b971-33199910a125" }
```

The binding applies to the next verify, not to proofs already written: after
`har env work-bind`, re-run `har env verify 1 --full` before you commit. With
`notes+trailers`, the commit then carries a `Work-Unit` trailer, written
`<source>:<id>` (or `<id>` alone when the unit has no source):

```text
feat: add saved filters

Work-Unit: github:widget-123
Factory-Run: c10994f4-c61c-482a-9e97-81909b92674c; trace=bd351a96de9020245482cb7e5eab946c
Factory-Attestation: sha256:539c4170b4fcf72bdbf4d158c9e15a31df16bbddaa7b3f9e219d77793343d8dc
```

The trailer carries the work unit only. The attempt is in the attestation, in the
note.

HAR says when a proof will be unattributed. A full verify that writes a proof with no
work unit prints one line:

```text
har: proof has no work unit — bind one with `har env work-bind 1 --work-id <id>`, then re-run `har env verify 1 --full`
```

Under `notes+trailers`, `har env launch` without `--work-id` also says that the slot's
commits will carry no `Work-Unit` trailer. MCP agents get the verify pipeline as
`proofHint` from `har_run_verification`.

## Show and verify proofs

```bash
har proof show                        # note and trailers on HEAD
har proof show <rev> --json
har proof verify                      # HEAD, must reach L1
har proof verify main..HEAD           # every commit in a range, each must reach L1
har proof verify --min-level L2 --allowed-signers .github/allowed_signers
```

Both commands pass `git factory show` and `git factory verify` through. `--json`
prints `git factory`'s JSON as is. Exit codes come from `git factory`: `0` ok, `1`
verification failed (a commit below `--min-level`, or problems found), `2` usage or
environment error, including a missing `git-factory`. HAR always passes
`--min-level`, L1 unless you choose another level, for one commit and for a range
alike. A range with one unproven commit fails. (`git factory verify` on its own applies
no minimum to a range.) The lowest level you can pass is `L0`.

For one commit, both commands also list the proofs in its note and what each one
is for: the verify (`har-verify-full`) or a pipeline and station (`line security/scan`),
with its verdict and run id. HAR reads that list from the note itself. It is not part
of `--json`, which stays `git factory`'s output; MCP returns it as `proofs`. Whether
the proofs hold is still `git factory verify`'s call, and it does not check each
proof's verdict: a commit whose note also holds a failed proof can still reach L1.

MCP agents use `har_proof_show` and `har_proof_verify` (`covers`, `waitSeconds`).

### In CI: skip the tests a proof already ran

A passing full verify already ran your tests on the exact tree CI checks out. CI can
ask whether that run stands in for its own:

```bash
har proof verify "$SHA" --covers har-verify-full:unit-tests --wait 60s --json > proof.json
jq -r .covers proof.json     # true: the head's own proof covers unit-tests
```

`--covers <policy>[:<stage>]` holds only when the proof verifies **and** the commit's
note has a `factory-run` attestation for the commit's own tree with verdict `pass`, that
policy (HAR's full verify writes `har-verify-full`) and that stage `passed`. A proof
carried across a rebase, or a note a rebase copied from an earlier head, never covers:
it attests another tree. Otherwise `verify` exits `1` and `coverage.reason` says which
rule nothing passed.

Pushing notes starts no workflow, so CI can start before the proof lands.
`--wait 60s` handles that: while the proof is missing (or does not cover), it fetches
the remote's notes, merges them into `refs/notes/factory` as
`har proof sync --no-push` does, and checks again every few seconds. It returns as soon
as the proof qualifies, says what it waited for and how long, and once the time runs
out exits as it would have without `--wait`. CI checkouts do not fetch notes, so
`--wait` also brings them in on the first round.

A passing full verify also sends its proof to Kerno when the repository is connected, so
CI can read it there when the notes were never pushed. Give the job a portal API key:

```yaml
env:
  HAR_PORTAL_TOKEN: ${{ secrets.HAR_PORTAL_TOKEN }}   # unset: notes only
```

Kerno is only a second place to read from: every envelope is checked on the runner by the
same `git factory verify`, and a key that is missing or rejected leaves the notes' answer.
Pull requests from forks get no secrets, so they use the notes.

## Push and fetch notes

Git does not push or fetch notes by default, and pushing `refs/notes/factory` starts
no CI workflow: a check that ran before the notes arrived stays red. So HAR publishes
a commit's proof **when its branch is pushed, before the branch reaches the remote**.
Record it once in `.har/harness.env` (`har onboard` and `har env maintain` ask, or
`har env maintain --proofs-push`):

```bash
HAR_FACTORY_PROOF_PUSH=on          # publish proofs when a branch is pushed (unset or off: notes stay local)
```

With proofs on, `har hooks install` adds a `pre-push` hook (with husky, `--managed`
adds it to `.husky/pre-push`). On `git push`, for each branch in the push, it takes the
pushed commits the remote does not have yet that carry a local proof, and publishes
those proofs first:

- **Notes**, with `HAR_FACTORY_PROOF_PUSH=on`: the fetch, merge and push of
  `har proof sync`, retried when the remote moved. Git runs `pre-push` before it sends
  the branch, so the note is on the remote before CI starts.
- **Kerno**, when the repository is connected: the proofs of those commits still
  queued for it are sent now, instead of by a later command. Usually there are none:
  a passing full verify already sent its proof. Notes wait for the push because they
  are public on the remote: a verified commit you amend or drop never gets one there. The connection and the
  repository's scope decide, as for anything else sent there.

The hook never blocks the push. It has a time limit (8 seconds,
`HAR_PROOF_PUBLISH_TIMEOUT=<seconds>` to change it); offline, unreachable or too slow,
it prints one warning line and the push goes on, and CI then runs without the proof.
It does nothing, and reaches nothing on the network, when proofs are off or when the
notes stay local and nothing is queued for Kerno. `git push --no-verify` skips it.
`har hooks status` shows whether it is installed: hooks installed by an older HAR have
none until you run `har hooks install` again.

Two more moments publish on their own: a passing `har env verify --full` whose HEAD
(with the verified tree) is already on its upstream branch, since no later push will
run the hook; and `har env complete`, for the session branch's proof when the branch
is on its upstream but its proof never got out (pushed with `--no-verify`, or before
the hook was installed). Nothing else waits for `complete`.

To publish without pushing:

```bash
har proof publish               # HEAD's proof: notes (HAR_FACTORY_PROOF_PUSH=on) and Kerno
har proof publish main~2 main   # these commits
har proof publish --remote upstream --timeout 20 --json
```

It is safe to run twice: notes already on the remote and proofs already sent are not
sent again. It exits `1`, with a warning per problem, when something could not be
published. MCP agents have `har_proof_publish`, but should not need it.

`har proof sync` remains the full round trip, for every note rather than a few
commits':

```bash
har proof sync                  # fetch the remote's notes, merge them into yours, push
har proof sync --no-push        # fetch and merge only
har proof sync upstream         # another remote (default: origin)
har proof sync --json           # git factory sync's JSON output
```

`har proof sync` and `har proof publish` run `git factory sync` with the `git-factory`
HAR manages (factory-proof 0.4.0 or newer), so you do not need factory-proof on your
`PATH`. They need proofs enabled: with `HAR_FACTORY_PROOF` unset or `off` they say so
and install nothing. If you installed factory-proof yourself, `git factory sync` does
the same thing. Anyone with access to the repository can read pushed notes, teammates
and CI see them only after their own sync, and hosts do not show notes in their web UI.

`sync` fetches the remote's notes into the tracking ref
`refs/notes/remotes/<remote>/factory`, merges them into your `refs/notes/factory`
and pushes the result without force. The merge keeps the notes already on the
remote: when both sides annotate the same commit, it combines the two notes into one
(every attestation from both, de-duplicated by digest). If the remote moved while it
ran, it starts over. It is safe to run again, and it never deletes or rewinds
`refs/notes/factory`, locally or on the remote. If either side's note is not a valid
note document, it stops before changing anything and names the commit.

A plain `git fetch` brings the remote's notes into the tracking ref only, so it no
longer touches your local notes. Verifiers read `refs/notes/factory` alone: in a
fresh clone, run `har proof sync --no-push` before `har proof verify`.
`git factory verify` and `show` name that command when a commit's note is only in
the tracking ref.

Do not `git push origin refs/notes/factory` by hand: when the remote already has
notes, the push is rejected. Older factory-proof versions configured a forced
`+refs/notes/factory:refs/notes/factory` refspec, so a fetch replaced your local,
unpushed notes with the remote's. Re-run `har hooks install` (or
`git factory setup`) after upgrading: it replaces that refspec with the tracking one.

On shared branches the spec recommends that only the merge gate pushes notes.

## Squash merges

A statement names a git **tree**, not a commit. Squash, rebase and amend often keep
the tree, so the proof still applies. But the note stays on the commit it was
attached to, and a squash creates a new commit:

- If the branch was up to date with its base, the squash commit has the verified
  tree. A gate (or you, with `git factory note add <commit> --attestation <file>`)
  can copy the attestation onto it.
- If the base moved, the merged tree differs from everything verified, and the
  proof does not apply. Re-verify the merged tree.

To keep merged commits provable, require branches to be up to date before merging,
or use a merge queue. The
[merge gate extension](https://github.com/os-factory/factory-commits/blob/main/extensions/merge-gate.md)
describes the full L3 flow.

## Rebases and stacked pull requests

A rebase onto a base that moved gives every rebased commit a new tree, so each one
loses its proof, even when the change is the same. By default this is final: the
rebased tree was never run, and `har proof verify` reports it below L1. Re-verify it.

For stacks of pull requests that is one full verify per pull request after each
sync. When the change itself did not change, you can **carry** the proof instead:

```bash
har proof carry <old-head> --base origin/main           # onto HEAD
har proof carry <old-head> <new-head> --base lower-pr --old-base <old-lower-head>
har proof verify --accept-carried                       # L1 (carried from <old-head>)
```

`har proof carry` wraps `git factory carry`. It compares the change of the old commit
against its base with the change of the rebased commit against its base, using
`git patch-id`. When they match, and the old commit has a passing proof, it writes a
carried proof to the local note on the rebased commit. It refuses when the change
differs, for example after a conflict resolution. A proof carried a second time
still points at the original run.

A carried proof is a separate claim, not a run:

- `har proof verify` ignores it unless you pass `--accept-carried`. Your CI decides
  whether to accept it.
- It never counts above L1, even when the original proof was signed.
- The verify output names the original commit (`carriedFrom`), so reviewers can tell
  it from a run on this tree.

It proves only that the change is the same as one that passed. The change together
with the new base was never run. Carried proofs need `git-factory` 0.3.0 or newer.
See the
[carried proof extension](https://github.com/os-factory/factory-commits/blob/main/extensions/carried-proof.md).
MCP agents use `har_proof_carry`, and `acceptCarried` on `har_proof_verify`.

## Privacy

History is permanent and often public. A HAR proof contains:

- the repository URL, with credentials stripped;
- the tree hash, the HAR validation id and its start and end times;
- when the slot is bound to a work unit: the work unit id and tracker (for example
  `github`), and the attempt id;
- the verify policy (`har-verify-full`) and a hash of what defines it: the `verify`
  pipeline's program, or `.har/stages.json` in a repository that still lists
  `verificationStages`; or for a pipeline run its policy (`line:<line>/<station>`) and a
  hash of its program; and each
  stage's id, kind, status and duration;
- the HAR version and whether it ran locally or in CI.

It never contains prompts, agent output, stage logs, file contents, absolute
paths, or work unit titles or URLs.

## Fail-open

Proofs never block verify, a commit or a launch. When `git-factory` fails, HAR
prints one line and carries on. A missing `git-factory` also gets one line when you
set the mode explicitly, and none under the default. The commit is made without a note, and
the validation is recorded as usual. Install `git-factory` and re-run
`har env verify --full` before your next commit to get a proof for it.

See also [Verification & commit gate](/docs/guides/verification/#factory-commits-proofs).
