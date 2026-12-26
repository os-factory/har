# TFLint plugin

Adds a `terraform-lint` stage that runs
[TFLint](https://github.com/terraform-linters/tflint) on the Terraform folders
in the agent's work dir the way the repo's CI runs it, with the repo's
`.tflint.hcl` and the rulesets it declares, and fails where CI fails.

```bash
har env add-plugin tflint
```

Set `HARNESS_TFLINT_DIRS` (the folders CI checks) and `HARNESS_TFLINT_ARGS`
(its options) in `.har/harness.env`. The stage downloads the TFLint release
`HARNESS_TFLINT_VERSION` names (default 0.66.0) once and checks its SHA-256.
See `.har/stages/TFLINT.md` after install.
