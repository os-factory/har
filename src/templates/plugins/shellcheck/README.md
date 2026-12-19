# ShellCheck plugin

Installs a `shell-lint` stage that runs [ShellCheck](https://github.com/koalaman/shellcheck)
on every shell script in the agent work dir, so shell bugs fail verification
before they reach the default branch.

```bash
har env add-plugin shellcheck
```

What it adds:

- `.har/stages/shell-lint.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `quick`, or to `verificationStages` in a harness that still has it)
- `.har/stages/SHELLCHECK.md`, the adaptation guide

It needs the `shellcheck` binary on PATH (`brew install shellcheck`,
`apt-get install shellcheck`) or a running Docker daemon (the stage then runs the
`koalaman/shellcheck` image). No package.json changes.

Run it:

```bash
./.har/stages/shell-lint.sh 1
```

Findings land in `.har/artifacts/shell-lint/report.json`. Errors and warnings fail
the stage by default; set `HARNESS_SHELLCHECK_SEVERITY` in `.har/harness.env` to
change that. When the repo runs ShellCheck in CI, set `HARNESS_SHELLCHECK_VERSION`,
`HARNESS_SHELLCHECK_PATHS` and `HARNESS_SHELLCHECK_ARGS` to match it. See
`.har/stages/SHELLCHECK.md` for disabling rules and copying a CI setup.
