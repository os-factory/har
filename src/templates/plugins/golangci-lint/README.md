# golangci-lint plugin

Installs a `go-lint` stage that runs [golangci-lint](https://golangci-lint.run)
with the repo's own `.golangci.*` config in the agent work dir, so the Go
linters a repo's CI runs (errcheck, govet, staticcheck, unused and whatever the
config enables) fail verification before the change is pushed.

```bash
har env add-plugin golangci-lint
```

What it adds:

- `.har/stages/go-lint.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `quick`)
- `.har/stages/GOLANGCI-LINT.md`, the adaptation guide

It needs Go installed and the module's dependencies, which `har env launch`
downloads. The stage uses `golangci-lint` on PATH at the version set, or
downloads that golangci-lint release (2.16.0 by default) once into
`~/.cache/har/golangci-lint` and checks it against the release's published
checksums. It supports golangci-lint v2 configs. No package.json changes.

Run it:

```bash
./.har/stages/go-lint.sh 1
```

Issues land in `.har/artifacts/go-lint/report.json`. Every issue golangci-lint
reports fails the stage, as in a plain `golangci-lint run`. When the repo
already runs golangci-lint in CI, copy its version, module folders, config file,
new-issues-only mode and extra options with the `HARNESS_GOLANGCI_LINT_*`
settings. See `.har/stages/GOLANGCI-LINT.md`.
