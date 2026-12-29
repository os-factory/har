# ShellCheck shell lint: authoring & adaptation guide

The `shell-lint` stage runs [ShellCheck](https://github.com/koalaman/shellcheck)
on every shell script in the agent's work dir and fails when a finding reaches
the failure threshold. ShellCheck catches quoting bugs, unsafe `cd`, unset
variables, bashisms in `sh` scripts and other common shell mistakes (`SC` rules).

## Prerequisite

Either of these:

- **`shellcheck` on PATH.** `brew install shellcheck`, `apt-get install shellcheck`,
  or a binary from [the releases page](https://github.com/koalaman/shellcheck/releases).
  To use a pinned binary that is not on PATH, set `HARNESS_SHELLCHECK_BIN` in
  `.har/harness.env` to its path.
- **Docker running.** Without `shellcheck` on PATH, the stage runs the official
  `koalaman/shellcheck` image (about 10 MB, pulled from Docker Hub on first use)
  with the work dir mounted read-only.

The stage fails fast with install hints when neither is available. ShellCheck
itself sends nothing anywhere.

## Running

```bash
./.har/stages/shell-lint.sh <agent-id>
```

The stage lints the files git sees in the work dir (tracked and new, `.gitignore`
respected) that end in `.sh`, `.bash`, `.ksh`, `.dash`, `.bats` or `.shlib`, bash
and sh startup files (`.bashrc`, `.bash_profile`, `.profile` and the like), plus
files without an extension whose first line is a `sh`, `bash`, `dash`, `ksh` or
`bats` shebang (scripts in `bin/`, for example). ShellCheck does not support zsh or fish,
so those scripts are skipped, and so is HAR's own `.har/` folder. Symlinks are
skipped too, as in the `ludeeus/action-shellcheck` action; the file a symlink
points to is checked when it is selected. A repo with no shell scripts passes with
`files_checked: 0`.

Each file is checked in its own ShellCheck run, four at a time. On nvm (about
540 scripts) that takes about 6 seconds with `shellcheck` on PATH and under a
minute with Docker.

## Memory limit

Each ShellCheck run may use at most 1 GB of memory, so the stage never uses more
than 4 GB. Docker enforces the limit; with `shellcheck` on PATH the stage stops
the process. `HARNESS_SHELLCHECK_MEMORY_MB` raises the limit per file; the stage
then runs fewer files at once (one at a time above 2048), so it never uses more
than 4 GB or that limit, whichever is higher. ShellCheck's extended analysis can need up to 10 GB in Docker on one very
large script (`acme.sh` in acme.sh, `nvm.sh` in nvm). A file that goes over the limit
is not checked: the stage reports `status: "error"`, lists it under
`over_memory_limit` and names it in `error`.

To check such a file, raise `HARNESS_SHELLCHECK_MEMORY_MB` (`10240` covers both of those
files; `nvm.sh` is still stopped at `9216` in Docker), or add this at the top, after the shebang:

```bash
# shellcheck extended-analysis=false
```

ShellCheck then skips the data-flow checks for that file only (for example
SC2218 and SC2319) and stays under the limit. `extended-analysis=false` in
`.shellcheckrc` does the same for every file, which drops those checks
repo-wide: on nvm, 3 warnings in its tests.

## Running it like the repo's CI

When the repo already runs ShellCheck in CI, copy that setup so the stage passes
and fails where CI does. This takes priority over any general instruction to make
the stage pass. Read the workflow (or pre-commit config) and set:

| In CI | In `.har/harness.env` |
|---|---|
| ShellCheck version (a pinned action input, `apt-get install` on the runner's Ubuntu release, a Docker tag) | `HARNESS_SHELLCHECK_VERSION=0.11.0`. For "latest" or "stable", the current release. |
| Files: named files, a glob, `ignore_paths`/`ignore_names` | `HARNESS_SHELLCHECK_PATHS`, space-separated git pathspecs: `nvm.sh install.sh`, `:(glob)*/*.sh`, `:(exclude)*.bats`. A file named outright is checked whatever its extension. To add files to the usual selection, start with `.`: `. init/app.openrc` |
| Options: `-s bash`, `-e SC2181`, `-o all`, `-x` | `HARNESS_SHELLCHECK_ARGS="-s bash -e SC2181"` |
| `-S`/`severity`; none means `style` | `HARNESS_SHELLCHECK_SEVERITY` |

Keep `.shellcheckrc` as it is; the stage reads it like CI does. A glob such as
`**/*.sh` in a `run:` step matches one folder level only on GitHub's runners
(bash `globstar` is off), so it becomes `:(glob)*/*.sh`.

Report what CI does that the stage can't, and gaps in CI itself, instead of
working around them: several shells for one file (the stage runs each file
once), findings only in changed lines (differential ShellCheck), or files CI
never reaches, such as a main script at the repo root that `*/*.sh` misses.

When the repo doesn't run ShellCheck, keep the defaults.

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/shell-lint/report.json` | ShellCheck `json1` findings (code, level, file, line, message, suggested fix) |
| `.har/artifacts/shell-lint/shellcheck.log` | ShellCheck stderr, for tool errors |

The stage prints a JSON summary to stdout: `status`, `files_checked`,
`findings_count`, `failing_count`, `by_level` and the first 50 findings, failing
ones first. Exit code 0 = pass, 1 = findings at or above the threshold, or a tool
error (`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **Threshold.** `HARNESS_SHELLCHECK_SEVERITY` in `.har/harness.env`: `error`,
  `warning` (default), `info` or `style`. Findings below it stay in the report
  and do not fail the stage.
- **One line.** Add `# shellcheck disable=SC2086` on the line above.
- **A rule everywhere.** Add `disable=SC2086` to a `.shellcheckrc` at the repo
  root. ShellCheck reads it in both runner modes.
- **Sourced files.** ShellCheck does not follow `source` by default. Add
  `external-sources=true` to `.shellcheckrc` and `# shellcheck source=lib.sh`
  hints where the path is dynamic.
- **Unknown shell.** For a script without a shebang, add `# shellcheck shell=bash`
  as its first comment, or `shell=bash` to `.shellcheckrc`.
