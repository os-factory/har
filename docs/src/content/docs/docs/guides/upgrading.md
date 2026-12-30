---
title: Upgrade a harness
description: Update HAR without losing repository-specific adaptations.
---

The installed CLI and the checked-in harness evolve independently. Updating the npm
package gives you new CLI, MCP, run-storage, and bundled-template behavior; it does
not rewrite `.har/`. `har env maintain` does: it merges upstream template changes that
apply cleanly and reports the rest.

:::note
Upgrading a **pre-1.0** harness to HAR 1.0? That is a one-time shape change
with its own guided flow — see [Migrating to 1.0](/docs/guides/migrating-to-1-0/).
Upgrading to HAR 2.0? It changes one default and removes nothing — see
[Upgrading to 2.0](/docs/guides/upgrading-to-2-0/).
This page covers routine upgrades within the same major version.
:::

## "This harness needs HAR 3"

Your repository's `.har/` was moved to the HAR 3 format, and your installed HAR is
older. Run `har upgrade`, then repeat the command. Nothing was changed.

Until you upgrade, the commit gate cannot check your work: it blocks commits in HAR
worktrees and warns elsewhere. Update HAR in CI too.

## Safe upgrade path

```bash
har upgrade
har env maintain
```

`har upgrade` warns about slots that are still running, then upgrades: they keep the
files the old version generated until `har env teardown <id>` +
`har env launch <id>`. See
[`har upgrade`](/docs/reference/cli/#har-upgrade). Plain
`npm install -g @osfactory/har@latest` still works (and is how you get `har upgrade`
the first time); it just skips the warning. The
first `har env maintain` after an upgrade repeats the warning for running slots.

`maintain` validates the current harness and reports:

- missing bundled files;
- template checksum differences;
- stale or extra files;
- missing port documentation;
- validation errors.

It writes a maintenance bundle and adaptation prompt where changes need review.
Apply the prompt with your coding agent.

### Template changes merge onto your customizations

Init and `--finalize` store the stock templates they recorded in `.har/.base/`
(gitignored, local to your machine). On the next upgrade, `maintain` merges only what changed upstream —
old stock → new stock — into your customized files:

- a change that applies cleanly is written into `.har/` and listed as **merged**;
  review it with `git diff .har/`;
- a change that overlaps your edits is a **conflict**, and its diff in
  `.har/maintain/diffs/` shows only the upstream change, not your whole
  customization.

A harness last finalized by an older HAR, or on another machine (a fresh clone),
has no `.har/.base/` yet: maintain falls
back to diffing your file against the new template and says so. The next
`--finalize` writes the base.

After a manual adaptation, record the new checksums. `--finalize` applies any clean
merge still pending (so the new baseline never skips one) and changes nothing else:
no hooks, Cursor rule or skills are reinstalled, and without `--summary` the
recorded summary is kept.

```bash
har env maintain --finalize --summary "Adopt updated launch and verification scripts"
har env verify 1 --full
```

## Factory lines are now verification pipelines

Only the names changed. Your installed lines keep working as pipelines, and
nothing in `.har/` needs to migrate: `.har/lines/`, `line.json` and the other
files keep their names.

- **CLI (HAR 2.18):** `har line` is now `har pipeline`, and `--line` is now
  `--pipeline`. The old names still work and print a notice on stderr, so
  `--json` output is unchanged. Update scripts and CI when convenient: the old
  names will be removed in a later release.
- **MCP (HAR 2.19):** the eight line tools are renamed (for example
  `har_line_list` is now `har_pipeline_list`, and `har_run_line_gate` is now
  `har_run_pipeline_gate`), and the `line` / `lines` inputs are now
  `pipeline` / `pipelines`. A call that uses an
  old name returns an error that names the new one. Update prompts, skills and
  agent instructions that name the old tools.

The full list of old and new names is in
[Verification pipelines](/docs/guides/verification-pipelines/#what-changed).

## Moving to the verify pipeline

`har env verify` now runs the `verify` pipeline ([Stages](/docs/guides/stages/))
instead of a `verificationStages` list. After you upgrade HAR, the first
`har env maintain` moves a repository's list to that line:

- the list becomes the gate of `.har/lines/verify/`, in the same order:
  stages marked `tier: "quick"` from the `quick` station, the rest from `full`.
  Exactly the listed stages: no default stage is added;
- the pipeline is required up to `full`, so the commit gate needs it, as it needed
  a full verify before;
- `verificationStages` is removed from `stages.json`. `commitGate` and the
  installed hooks do not change.

Commit the `.har/` changes. A change that passed `har env verify --full` before
the upgrade still passes the commit gate and `har env complete`: nobody has to
verify again. Running `maintain` again changes nothing.

Two cases need you:

- **A pipeline already called `verify`.** Maintain renames it to `verify-team`
  (or `verify-team-2`, …) and keeps it required if it was. It prints the
  rename: scripts and CI that run `--pipeline verify` for that line must use the
  new id.
  HAR's own `verify` pipeline (stations `quick` and `full`) is never renamed: when a
  list shows up next to it again, maintain adds the listed stages the pipeline does
  not have yet to its gate, and removes the list.
- **The list names a stage that is not registered.** Maintain leaves the
  repository on its list and prints the ids. Register or remove them in
  `stages.json`, then run `har env maintain` again.

Until you run `maintain`, the list keeps working and `har env doctor` warns
that it is still there.

## Managed integrations

Maintain can add or refresh agent workflows and the Cursor rule:

```bash
har env maintain --agents claude,cursor,codex
har env maintain --cursor-rule
```

Files whose HAR-managed header was removed are treated as user-owned and preserved.

## Proofs are published when the branch is pushed

With [Factory Commits proofs](/docs/guides/factory-commits/) on, proofs used to reach
the remote only when `har env complete` ran `har proof sync` (with
`HAR_FACTORY_PROOF_PUSH=on`), which is after the pull request is merged, long after CI
looked for them. They are now published by a `pre-push` hook, before git sends the
branch: the notes with `HAR_FACTORY_PROOF_PUSH=on`, and the proofs queued for Kerno
when the repository is connected. `HAR_FACTORY_PROOF_PUSH=on` now means "publish
proofs when the branch is pushed"; nothing to change in `.har/harness.env`.

The hook comes with `har hooks install`, so run it once in each clone after the
upgrade (`--managed` again with husky, then commit `.husky/pre-push`):

```bash
har hooks install
har hooks status        # pre-push: installed (publishes proofs …)
```

Until then, `har hooks status` warns that `pre-push` is not installed. `har env
complete` no longer pushes notes for the session; it only publishes the session
branch's proof when the branch is already pushed and its proof never got out.
`har proof publish` publishes the proofs of given commits at any time. See
[Push and fetch notes](/docs/guides/factory-commits/#push-and-fetch-notes).

## Avoid destructive reinitialization

Do not use this on an adapted repository:

```bash
har env init --force
```

It replaces the harness scaffold and can discard custom services, ports, stages,
database setup, and verification logic. `maintain` is the upgrade operation;
`init --force` is only appropriate for deliberate recreation.

## After stack changes

Run maintain whenever the repository gains a service, changes install commands,
moves its primary app, introduces new environment variables, or changes the
definition of done. The checked-in scripts should describe the project as it exists
today, not as it looked when HAR was first installed.
