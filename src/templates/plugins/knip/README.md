# Knip plugin

Installs an `unused-code` stage that runs [Knip](https://knip.dev) on the
JavaScript or TypeScript project in the agent work dir, so unused files,
exports and dependencies, unlisted dependencies and unresolved imports fail
verification before they reach the default branch.

```bash
har env add-plugin knip
```

What it adds:

- `.har/stages/unused-code.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `full`, or to `verificationStages` in a harness that still has it)
- `.har/stages/KNIP.md`, the adaptation guide, including how to copy the repo's
  CI setup into `.har/harness.env`

The stage runs the repo's own Knip from `node_modules`, the version its
lockfile pins. A repo with no knip devDependency gets knip 6.57.0 installed
once into `~/.cache/har/knip`, and its `package.json` and lockfile stay as they
are. Knip needs the project's dependencies installed, which `har env launch`
does. No package.json changes.

Run it:

```bash
./.har/stages/unused-code.sh 1
```

Knip's JSON report lands in `.har/artifacts/unused-code/report.json` and its
text report in `knip.log` next to it.
