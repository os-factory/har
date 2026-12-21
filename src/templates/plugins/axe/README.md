# axe plugin

Installs an `a11y` stage that runs [axe-core](https://github.com/dequelabs/axe-core)
on pages of the app the agent's slot launched, so missing alternative text,
unnamed links and buttons, low contrast, missing labels and broken ARIA fail
verification before CI or users see them.

```bash
har env add-plugin axe
```

What it adds:

- `.har/stages/a11y.sh`, the stage script (registered in `.har/stages.json` and
  added to the `verify` line at `full`)
- `.har/stages/a11y-scan.cjs`, the scanner it runs with Node
- `.har/stages/AXE.md`, the adaptation guide

The stage installs axe-core 4.14.1, `@axe-core/playwright` and `playwright-core`
once into `~/.cache/har/axe`, and Playwright's Chromium into
`~/.cache/har/axe/browsers`. No package.json changes. It scans only the slot's
app on this machine.

Run it:

```bash
har env launch 1
./.har/stages/a11y.sh 1
```

axe's JSON result for each page lands in `.har/artifacts/a11y/pages/`. By default
the stage scans `/` and fails on any violation, like `axe --exit`. When the repo
already runs axe in CI (`@axe-core/cli`, pa11y-ci with the axe runner), copy its
pages, tags, disabled rules, selectors, version and failure mode with the
`HARNESS_AXE_*` settings in `.har/stages/AXE.md`.
