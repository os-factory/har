---
title: "ast-grep"
description: "ast-grep scan with the repo's sgconfig.yml rules on the slot, failing on matches at error severity"
---

```bash
har env add-plugin ast-grep
```

This adds an `ast-grep-scan` test stage that runs
[ast-grep](https://ast-grep.github.io) with the repo's own rules. A repo
writes its rules as code patterns in YAML, such as a banned call, a
deprecated API or a JSDoc tag its style forbids, and lists their folders in
`sgconfig.yml`. ast-grep matches the patterns against the syntax tree, so
formatting and comments don't hide a match.

The stage runs `ast-grep scan` on the slot's work dir. A match from a rule at
error severity fails it, and warnings and hints are listed. With
`HARNESS_AST_GREP_TEST=1` it first runs `ast-grep test`, which checks each
rule against its own test cases, and a failing rule test fails the stage.
`HARNESS_AST_GREP_ARGS` takes CI's options and paths, such as `--config`,
`--filter` or `--error=<rule>`. A config ast-grep can't load is an error. It
joins the `verify` line at `quick`.

The stage runs the version `HARNESS_AST_GREP_VERSION` names (default 0.51.4),
an `ast-grep` on PATH or at `HARNESS_AST_GREP_BIN` when it is that version,
and otherwise that version's binary package downloaded once from the npm
registry into `~/.cache/har/ast-grep` and checked against the SHA-512 the
registry publishes for it. Reports land in `.har/artifacts/ast-grep-scan/`.
See `.har/stages/AST-GREP.md` after install.
