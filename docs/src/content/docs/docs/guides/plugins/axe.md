---
title: "axe"
description: "axe-core accessibility scan of the slot's running app, failing on violations at or above the repo's impact threshold."
---

```bash
har env add-plugin axe
```

This adds:

- an `a11y` test stage that runs [axe-core](https://github.com/dequelabs/axe-core)
  on pages of the slot's running app in a headless browser and fails on
  violations at or above the repo's impact threshold (any violation by default,
  like `axe --exit`). It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/AXE.md`) covering the pages to scan, the
  settings and copying a CI setup from `@axe-core/cli` or pa11y-ci.

The stage reads the slot's app URL the way the ZAP stage does
(`HARNESS_AXE_TARGET`, else the first slot port that answers) and only scans an
app on this machine. `HARNESS_AXE_*` settings copy the repo's CI setup, with
its pages or sitemap, axe tags, rules, disabled rules, include and exclude
selectors, load delay, axe-core version, impact threshold and report-only mode.

It runs axe-core through `@axe-core/playwright` with Playwright's Chromium, so the
browser always matches its driver. On first use it installs axe-core 4.14.1 (or
`HARNESS_AXE_VERSION`), `@axe-core/playwright` and `playwright-core` into
`~/.cache/har/axe`, and Playwright's Chromium into `~/.cache/har/axe/browsers`.
The repo's `package.json` stays untouched. axe's JSON result per page and the
scan log land in `.har/artifacts/a11y/`. `har onboard` adds it when the
repository's `package.json` lists `@axe-core/cli`.
