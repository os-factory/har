---
title: "OWASP ZAP"
description: "OWASP ZAP baseline scan of the slot's running app (passive, no attacks)."
---

```bash
har env add-plugin zap
```

This adds:

- a `dast` test stage that runs the [OWASP ZAP](https://www.zaproxy.org/) baseline
  scan against the slot's running app. ZAP spiders the app for a minute and checks
  every response passively (headers, cookies, error pages, information leaks). It
  sends no attack payloads, but it submits the app's forms, so it changes the
  slot's data. It joins the `verify` pipeline at `full`;
- a `.zap/rules.tsv` that fails the stage on stack traces and debug errors,
  sensitive data in URLs, PII and known-malicious script hosts, and reports every
  other rule as a warning (skipped if the repo already has one).

ZAP's default crawler does not run JavaScript. For single-page apps set
`ZAP_AJAX=1` in `.har/harness.env` to crawl with a headless browser (slower); the
stage warns when it detects such an app without it. The browser crawler also
clicks buttons.

The stage runs the official `ghcr.io/zaproxy/zaproxy` image, so it needs Docker
running. It scans `ZAP_TARGET` when set, otherwise the first slot port that
answers (`FE_PORT`, then `API_PORT`), and fails with a clear error when no app is
up. On Linux, ZAP shares the host network, so the stage chooses a free proxy
port and retries once if that port is taken before ZAP binds it. If ZAP exits
while starting, the stage reports the error immediately. `ZAP_TARGET` must be on this machine (`localhost`, `127.0.0.1` or `[::1]`):
the stage refuses any other host, so it never crawls a shared environment. ZAP runs with `-silent`, so it makes no update or add-on calls. Reports land in
`.har/artifacts/dast/`. See `.har/stages/ZAP.md` after install for choosing which
rules fail.
