# Hadolint plugin

Installs a `dockerfile-lint` stage that runs [Hadolint](https://github.com/hadolint/hadolint)
on every Dockerfile in the agent work dir, so Dockerfile mistakes fail
verification before they reach the default branch.

```bash
har env add-plugin hadolint
```

What it adds:

- `.har/stages/dockerfile-lint.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` pipeline at `quick`, or to `verificationStages` in a harness that still has it)
- `.har/stages/HADOLINT.md`, the adaptation guide
- `.hadolint.yaml`, a config failing on warnings and errors (skipped if the repo already has one)
- `.github/workflows/hadolint.yml`, the official `hadolint/hadolint-action` CI
  workflow (opt in with `--with-ci`)

It needs a running Docker daemon (the stage then runs the `hadolint/hadolint`
image) or the `hadolint` binary on PATH, from the
[releases page](https://github.com/hadolint/hadolint/releases). No package.json changes.

Run it:

```bash
./.har/stages/dockerfile-lint.sh 1
```

Findings land in `.har/artifacts/dockerfile-lint/report.json`. See
`.har/stages/HADOLINT.md` for ignoring rules and setting the failure threshold.
