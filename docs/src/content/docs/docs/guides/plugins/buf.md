---
title: "buf"
description: "buf lint, format and breaking-change check of the slot's protobuf files against the base branch"
---

```bash
har env add-plugin buf
```

This adds a `proto-check` test stage that runs
[buf](https://github.com/bufbuild/buf) on the protobuf files in the agent work
dir. It runs the checks in `HARNESS_BUF_CHECKS`, by default the same three
`bufbuild/buf-action` runs: `lint`, `format` and `breaking`. `buf breaking`
compares the slot's files with the commit where the slot's branch left the base
branch (`HARNESS_BUF_AGAINST`, by default the repo's default branch), in the
repo's own git history, and fails on a change that would break existing clients.
`HARNESS_BUF_INPUT` takes the folder CI passes to buf and `HARNESS_BUF_ARGS` its
`--path`, `--exclude-path` and `--config` options. The rules come from
`buf.yaml`, as in CI. It joins the `verify` line at `quick`.

The stage runs the release `HARNESS_BUF_VERSION` names (default 1.76.0), a
`buf` on PATH or at `HARNESS_BUF_BIN` when it is that version, and otherwise
that release downloaded once into `~/.cache/har/buf` and checked against the
SHA-256 the release's `sha256.txt` lists (`HARNESS_BUF_SHA256` pins another). Reports land
in `.har/artifacts/proto-check/`. See `.har/stages/BUF.md` after install.
