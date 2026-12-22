---
title: "actionlint"
description: "actionlint check of the GitHub Actions workflows in the work dir (syntax, expressions, runner labels, action inputs, ShellCheck and pyflakes on run: scripts when installed)."
---

```bash
har env add-plugin actionlint
```

This adds a `workflow-lint` test stage that runs
[actionlint](https://github.com/rhysd/actionlint) on the GitHub Actions workflows
in the agent work dir. It catches workflow syntax errors, type errors in
expressions, unknown runner labels, wrong action inputs and bad cron or glob
patterns, and fails on any problem actionlint reports. It joins the `verify` line
at `quick`, so it runs on every verify. A repo without workflow files passes with
nothing to check. Known problems are accepted in `.github/actionlint.yaml`, which
actionlint reads itself, or with `HARNESS_ACTIONLINT_IGNORE`.

actionlint checks `run:` scripts with ShellCheck and pyflakes only when they are
installed. The stage reports whether each one ran, and
`HARNESS_ACTIONLINT_REQUIRE=shellcheck` fails it when ShellCheck is missing, which
keeps local runs in step with CI on GitHub's ubuntu runners, where ShellCheck is
preinstalled. When the repo already runs actionlint in CI, copy its version,
config file, ignore patterns, files and failure mode with the
`HARNESS_ACTIONLINT_*` settings.

The stage uses `actionlint` at `HARNESS_ACTIONLINT_VERSION` (1.7.12 by default)
from PATH, or downloads that release once from GitHub into
`~/.cache/har/actionlint` and checks its SHA-256. It runs offline and needs no
token. Reports land in `.har/artifacts/workflow-lint/`. `har onboard` adds it
when the repository has a `.github/actionlint.yaml` or `.github/actionlint.yml`.
See `.har/stages/ACTIONLINT.md` after install for the full CI mapping.
