# ast-grep plugin

Adds an `ast-grep-scan` stage that runs [ast-grep](https://ast-grep.github.io)
with the repo's `sgconfig.yml` rules on the agent's work dir, the way the
repo's CI runs it, and fails on matches at error severity.

```bash
har env add-plugin ast-grep
```

Set `HARNESS_AST_GREP_ARGS` (the options and paths CI passes) and
`HARNESS_AST_GREP_TEST=1` (when CI also runs `ast-grep test`) in
`.har/harness.env`. The stage downloads the ast-grep version
`HARNESS_AST_GREP_VERSION` names (default 0.51.4) once from the npm registry
and checks its SHA-512. See `.har/stages/AST-GREP.md` after install.
