# zizmor plugin

Installs an `actions-security` stage that runs [zizmor](https://github.com/zizmorcore/zizmor)
on every GitHub Actions workflow and composite action in the agent work dir, so
template injection, unpinned actions, leaked credentials and risky triggers fail
verification before they reach the default branch.

```bash
har env add-plugin zizmor
```

What it adds:

- `.har/stages/actions-security.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `quick`, or to `verificationStages` in a harness that still has it)
- `.har/stages/ZIZMOR.md`, the adaptation guide

It needs the `zizmor` binary on PATH (`brew install zizmor`, `pipx install zizmor`)
or a running Docker daemon (the stage then runs the `ghcr.io/zizmorcore/zizmor`
image). zizmor runs offline by default, so no GitHub token is needed. No package.json changes.

Run it:

```bash
./.har/stages/actions-security.sh 1
```

Findings land in `.har/artifacts/actions-security/report.json`. Every finding fails
the stage by default; set `HARNESS_ZIZMOR_SEVERITY` in `.har/harness.env` to change
that. Accept known findings in `zizmor.yml`, see `.har/stages/ZIZMOR.md`. When the
repo already runs zizmor in CI, copy its version, inputs, persona and threshold with
`HARNESS_ZIZMOR_VERSION`, `_PATHS`, `_ARGS` and `_SEVERITY`; `HARNESS_ZIZMOR_ONLINE=1`
adds the online audits with your GitHub token.
