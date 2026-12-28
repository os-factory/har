# gosec plugin

Installs a `go-sast` stage that runs [gosec](https://github.com/securego/gosec)
on the Go packages in the agent work dir, so common Go security mistakes
(hardcoded credentials, command and SQL injection, weak crypto, insecure TLS,
unsafe file handling) fail verification before they reach the default branch.

```bash
har env add-plugin gosec
```

What it adds:

- `.har/stages/go-sast.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `full`)
- `.har/stages/GOSEC.md`, the adaptation guide

It needs Go installed and the module's dependencies, which `har env launch`
downloads. The stage uses `gosec` on PATH at the version set, or downloads
that gosec release (2.30.0 by default) once into `~/.cache/har/gosec` and
checks it against the release's published checksums. No package.json changes.

Run it:

```bash
./.har/stages/go-sast.sh 1
```

Findings land in `.har/artifacts/go-sast/report.json`. Every issue gosec
reports fails the stage by default, as in a plain `gosec ./...`. When the repo
already runs gosec in CI, copy its version, rules, thresholds, excluded
folders, config file and packages with the `HARNESS_GOSEC_*` settings. A
package gosec can't load fails the stage. See `.har/stages/GOSEC.md` for
accepting known findings and for copying the CI setup.
