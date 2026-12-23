---
title: "CodeQL"
description: "CodeQL code scanning (detects the languages, builds a database, runs the security suite)."
---

```bash
har env add-plugin codeql
```

This adds a `code-scan` test stage that runs
[CodeQL](https://codeql.github.com/) on the agent work dir. It detects the
languages from the files in the work dir, builds a CodeQL database for them and
runs the standard security suite (`code-scanning`, the one GitHub's default
setup uses). Findings at high severity or above fail it; set
`HARNESS_CODEQL_SEVERITY` in `.har/harness.env` to change the threshold. Building
the database takes minutes, so it joins the `verify` line at `full`.

The CodeQL CLI is free for open-source code. Scanning private code needs a
GitHub Advanced Security licence. Compiled languages (Go, Java, C#, C/C++,
Swift) need a working build to create the database.

The stage uses `codeql` on PATH at `HARNESS_CODEQL_VERSION` (2.27.7 by default),
and otherwise downloads that CodeQL bundle (about 1 GB) once into
`~/.cache/har/codeql`, checking its SHA-256. There is no official CodeQL Docker
image. CodeQL gets 4 GB of memory and 2 threads by default
(`HARNESS_CODEQL_MEMORY_MB`, `HARNESS_CODEQL_THREADS`). Reports (SARIF, one per
language) land in `.har/artifacts/code-scan/`. Accept known findings in
`.github/codeql/codeql-config.yml`, the same file GitHub code scanning reads.

When the repo already runs CodeQL in CI, the stage is set up to match it: its
languages, config, CodeQL version and threshold. Pull request checks count only
new alerts in changed code, and `HARNESS_CODEQL_BASE=origin/main` does the same.
`.har/stages/CODEQL.md` lists each setting.
See `.har/stages/CODEQL.md` after install.
