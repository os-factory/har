---
title: "pre-commit"
description: "The hooks in the repo's .pre-commit-config.yaml on every file in the slot, as CI runs them with pre-commit run --all-files"
---

```bash
har env add-plugin pre-commit
```

This adds a `pre-commit-hooks` test stage that runs the hooks in the repo's
`.pre-commit-config.yaml` with [pre-commit](https://pre-commit.com) in the
agent's work dir, the way the repo's CI runs them. The stage calls
`pre-commit run --all-files`, then runs the hooks again on any new file the
agent has not committed, since `--all-files` checks only the files git tracks.
It fails when a hook fails or rewrites a file, and names each failing hook
with its first output line or the files it changed.

The stage runs no git hook, so it works on machines where nobody ran
`pre-commit install`, and its result lands in verify. HAR's commit gate, which
uses the git pre-commit hook, keeps an existing hook and runs alongside it.

A hook that rewrites files fails the stage as it fails CI. The rewrites stay in
the work dir, listed in the report, for the agent to keep before it verifies
again.

`HARNESS_PRE_COMMIT_FILES=changed` runs the hooks only on the files that
differ from the base branch, for repos whose base branch already fails its
hooks. Output lines that name a file the change touched are reported first.

`HARNESS_PRE_COMMIT_CONFIG` picks another config, `HARNESS_PRE_COMMIT_SKIP`
skips hooks by id (pre-commit's `SKIP`), and `HARNESS_PRE_COMMIT_ARGS` adds
`pre-commit run` arguments such as one hook id or `--hook-stage manual`.

The stage sits in the quick tier of the verify line. `har onboard` adds the
plugin when the repo has a `.pre-commit-config.yaml`.

## Install

Install pre-commit with `pipx install pre-commit` or `uv tool install
pre-commit`, and the tools the config's `language: system` hooks call. Without
pre-commit on PATH, the stage runs pre-commit 4.7.0 with `uvx` or `pipx run`,
and `HARNESS_PRE_COMMIT_VERSION` pins another version. Each hook repo's
environment installs into `~/.cache/pre-commit` on first use.
