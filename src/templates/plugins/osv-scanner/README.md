# OSV-Scanner plugin

Installs a `dependency-scan` stage that runs [OSV-Scanner](https://github.com/google/osv-scanner)
on every lockfile in the agent work dir and checks it against the
[OSV database](https://osv.dev), so a dependency with a known vulnerability fails
verification before it reaches the default branch.

```bash
har env add-plugin osv-scanner
```

What it adds:

- `.har/stages/dependency-scan.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `quick`, or to `verificationStages` in a harness that still has it)
- `.har/stages/OSV-SCANNER.md`, the adaptation guide

It needs the `osv-scanner` binary on PATH (`brew install osv-scanner`) or a running
Docker daemon (the stage then runs the `ghcr.io/google/osv-scanner` image). By default
it sends package names and versions to osv.dev, so it needs internet; set
`HARNESS_OSV_OFFLINE=1` to match against a local copy of the database instead.
No package.json changes.

Run it:

```bash
./.har/stages/dependency-scan.sh 1
```

Findings land in `.har/artifacts/dependency-scan/report.json`. Every finding fails
the stage by default; set `HARNESS_OSV_SEVERITY` in `.har/harness.env` to change
that, and accept vulnerabilities with a reason in `osv-scanner.toml`. See
`.har/stages/OSV-SCANNER.md`, which also says when to pick this plugin or Trivy.
