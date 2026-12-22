---
title: "gosec"
description: "gosec Go security scan (the Go packages in HARNESS_GOSEC_PACKAGES, ./... by default)."
---

```bash
har env add-plugin gosec
```

This adds:

- a `go-sast` test stage that runs [gosec](https://github.com/securego/gosec)
  on the Go packages in the session worktree and fails when gosec reports an
  issue or can't load a package. It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/GOSEC.md`) covering thresholds, `#nosec`,
  and copying the repo's gosec CI setup into `HARNESS_GOSEC_*` settings.

The stage needs Go installed, since gosec type-checks the packages, and the
module's dependencies, which `har env launch` downloads. It uses `gosec` at
`HARNESS_GOSEC_VERSION` (2.30.0 by default) from PATH, or downloads that
release once into `~/.cache/har/gosec` and checks it against the release's
published checksums. The JSON report and the gosec log land in
`.har/artifacts/go-sast/`. `har onboard` adds it when the repository has a
`.gosec.json` config.
