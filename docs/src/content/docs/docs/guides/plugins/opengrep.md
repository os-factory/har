---
title: "OpenGrep"
description: "OpenGrep code scan with the repo's rules (HARNESS_OPENGREP_CONFIG)"
---

```bash
har env add-plugin opengrep
```

This adds an `opengrep-scan` test stage that runs
[OpenGrep](https://github.com/opengrep/opengrep), the open-source fork of
Semgrep's engine, on the agent work dir with the repo's own rules.
`HARNESS_OPENGREP_CONFIG` takes the `--config` values the repo's CI passes, such
as a rules folder in the repo. A rules repo CI checks out at a pinned ref is
copied with `HARNESS_OPENGREP_RULES_REPO` and `HARNESS_OPENGREP_RULES_PATH`, and
the stage links it at CI's folder during the scan so rule IDs and `nosemgrep`
comments match. OpenGrep's exit code with `--error` decides pass or fail, so
`nosemgrep` comments, `.semgrepignore` and the CI's options count as they do in
CI. `HARNESS_OPENGREP_PATHS` takes the folders CI scans, `HARNESS_OPENGREP_ARGS`
its options (`--exclude`, `--severity`, `--exclude-rule` and the like), and
`HARNESS_OPENGREP_REPORT_ONLY=1` a step with no `--error`. It joins the `verify`
line at `full`.

The stage runs the release `HARNESS_OPENGREP_VERSION` names (default 2.2.0), an
`opengrep` on PATH or at `HARNESS_OPENGREP_BIN` when it is that version, and
otherwise that release downloaded once into `~/.cache/har/opengrep` and checked
against the SHA-256 GitHub records for it (`HARNESS_OPENGREP_SHA256` pins
another). Reports land in `.har/artifacts/opengrep-scan/`. See
`.har/stages/OPENGREP.md` after install.
