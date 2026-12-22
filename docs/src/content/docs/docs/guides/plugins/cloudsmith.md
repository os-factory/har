---
title: "Cloudsmith"
description: "Checks the npm lockfile's packages against the team's Cloudsmith repository and policies, failing on each blocked, quarantined or missing package."
---

```bash
har env add-plugin cloudsmith
```

This adds:

- a `package-policy` test stage that works with [Cloudsmith](https://cloudsmith.com).
  It requests every package in the npm lockfile through the team's Cloudsmith
  repository, the way CI's `npm ci` does, and fails naming each package a deny
  policy blocks, a vulnerability policy quarantines, or the repository lacks.
  It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/CLOUDSMITH.md`) covering the API key, the
  scan wait and copying a CI setup.

The stage needs a Cloudsmith API key that can read the repository
(`CLOUDSMITH_API_KEY` in the environment, never in `.har/harness.env`, or the
Cloudsmith CLI's `credentials.ini`). The repository comes from the `.npmrc`
`registry=` line or `HARNESS_CLOUDSMITH_REPO`. Cloudsmith quarantines a newly
cached package after its security scan, so the stage waits for that scan, up to
`HARNESS_CLOUDSMITH_SCAN_WAIT` seconds (180 by default). It reads npm lockfiles
(`package-lock.json`, `npm-shrinkwrap.json`). Each package's result lands in
`.har/artifacts/package-policy/report.json`. `har onboard` adds it when the
repository's `.npmrc` sets `registry=https://npm.cloudsmith.io/...`.
