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

## Managed integrations

Maintain can add or refresh agent workflows and the Cursor rule:

```bash
har env maintain --agents claude,cursor,codex
har env maintain --cursor-rule
```

Files whose HAR-managed header was removed are treated as user-owned and preserved.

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
