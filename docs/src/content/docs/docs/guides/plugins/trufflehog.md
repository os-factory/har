---
title: "TruffleHog"
description: "TruffleHog secrets scan of the work dir, or of the commits since a ref (offline; HARNESS_TRUFFLEHOG_VERIFY=1 checks found secrets with their providers)."
---

```bash
har env add-plugin trufflehog
```

This adds a `secrets-trufflehog` test stage that runs
[TruffleHog](https://github.com/trufflesecurity/trufflehog) on the files in the
agent work dir (new files included, `.gitignore` respected) and fails on any
secret it finds. It joins the `verify` line at `quick`, so it runs on every
verify.

The scan is offline by default. TruffleHog can also check each found secret
with the service it belongs to, so you learn which leaks are live. Set
`HARNESS_TRUFFLEHOG_VERIFY=1` in `.har/harness.env` to turn that on. Each secret
then goes to its provider's API (a GitHub token to `api.github.com`, for
example), and URLs and connection strings with embedded credentials are tried
against the host they name, which can be an internal server. The Verification
section of `.har/stages/TRUFFLEHOG.md` lists exactly what is sent.

Accept a known finding with a `trufflehog:ignore` comment on its line, or list
path regexes in `.trufflehog-exclude-paths`. `HARNESS_TRUFFLEHOG_RESULTS`
picks which results fail (`verified,unknown` fails only on live or unchecked
secrets once verification is on). When the repo already runs TruffleHog in CI,
copy its setup. `HARNESS_TRUFFLEHOG_SINCE=origin/main` scans the commits since that
branch plus uncommitted changes, like the TruffleHog GitHub Action on a pull
request. `HARNESS_TRUFFLEHOG_VERSION` and `HARNESS_TRUFFLEHOG_ARGS` take the
action's `version` and `extra_args`. The agent asks you before turning
verification on. A file TruffleHog can't read fails the stage.

The stage uses `trufflehog` on PATH (`brew install trufflehog`) and otherwise
runs the official `trufflesecurity/trufflehog` Docker image, with no network
while verification is off. It fails fast with an install hint when neither is
available. Reports land in `.har/artifacts/secrets-trufflehog/` without secret
values.

Gitleaks and TruffleHog can run side by side. Pick Gitleaks for a small, fully
offline regex gate with fine-grained rules, baselines and a history scan. Pick
TruffleHog for its 800+ provider detectors, decoding of base64 and other
encodings, and live verification.
