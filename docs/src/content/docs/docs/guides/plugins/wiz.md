---
title: "Wiz"
description: "Wiz CLI scan of the work dir, passing or failing on the team's Wiz policies."
---

```bash
har env add-plugin wiz
```

This adds:

- a `wiz-scan` test stage that runs the [Wiz CLI](https://www.wiz.io/lp/wiz-cli)
  (`wizcli scan dir`) on the session worktree and passes or fails on the team's
  Wiz policies, the same verdict CI gets from Wiz. It joins the `verify` pipeline
  at `full`;
- an adaptation guide (`.har/stages/WIZ.md`) covering the login, publishing and
  copying a CI setup.

The stage needs a Wiz tenant. Every scan logs in to Wiz first, with a Wiz
service account (`WIZ_CLIENT_ID` and `WIZ_CLIENT_SECRET` in the environment,
never in `.har/harness.env`) or the person's own login
(`HARNESS_WIZ_DEVICE_CODE=1`). Policies, their BLOCK or AUDIT enforcement and
ignore rules come from Wiz, so the security team keeps control of the gate.

The stage scans a copy of the files git sees in the worktree, the same files a
CI checkout holds, so installed dependencies and HAR's artifacts stay out. It
uses `wizcli` at `HARNESS_WIZ_VERSION` (1.89.0 by default) from PATH, or
downloads that release once into `~/.cache/har/wizcli` and checks its SHA-256.
Results stay off the Wiz portal unless `HARNESS_WIZ_PUBLISH=1`. The verdict,
the failed policies and the finding counts land in
`.har/artifacts/wiz-scan/`. `har onboard` adds it when the repository has a
`.wiz` configuration file.
