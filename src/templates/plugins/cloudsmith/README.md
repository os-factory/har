# Cloudsmith plugin

Installs a `package-policy` stage that works with [Cloudsmith](https://cloudsmith.com).
It requests every package in the npm lockfile through the team's Cloudsmith
repository, the way CI's `npm ci` does, and fails naming each package that a
deny policy blocks, that a vulnerability policy quarantines, or that the
repository lacks.

```bash
har env add-plugin cloudsmith
```

What it adds:

- `.har/stages/package-policy.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `full`, or to `verificationStages` in a harness that still has it)
- `.har/stages/CLOUDSMITH.md`, the adaptation guide

It needs a Cloudsmith API key that can read the repository, exported as
`CLOUDSMITH_API_KEY` in the shell that runs har (never in `.har/harness.env`), or
saved by a one-time `cloudsmith login`. The repository comes from the `.npmrc`
`registry=` line, or from `HARNESS_CLOUDSMITH_REPO`.

Cloudsmith quarantines a newly cached package after its security scan, a little
after the first download. The stage waits for that scan, up to
`HARNESS_CLOUDSMITH_SCAN_WAIT` seconds (180 by default), so a package CI would
let through once and quarantine later fails here.

Run it:

```bash
./.har/stages/package-policy.sh 1
```

Each package's Cloudsmith result lands in `.har/artifacts/package-policy/report.json`.
The stage reads npm lockfiles (`package-lock.json`, `npm-shrinkwrap.json`).
