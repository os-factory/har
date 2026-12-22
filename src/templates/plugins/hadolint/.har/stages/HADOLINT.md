# Hadolint Dockerfile lint: authoring & adaptation guide

The `dockerfile-lint` stage runs [Hadolint](https://github.com/hadolint/hadolint)
on every Dockerfile in the agent's work dir and fails when a finding reaches the
failure threshold. Hadolint checks Dockerfile best practices (`DL` rules) and
the shell in `RUN` lines with ShellCheck (`SC` rules).

## Prerequisite

Either of these:

- **Docker running.** Without `hadolint` on PATH, the stage runs the official
  `hadolint/hadolint` image (pulled from Docker Hub on first use) with the work
  dir mounted read-only. Nothing to install.
- **`hadolint` on PATH.** Download the binary for your platform from
  [the releases page](https://github.com/hadolint/hadolint/releases)
  (`hadolint-macos-arm64`, `hadolint-linux-x86_64`, …), rename it to `hadolint`
  and make it executable. `brew install hadolint` also works, but Homebrew may
  compile it from source, which takes a while.

The stage fails fast with install hints when neither is available. Hadolint
itself sends nothing anywhere.

## Running

```bash
./.har/stages/dockerfile-lint.sh <agent-id>
```

The stage lints the files git sees in the work dir (tracked and new, `.gitignore`
respected) whose name matches `Dockerfile`, `Dockerfile.*`, `Dockerfile-*`,
`*.Dockerfile`, `*.dockerfile` or `Containerfile*`. A repo with no Dockerfile
passes with `files_checked: 0`.

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/dockerfile-lint/report.json` | Hadolint JSON findings (rule, level, file, line, message) |
| `.har/artifacts/dockerfile-lint/hadolint.log` | Hadolint stderr, for tool and config errors |

The stage prints a JSON summary to stdout: `status`, `files_checked`,
`findings_count`, `by_level` and the first 50 findings. Exit code 0 = pass,
1 = findings at or above the threshold, or a tool error (`status: "error"` and an
`error` message in the JSON).

## Tuning what fails

The plugin ships a root `.hadolint.yaml` (skipped if the repo already has one)
with `failure-threshold: warning`: errors and warnings fail the stage, info and
style findings stay in the report. Adapt it per repo:

- **One line.** Add `# hadolint ignore=DL3008` on the line above the instruction.
- **A rule everywhere.** List it under `ignored:`.
- **Stricter or looser.** Set `failure-threshold` to `error`, `warning`, `info` or `style`.
- **Private registries.** List allowed ones under `trustedRegistries:` (DL3026).

If `.hadolint.yaml` does not parse, hadolint falls back to its defaults (threshold
`info`). The stage then adds a warning to its JSON output; check `hadolint.log`.

## CI

The optional workflow `.github/workflows/hadolint.yml` (installed only with
`--with-ci`) runs the official
[`hadolint/hadolint-action`](https://github.com/hadolint/hadolint-action) on pushes
and pull requests. It reads the same `.hadolint.yaml`.
