# Snyk plugin

Installs a `snyk-scan` stage that runs the [Snyk CLI](https://docs.snyk.io/developer-tools/snyk-cli)
on the agent work dir with the Snyk products, thresholds and policy file the
repo's CI uses, and fails when Snyk reports issues at or above the threshold.

```bash
har env add-plugin snyk
```

What it adds:

- `.har/stages/snyk-scan.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `full`, or to `verificationStages` in a harness that still has it)
- `.har/stages/SNYK.md`, the adaptation guide

It needs a Snyk account. Every scan logs in to Snyk, so a machine needs either a
token exported as `SNYK_TOKEN` in the shell that runs har (never in
`.har/harness.env`) or the person's own login from a one-time `snyk auth`. The
stage downloads the pinned Snyk CLI release (about 190 MB) once into
`~/.cache/har/snyk` and checks its SHA-256, unless `snyk` at that version is on PATH.

Run it:

```bash
./.har/stages/snyk-scan.sh 1
```

Snyk Open Source runs by default. Each product's JSON result and the CLI log land
in `.har/artifacts/snyk-scan/`. When the repo runs Snyk in CI, set
`HARNESS_SNYK_PRODUCTS`, `HARNESS_SNYK_SEVERITY_THRESHOLD` and the other settings
in `.har/stages/SNYK.md` to match it.
