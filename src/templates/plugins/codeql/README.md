# CodeQL plugin

Installs a `code-scan` stage that runs [CodeQL](https://codeql.github.com/) on the
agent work dir: it detects the languages, builds a CodeQL database and runs the
standard security suite, so security findings fail verification before they reach
the default branch.

```bash
har env add-plugin codeql
```

What it adds:

- `.har/stages/code-scan.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `full`, or to `verificationStages` in a harness that still has it)
- `.har/stages/CODEQL.md`, the adaptation guide

The CodeQL CLI is free for open-source code. Scanning private code needs a
GitHub Advanced Security licence.

It uses `codeql` on PATH at `HARNESS_CODEQL_VERSION` (2.27.7 by default), and
otherwise downloads that CodeQL bundle (about 1 GB, once) into
`~/.cache/har/codeql` and checks its SHA-256. Compiled languages
need a working build to create the database. No package.json changes.

Run it:

```bash
./.har/stages/code-scan.sh 1
```

SARIF reports land in `.har/artifacts/code-scan/`. Findings at high severity or
above fail the stage; set `HARNESS_CODEQL_SEVERITY` in `.har/harness.env` to change
that. When the repo already runs CodeQL in CI, copy its setup as
`.har/stages/CODEQL.md` describes. See the same guide for accepting known
findings.
