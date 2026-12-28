# axe plugin sample

A small app for the axe plugin-ready samples. `server.js` serves the pages in
`public/`, one accessibility problem per page, on the slot's port.

`axe-stub/` stands in for `axe-core`, `@axe-core/playwright` and `playwright-core`
(cases point `HARNESS_AXE_MODULES` at it), so the samples download no browser.
It matches the rules on the page HTML instead of rendering it. The rule ids,
impacts, tags and texts are the ones real axe-core 4.14.1 reports for these
pages, and its errors are Playwright's own (missing Chromium, missing Google
Chrome, failed download, `net::` errors).
