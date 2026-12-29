# Squawk migration lint: authoring & adaptation guide

The `migration-lint` stage runs [Squawk](https://github.com/sbdchd/squawk) on
the Postgres migrations the agent's change adds or edits, and fails when
Squawk would fail the repo's CI. Squawk catches migrations that lock tables or
break a deploy: an index created without `CONCURRENTLY`, a `NOT NULL` column
added without a default, a column type change that rewrites the table, a
statement without a lock timeout. Migrations already on the base branch have
run in production, so CI lints only the ones a pull request adds or changes,
and so does this stage.

## Prerequisite

The stage needs the Squawk version `HARNESS_SQUAWK_VERSION` names (default
2.77.0). It looks for it in this order.

- **`HARNESS_SQUAWK_BIN`**, or **`squawk` on PATH**, used only when it reports
  that version. The stage logs why it skips one at another version.
- **The npm download.** Squawk's GitHub releases list no checksums, and its
  npm packages carry the same binaries. The stage downloads this machine's
  package (`@squawk-cli/<platform>`) from the npm registry once into
  `~/.cache/har/squawk/<version>` (under `$XDG_CACHE_HOME` when that is set),
  and checks it against the SHA-512 the registry publishes for it. Delete the
  folder to download again.

## Running

```bash
./.har/stages/migration-lint.sh <agent-id>
```

The stage expands the globs in `HARNESS_SQUAWK_FILES` in the work dir (one
that matches nothing is noted), keeps the files added or changed since the
slot's branch left the base branch, counting committed, uncommitted and new
files, and runs `squawk --reporter json` on them from the work dir with the
options in `HARNESS_SQUAWK_ARGS`. With no such file it passes and says so.
Squawk reads the repo's `.squawk.toml` (rules to leave out, Postgres version,
paths to skip) and `-- squawk-ignore <rule>` comments as in CI.

The base branch is `HARNESS_SQUAWK_AGAINST`, else `origin/HEAD`, else the
first of `origin/main`, `origin/master`, `main`, `master` that exists.
`HARNESS_SQUAWK_ALL=1` lints every matching file instead.

| squawk exit | Meaning | Stage |
|---|---|---|
| 0 | No finding | pass |
| 1, with findings | Findings, including SQL that doesn't parse (`syntax-error`) | fail |
| 1, no findings | An error, such as a `.squawk.toml` that doesn't load | error |

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/migration-lint/report.json` | The base it compared with, the files linted and every finding |
| `.har/artifacts/migration-lint/squawk.log` | The command, its exit code and Squawk's output |

The stage prints a JSON summary to stdout with `status`, the `version` and
where it came from (`version_from`), the `binary` used, the `mode` (`changed`
or `all`), `against` (branch and commit), the `files` linted,
`findings_count`, `findings_by_level`, `reason`, and the first 50 findings
with rule, level, message, help, file and line. Exit code 0 means pass and 1
means fail or error (`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **Rules.** `excluded_rules` in `.squawk.toml`, or `--exclude` and
  `--include` in `HARNESS_SQUAWK_ARGS`.
- **How migrations run.** `--assume-in-transaction` when the migration tool
  wraps each file in a transaction (most do), and `--pg-version` for the
  production Postgres version. Both change which rules apply.
- **A finding on one statement.** A `-- squawk-ignore <rule>` comment above
  it.
- **An intended exception.** Tell the person which rule fails and why the
  migration needs it, such as a table small enough to lock. Adding an ignore
  comment or excluding the rule is their decision.

## Running it like the repo's CI

When the repo already runs Squawk (a workflow step, `sbdchd/squawk-action`,
`npx squawk-cli`, a Makefile target CI calls), its CI decides how this stage
is set up. This takes priority over any general instruction to make the stage
pass. Copy the CI setup into `.har/harness.env`.

| In CI | Setting |
|---|---|
| The migration paths CI lists changed files for (`git diff ... -- 'migrations/*.sql'`), or the action's `pattern:` | `HARNESS_SQUAWK_FILES="db/migrations/*.sql"` |
| The branch CI compares with (`github.base_ref`, `origin/main`) | `HARNESS_SQUAWK_AGAINST=origin/main`, when it isn't the default |
| CI that lints every migration (`squawk migrations/*.sql` with no changed-files step) | `HARNESS_SQUAWK_ALL=1` |
| `--config`, `--pg-version`, `--assume-in-transaction`, `--exclude`, `--include`, `--exclude-path`, or the action's `pg-version:` and `assume-in-transaction:` | `HARNESS_SQUAWK_ARGS="--assume-in-transaction --pg-version=14"` |
| `squawk-cli@<version>`, the action's `version:`, a pinned image or wheel | `HARNESS_SQUAWK_VERSION=2.63.0` |

`--reporter`, `--debug` and `--stdin-filepath` are refused in
`HARNESS_SQUAWK_ARGS`, as are paths and commands such as `upload-to-github`:
the stage sets the output and passes the files itself.

When CI leaves migrations out (a baseline, an excluded folder), copy that as
`--exclude-path` or a narrower `HARNESS_SQUAWK_FILES`. When CI uses the
action's default version (latest), the stage runs its own default, so pin the
version CI last used when results must match.

Report to the person, without changing it, any CI setup that looks weak, such
as rules excluded that the migrations break, or a step that never fails the
job. When the repo doesn't run Squawk in CI, start with its migration folder,
the defaults, and `--assume-in-transaction` when its migration tool wraps each
file in a transaction.
