---
title: "oasdiff"
description: "oasdiff breaking-change check of the slot's OpenAPI spec against the base branch"
---

```bash
har env add-plugin oasdiff
```

This adds an `openapi-check` test stage that runs
[oasdiff](https://github.com/oasdiff/oasdiff) `breaking` on the OpenAPI spec in
the agent work dir. It compares the spec in `HARNESS_OASDIFF_SPEC` with the same
spec at the commit where the slot's branch left the base branch
(`HARNESS_OASDIFF_AGAINST`, by default the repo's default branch), read from the
repo's own git history. oasdiff sorts each change into error, warning or info,
and the stage fails at the severity CI fails on. That severity comes from
`HARNESS_OASDIFF_FAIL_ON`, then the repo's `.oasdiff.yaml`, then `ERR`.
`HARNESS_OASDIFF_ARGS` takes CI's other options, such as `--composed`,
`--severity-levels` and `--err-ignore`. It joins the `verify` line at `quick`.

The stage runs the release `HARNESS_OASDIFF_VERSION` names (default 1.46.0), an
`oasdiff` on PATH or at `HARNESS_OASDIFF_BIN` when it is that version, and
otherwise that release downloaded once into `~/.cache/har/oasdiff` and checked
against the SHA-256 the release's `checksums.txt` lists
(`HARNESS_OASDIFF_SHA256` pins another). Nothing is uploaded. Reports land in
`.har/artifacts/openapi-check/`. See `.har/stages/OASDIFF.md` after install.
