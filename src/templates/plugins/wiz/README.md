# Wiz plugin

Installs a `wiz-scan` stage that runs the [Wiz CLI](https://www.wiz.io/lp/wiz-cli)
(`wizcli scan dir`) on the agent work dir and passes or fails on the team's Wiz
policies: the same verdict the repo's CI gets from Wiz.

```bash
har env add-plugin wiz
```

What it adds:

- `.har/stages/wiz-scan.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `full`, or to `verificationStages` in a harness that still has it)
- `.har/stages/WIZ.md`, the adaptation guide

It needs a Wiz tenant. Every scan logs in to Wiz first, so a machine needs either
a Wiz service account (`WIZ_CLIENT_ID` and `WIZ_CLIENT_SECRET` exported in the
shell that runs har, never in `.har/harness.env`) or the person's own Wiz login
(`HARNESS_WIZ_DEVICE_CODE=1`). The stage downloads the pinned Wiz CLI release
(about 280 MB) once into `~/.cache/har/wizcli` and checks its SHA-256, unless
`wizcli` at that version is on PATH.

Run it:

```bash
./.har/stages/wiz-scan.sh 1
```

The verdict, the policies that failed and the finding counts land in
`.har/artifacts/wiz-scan/result.json`. Results stay off the Wiz portal unless
`HARNESS_WIZ_PUBLISH=1`. When the repo runs Wiz in CI, set `HARNESS_WIZ_VERSION`,
`HARNESS_WIZ_POLICIES` and the other settings in `.har/stages/WIZ.md` to match it.
