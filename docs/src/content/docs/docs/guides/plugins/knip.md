---
title: "Knip"
description: "Knip check for unused files, exports and dependencies, unlisted and unresolved imports, run like the repo's CI."
---

```bash
har env add-plugin knip
```

This adds:

- an `unused-code` test stage that runs [Knip](https://knip.dev) on the
  JavaScript or TypeScript project in the session worktree with the options the
  repo's CI passes, and fails when Knip reports unused files, exports or
  dependencies, unlisted dependencies, unresolved imports or any other issue
  type CI checks. It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/KNIP.md`) covering the install it needs and
  copying a CI setup.

The stage runs the repo's own Knip from `node_modules`, the version its lockfile
pins. A repository with no knip devDependency gets `knip@HARNESS_KNIP_VERSION`
(6.57.0 by default) installed once into `~/.cache/har/knip`, and its
`package.json` and lockfile stay as they are. Knip reads the installed
dependencies and the tool configs that import them, so the stage fails with
that reason when they are not installed. Knip's JSON report and text log land
in `.har/artifacts/unused-code/`. `har onboard` adds it when the repository has
a Knip config file or `knip` in its root `package.json`.
