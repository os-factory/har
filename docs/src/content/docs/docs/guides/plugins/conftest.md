---
title: "Conftest"
description: "Conftest policy check of config files with the repo's Rego policies (HARNESS_CONFTEST_FILES)"
---

```bash
har env add-plugin conftest
```

This adds a `policy-check` test stage that runs
[Conftest](https://github.com/open-policy-agent/conftest) on the agent work dir
with the repo's own Open Policy Agent rules, written in Rego. Conftest checks
Kubernetes manifests, Terraform, GitHub workflows, Dockerfiles, JSON, YAML and
other config files, and each rule returns a failure (`deny`), a warning (`warn`)
or a pass. `HARNESS_CONFTEST_FILES` takes the files, folders or globs the repo's
CI passes to `conftest test`, and `HARNESS_CONFTEST_ARGS` its options
(`--policy`, `--namespace`, `--rego-version`, `--fail-on-warn` and the like).
Conftest's exit code decides pass or fail, so warnings pass unless CI fails on
them too. It joins the `verify` line at `quick`.

The stage runs the release `HARNESS_CONFTEST_VERSION` names (default 0.71.1), a
`conftest` on PATH or at `HARNESS_CONFTEST_BIN` when it is that version, and
otherwise that release downloaded once into `~/.cache/har/conftest` and checked
against the SHA-256 the release's `checksums.txt` lists (`HARNESS_CONFTEST_SHA256` pins
another). Reports land in `.har/artifacts/policy-check/`. See
`.har/stages/CONFTEST.md` after install.
