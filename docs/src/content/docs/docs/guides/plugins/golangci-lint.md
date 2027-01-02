---
title: "golangci-lint"
description: "golangci-lint with the repo's own config, in the module folders and at the version the repo's CI uses."
---

```bash
har env add-plugin golangci-lint
```

This adds:

- a `go-lint` test stage that runs [golangci-lint](https://golangci-lint.run)
  with the repo's own `.golangci.*` config in the session worktree and fails
  when it reports an issue. It joins the `verify` pipeline at `quick`;
- an adaptation guide (`.har/stages/GOLANGCI-LINT.md`) covering `//nolint`,
  new-issues-only mode, and copying the repo's golangci-lint CI setup into
  `HARNESS_GOLANGCI_LINT_*` settings.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `HARNESS_GOLANGCI_LINT_VERSION` | `2.16.0` | The golangci-lint v2 release to run |
| `HARNESS_GOLANGCI_LINT_BIN` | | A golangci-lint binary to use, at that version |
| `HARNESS_GOLANGCI_LINT_DIRS` | `.` | The module folders to lint, space-separated |
| `HARNESS_GOLANGCI_LINT_CONFIG` | | A config file relative to the repo root, or `none`. Unset, golangci-lint finds `.golangci.*` itself |
| `HARNESS_GOLANGCI_LINT_ISSUES` | `all` | `new` reports only issues on lines changed since the slot branched off the base branch |
| `HARNESS_GOLANGCI_LINT_ARGS` | | Other `golangci-lint run` options CI passes, such as `--timeout=10m` or `--build-tags=integration` |

The stage needs Go installed, since golangci-lint type-checks the packages, and
the module's dependencies, which `har env launch` downloads. It uses
`golangci-lint` at `HARNESS_GOLANGCI_LINT_VERSION` from PATH, or downloads that
release once into `~/.cache/har/golangci-lint` and checks it against the
release's published checksums. The report and the golangci-lint log land in
`.har/artifacts/go-lint/`. `har onboard` adds it when the repository has a
`.golangci.yml`, `.golangci.yaml`, `.golangci.toml` or `.golangci.json` config.
