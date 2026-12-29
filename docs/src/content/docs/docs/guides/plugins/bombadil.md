---
title: "Bombadil"
description: "Bombadil explores the slot's running web app with random clicks, typing and navigation, and fails when a property breaks"
---

```bash
har env add-plugin bombadil
```

This adds a `ui-properties` test stage that runs
[Bombadil](https://github.com/antithesishq/bombadil), the property-based UI
tester from Antithesis, against the slot's running web app. Bombadil clicks,
types, scrolls and navigates at random and checks the repo's properties after
every step. A violated property fails the stage, reported with the value that
broke it, the page, the steps before it and the command that replays it, such
as `noUncaughtExceptions: Uncaught Error: checkout breaks at qty 4 (on
http://localhost:3010/, after click <button> "Checkout", step 89)`.

The stage reads the repo's spec in `bombadil/spec.ts` or
`bombadil/specification.ts`, or the file in `HARNESS_BOMBADIL_SPEC`. With no
spec, Bombadil's built-in properties apply: no uncaught exceptions, no unhandled
promise rejections, no console errors and no HTTP error responses. It runs
`bombadil browser fuzz` with swarm testing, 4 runs at a time for 60 seconds
(`HARNESS_BOMBADIL_PARALLELISM`, `HARNESS_BOMBADIL_TIME_LIMIT`).
`HARNESS_BOMBADIL_FAIL_ON=never` lets violations pass and lists them in the
note. A pass means Bombadil found no violation in that time.

It uses the repo's installed `@antithesishq/bombadil`, or installs the version
the repo pins (else 0.9.0) into the user cache, looking beside the spec first. It
needs Bombadil 0.8.0 or later. It needs Chrome or
Chromium, on Linux or Apple Silicon macOS. It joins the `verify` line at `full`.

`har onboard` adds the plugin to repos whose `package.json` depends on
`@antithesishq/bombadil`. Reports and the traces of violating runs land in
`.har/artifacts/ui-properties/`. See `.har/stages/BOMBADIL.md` after install.
