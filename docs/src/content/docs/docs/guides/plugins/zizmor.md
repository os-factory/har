---
title: "zizmor"
description: "zizmor GitHub Actions security audit (every workflow and composite action in the work dir, offline by default)."
---

```bash
har env add-plugin zizmor
```

This adds an `actions-security` test stage that runs
[zizmor](https://github.com/zizmorcore/zizmor) on every GitHub Actions workflow
and composite action in the agent work dir. It catches template injection,
actions not pinned to a commit, credentials persisted by `actions/checkout`,
over-broad permissions and dangerous triggers. zizmor runs offline by default, so
the stage needs no GitHub token. Every finding fails it by default; set
`HARNESS_ZIZMOR_SEVERITY` in `.har/harness.env` to raise the threshold, and accept
known findings in `zizmor.yml`. It joins the `verify` line at `quick`, so it runs
on every verify. A repo without workflows passes, and a workflow zizmor can't read
fails the stage. When the repo already runs zizmor in CI, copy its setup with
`HARNESS_ZIZMOR_VERSION`, `HARNESS_ZIZMOR_PATHS`, `HARNESS_ZIZMOR_ARGS` and
`HARNESS_ZIZMOR_SEVERITY`. `HARNESS_ZIZMOR_ONLINE=1` adds zizmor's online audits
with your GitHub token, and the agent asks you before turning it on.

The stage uses `zizmor` on PATH (`brew install zizmor`, `pipx install zizmor`)
and otherwise runs the official `ghcr.io/zizmorcore/zizmor` Docker image. It
fails fast with an install hint when neither is available. Reports land in
`.har/artifacts/actions-security/`. See `.har/stages/ZIZMOR.md` after install for
ignoring findings and disabling audits.
