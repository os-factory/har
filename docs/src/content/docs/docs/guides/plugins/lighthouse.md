---
title: "Lighthouse CI"
description: "Lighthouse CI audit of the slot's running app with the repo's lighthouserc assertions (performance, accessibility, best practices, SEO)."
---

```bash
har env add-plugin lighthouse
```

This adds:

- a `web-audit` test stage that runs [Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci)
  (`lhci collect`, `lhci assert`, `lhci upload`) against the slot's running app
  with the repo's own `lighthouserc` file, and fails when an error-level
  assertion fails. It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/LIGHTHOUSE.md`) covering how to copy a CI
  setup (`lhci autorun` or `treosh/lighthouse-ci-action`) and how far laptop
  performance scores can be compared with CI.

The stage maps the URLs in the config onto the slot's app, replaces the server
CI starts (`startServerCommand`, `staticDistDir`) with that app, and writes
every report to `.har/artifacts/web-audit/reports/` with lhci's filesystem
target. Reports leave the machine only when `HARNESS_LHCI_UPLOAD` names another
target. Without a config it asserts `lighthouse:recommended`, as `lhci autorun`
does.

It needs Node.js and npm, which install `@lhci/cli` at `HARNESS_LHCI_VERSION`
(0.18.0 by default) once into `~/.cache/har/lhci/`, and Chrome or Chromium.
`har onboard` adds it when the repository has a `lighthouserc` file or
`@lhci/cli` in its `package.json`.
