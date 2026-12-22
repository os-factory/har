---
title: "ShellCheck"
description: "ShellCheck lint (every shell script in the work dir)."
---

```bash
har env add-plugin shellcheck
```

This adds a `shell-lint` test stage that runs
[ShellCheck](https://github.com/koalaman/shellcheck) on every shell script in the
agent work dir (new files included, and extensionless scripts found by their
shebang). Findings at warning or above fail it; set `HARNESS_SHELLCHECK_SEVERITY`
in `.har/harness.env` to change the threshold. It joins the `verify` line at
`quick`, so it runs on every verify.

The stage uses `shellcheck` on PATH (`brew install shellcheck`, `apt-get install
shellcheck`) and otherwise runs the official `koalaman/shellcheck` Docker image.
It fails fast with an install hint when neither is available. Each file gets at
most 1 GB of memory, four at a time; a file that needs more fails the stage and
is named in the error. Reports land in `.har/artifacts/shell-lint/`. See
`.har/stages/SHELLCHECK.md` after install for disabling rules in `.shellcheckrc`
and checking very large scripts. To match a repo's CI, set
`HARNESS_SHELLCHECK_VERSION`, `HARNESS_SHELLCHECK_PATHS` (git pathspecs) and
`HARNESS_SHELLCHECK_ARGS` (extra ShellCheck options).
