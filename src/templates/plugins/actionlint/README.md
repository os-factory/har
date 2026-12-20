# actionlint plugin

Installs a `workflow-lint` stage that runs [actionlint](https://github.com/rhysd/actionlint)
on the GitHub Actions workflows in the agent work dir, so broken syntax, bad
expressions, unknown runner labels, wrong action inputs and `run:` script
problems fail verification before CI sees them.

```bash
har env add-plugin actionlint
```

What it adds:

- `.har/stages/workflow-lint.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `quick`)
- `.har/stages/ACTIONLINT.md`, the adaptation guide

The stage uses `actionlint` 1.7.12 from PATH, or downloads that release once from
GitHub into `~/.cache/har/actionlint` and checks its SHA-256. It runs offline and
needs no token. No package.json changes.

Run it:

```bash
./.har/stages/workflow-lint.sh 1
```

Problems land in `.har/artifacts/workflow-lint/actionlint.json`. actionlint checks
`run:` scripts with ShellCheck and pyflakes only when they are installed, and the
result says whether they ran. Set `HARNESS_ACTIONLINT_REQUIRE=shellcheck` when the
repo's CI runs ShellCheck (GitHub's ubuntu runners have it). When the repo already
runs actionlint in CI, copy its version, config file, ignore patterns and files with
the `HARNESS_ACTIONLINT_*` settings in `.har/stages/ACTIONLINT.md`.
