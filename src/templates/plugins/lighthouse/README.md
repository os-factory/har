# Lighthouse CI plugin

Adds a `web-audit` stage that runs [Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci)
against the agent slot's running app with the repo's own `lighthouserc` file, so
agents see the performance, accessibility, best practices and SEO assertions CI
checks before the change lands.

```bash
har env add-plugin lighthouse
```

## What this installs

| File | Purpose |
|------|---------|
| `.har/stages/web-audit.sh` | Stage runner: finds the slot's app, maps the config's URLs onto it, runs `lhci collect`, `lhci assert` and `lhci upload` |
| `.har/stages/web-audit-serve.cjs` | Static server for repos whose CI audits a build folder with `staticDistDir`. It serves the folder the way lhci does, for `har env launch` to run |
| `.har/stages/LIGHTHOUSE.md` | Adaptation guide: copying a CI setup, settings, laptop and CI performance |

Full verify (`verify --full`) runs the stage. Reports land in
`.har/artifacts/web-audit/` (`reports/` with an HTML and JSON report per run,
`assertion-results.json`, `plan.json`, `lhci.log`).

External requirements: Node.js and npm (the stage installs `@lhci/cli` 0.18.0
once into `~/.cache/har/lhci/0.18.0`, about 130 MB), and Chrome or Chromium.
Reports stay on this machine unless `HARNESS_LHCI_UPLOAD` names another target.

Run it:

```bash
har env run-stage 1 web-audit
```
