---
title: "Hadolint"
description: "Hadolint Dockerfile lint (every Dockerfile and Containerfile in the work dir)."
---

```bash
har env add-plugin hadolint
```

This adds:

- a `dockerfile-lint` test stage that runs [Hadolint](https://github.com/hadolint/hadolint)
  on every Dockerfile and Containerfile in the agent work dir (new files included)
  and fails on findings at or above the failure threshold. It joins the `verify`
  line at `quick`, so it runs on every verify;
- a root `.hadolint.yaml` that fails on warnings and errors (skipped if the repo
  already has one);
- a CI workflow using the official `hadolint/hadolint-action` when `--with-ci`
  is passed (skipped by default).

The stage uses `hadolint` on PATH (a
[release binary](https://github.com/hadolint/hadolint/releases)) and otherwise runs
the official `hadolint/hadolint` Docker image, so a running Docker daemon is
enough. It fails fast with an install hint when neither is available. Reports land in `.har/artifacts/dockerfile-lint/`. See
`.har/stages/HADOLINT.md` after install for ignoring rules and setting the threshold.
