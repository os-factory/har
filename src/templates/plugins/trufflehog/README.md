# TruffleHog plugin

Installs a `secrets-trufflehog` stage that runs [TruffleHog](https://github.com/trufflesecurity/trufflehog)
on the files in the agent work dir, so hardcoded secrets fail verification
before they reach the default branch.

```bash
har env add-plugin trufflehog
```

What it adds:

- `.har/stages/secrets-trufflehog.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `quick`, or to `verificationStages` in a harness that still has it)
- `.har/stages/TRUFFLEHOG.md`, the adaptation guide

It needs the `trufflehog` binary on PATH (`brew install trufflehog`) or a running
Docker daemon (the stage then runs the `trufflesecurity/trufflehog` image). No
package.json changes.

Run it:

```bash
./.har/stages/secrets-trufflehog.sh 1
```

The scan is offline. Set `HARNESS_TRUFFLEHOG_VERIFY=1` in `.har/harness.env` to
send each found secret to its provider and learn which ones are live. Read the
Verification section of `.har/stages/TRUFFLEHOG.md` first, it lists what is sent
and where. Findings land in `.har/artifacts/secrets-trufflehog/report.json`
without secret values. Accept known findings with a `trufflehog:ignore` comment
or a `.trufflehog-exclude-paths` file. When the repo already runs TruffleHog in CI,
copy its setup with `HARNESS_TRUFFLEHOG_SINCE` (scan the pull request's commits),
`HARNESS_TRUFFLEHOG_VERSION` and `HARNESS_TRUFFLEHOG_ARGS`.
