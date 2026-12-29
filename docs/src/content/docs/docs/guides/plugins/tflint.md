---
title: "TFLint"
description: "TFLint on the slot's Terraform folders with the repo's .tflint.hcl and rulesets"
---

```bash
har env add-plugin tflint
```

This adds a `terraform-lint` test stage that runs
[TFLint](https://github.com/terraform-linters/tflint) on the Terraform in the
agent work dir. TFLint catches mistakes `terraform validate` lets through,
such as an instance type that doesn't exist, deprecated syntax, unused
variables and missing version constraints. Its rulesets for AWS, Google Cloud
and Azure add provider rules, and the repo's `.tflint.hcl` decides which rules
are on.

The stage runs `tflint --init`, then TFLint in each folder of
`HARNESS_TFLINT_DIRS` (default `.`) with the options in `HARNESS_TFLINT_ARGS`,
such as `--recursive`, `--config` and `--minimum-failure-severity`. TFLint's
exit code decides: it fails on issues at the failure severity (every issue by
default), and a broken config, a ruleset that won't install or Terraform that
doesn't parse is an error. It joins the `verify` line at `quick`.

The stage runs the release `HARNESS_TFLINT_VERSION` names (default 0.66.0), a
`tflint` on PATH or at `HARNESS_TFLINT_BIN` when it is that version, and
otherwise that release downloaded once into `~/.cache/har/tflint` and checked
against the SHA-256 the release's `checksums.txt` lists
(`HARNESS_TFLINT_SHA256` pins another). Rulesets install into
`~/.cache/har/tflint/plugins` unless `TFLINT_PLUGIN_DIR` is set. Reports land
in `.har/artifacts/terraform-lint/`. See `.har/stages/TFLINT.md` after install.
