---
title: "Squawk"
description: "Squawk on the Postgres migrations the slot adds or changes against the base branch"
---

```bash
har env add-plugin squawk
```

This adds a `migration-lint` test stage that runs
[Squawk](https://github.com/sbdchd/squawk) on Postgres migrations. Squawk
catches migrations that lock tables or break a deploy, such as an index
created without `CONCURRENTLY`, a `NOT NULL` column added without a default,
or a column type change that rewrites the table.

The stage lints the files matching `HARNESS_SQUAWK_FILES` (such as
`migrations/*.sql`) that the slot adds or changes against where its branch
left the base branch, counting committed, uncommitted and new files, as CI
lints a pull request's migrations. `HARNESS_SQUAWK_AGAINST` names the base
branch, and `HARNESS_SQUAWK_ALL=1` lints every matching file. Squawk reads the
repo's `.squawk.toml`, and `HARNESS_SQUAWK_ARGS` takes CI's other options,
such as `--pg-version`, `--assume-in-transaction` and `--exclude`. Any finding
fails the stage, and a config Squawk can't load is an error. It joins the
`verify` line at `quick`.

The stage runs the version `HARNESS_SQUAWK_VERSION` names (default 2.77.0), a
`squawk` on PATH or at `HARNESS_SQUAWK_BIN` when it is that version, and
otherwise that version's binary package downloaded once from the npm registry
into `~/.cache/har/squawk` and checked against the SHA-512 the registry
publishes for it. Reports land in `.har/artifacts/migration-lint/`. See
`.har/stages/SQUAWK.md` after install.
