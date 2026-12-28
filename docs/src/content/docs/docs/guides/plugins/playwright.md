---
title: "Playwright"
description: "Playwright E2E (frontend + API + a11y)."
---

```bash
har env add-plugin playwright
```

This adds:

- a `browser-e2e` test stage;
- Playwright configuration;
- frontend, API health, and accessibility smoke specs;
- artifact directories, plus a CI workflow when `--with-ci` is passed (CI files are skipped by default).

Adapt selectors and URLs after installation. Full verification runs the stage when
it is on the `verify` pipeline, or listed in `verificationStages` in a repository that still
has that list (the plugin adds it for you).
