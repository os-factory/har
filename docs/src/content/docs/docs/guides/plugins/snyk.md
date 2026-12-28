---
title: "Snyk"
description: "Snyk CLI scan of the work dir (Open Source, Code, IaC), failing on issues at or above the repo's threshold."
---

```bash
har env add-plugin snyk
```

This adds:

- a `snyk-scan` test stage that runs the [Snyk CLI](https://docs.snyk.io/developer-tools/snyk-cli)
  on the session worktree with the Snyk products the repo's CI runs (Open Source
  by default, Code and IaC when set) and fails when Snyk reports issues at or
  above the repo's severity threshold. It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/SNYK.md`) covering the login, the test limits
  and copying a CI setup.

The stage needs a Snyk account. Every scan logs in to Snyk, with a token
(`SNYK_TOKEN` in the environment, never in `.har/harness.env`) or the person's
own login from a one-time `snyk auth`. Ignores come from the repo's `.snyk`
policy file and the Snyk organization.

Each scan sends the dependency list, source files or IaC files to Snyk for
analysis and counts against the Snyk plan's monthly test limits. The stage uses
`snyk` at `HARNESS_SNYK_VERSION` (1.1310.0 by default) from PATH, or downloads
that release once into `~/.cache/har/snyk` and checks its SHA-256. Each
product's JSON result and the CLI log land in `.har/artifacts/snyk-scan/`.
`har onboard` adds it when the repository has a `.snyk` policy file.
