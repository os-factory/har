---
title: "Brakeman"
description: "Brakeman Rails security scan (the Rails apps in HARNESS_BRAKEMAN_PATHS)"
---

```bash
har env add-plugin brakeman
```

This adds a `rails-sast` test stage that runs
[Brakeman](https://brakemanscanner.org) on the Rails app in the agent work dir,
for SQL injection, cross-site scripting, command injection, unsafe redirects,
mass assignment and Rails versions with known vulnerabilities. Brakeman's own
exit code decides pass or fail, so the app's `config/brakeman.yml`, its
`config/brakeman.ignore` (accepted warnings) and the CI's options count as they
do in CI. When the repo already runs Brakeman in CI, copy its setup.
`HARNESS_BRAKEMAN_PATHS` takes the app folders CI scans (`brakeman -p core`),
`HARNESS_BRAKEMAN_ARGS` its options (`-w2`, `--ensure-ignore-notes`,
`--no-exit-on-warn` and the like), and `HARNESS_BRAKEMAN_REPORT_ONLY=1` a step
that can't fail. A file Brakeman can't parse fails the stage. It joins the
`verify` line at `full`.

The stage runs the Brakeman version the app's `Gemfile.lock` pins
(`HARNESS_BRAKEMAN_VERSION` sets another): the repo's `bin/brakeman` or a
`brakeman` on PATH at that version, and otherwise that Brakeman installed once
into `~/.cache/har/brakeman` and run in the official `ruby:3.4-slim` Docker image
(`HARNESS_BRAKEMAN_RUBY` picks another). It fails fast with an install hint when
neither is available. Reports land in `.har/artifacts/rails-sast/`. See
`.har/stages/BRAKEMAN.md` after install.
