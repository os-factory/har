# axe accessibility scan adaptation guide

The `a11y` stage runs [axe-core](https://github.com/dequelabs/axe-core) on pages
of the app the agent's slot launched. It opens each page in a headless browser,
runs axe on it and fails when axe reports a violation at or above the impact
threshold. axe finds missing alternative text, unnamed links and buttons, low
color contrast, missing form labels, broken ARIA, content outside landmarks and
more. Automated checks find part of the accessibility problems a person would,
so the stage complements manual testing.

The stage only reads pages. It scans the slot's app on this machine
(`http://localhost:<port>`) and refuses any other host.

## Prerequisite

Node 18 or later and npm, and the slot's app running (`har env launch <id>`).
Nothing else to install by hand. On first use the stage installs, once per
axe-core version:

1. `axe-core` at `HARNESS_AXE_VERSION` (4.14.1 by default), with
   `@axe-core/playwright` 4.14.1 and `playwright-core` 1.66.1, into
   `~/.cache/har/axe/<version>/` with npm. The repo's `package.json` and
   lockfile stay untouched.
2. Playwright's Chromium headless shell into `~/.cache/har/axe/browsers/`
   (about 200 MB), the first time the browser is needed.

A failed install or download fails the stage with the reason, and the npm and
download output in `.har/artifacts/a11y/a11y.log`.

### Why Playwright's browser

`@axe-core/cli` drives Chrome through ChromeDriver, and the ChromeDriver it
bundles must match the installed Chrome's major version. `@axe-core/cli` 4.14.1
bundles ChromeDriver 154, so on a machine with Chrome 159 it stops with
`session not created: This version of ChromeDriver only supports Chrome version 154`.
CI setups work around it with `browser-driver-manager` or a `chromedriver@<major>`
install. The stage runs the same axe-core through `@axe-core/playwright`, the
axe team's Playwright integration, with the Chromium build that
`playwright-core` pins, so the browser and its driver always match. It applies
the settings the way `@axe-core/cli` does. On the plugin's sample pages both
report the same rules, impacts and elements.

`HARNESS_AXE_BROWSER=chrome` runs the installed Google Chrome instead.

### Using the repo's own packages

When the repo already installs `axe-core`, `@axe-core/playwright` and
`playwright-core` (for example for axe checks inside its Playwright tests), set
`HARNESS_AXE_MODULES=node_modules` to load them from there and skip the cache
install. Its `axe-core` must be `HARNESS_AXE_VERSION`, or the stage stops with
both versions. Its Playwright then uses its usual browser folder and downloads
the browser there when it is missing.

## Settings

All settings go in `.har/harness.env`.

| Setting | Default | Effect |
|---|---|---|
| `HARNESS_AXE_URLS` | `/` | Pages to scan, space or comma separated. Paths are resolved against the app (`/ /docs/intro`), full URLs must be on this machine |
| `HARNESS_AXE_SITEMAP` | unset | A sitemap on the app (`/sitemap.xml`). Every `<loc>` is scanned, moved onto the slot's app the way pa11y-ci's `--sitemap-find`/`--sitemap-replace` do |
| `HARNESS_AXE_SITEMAP_EXCLUDE` | unset | Regular expression. Sitemap URLs that match are skipped, like pa11y-ci's `--sitemap-exclude` |
| `HARNESS_AXE_TAGS` | all rules | axe tags to run, comma separated (`wcag2a,wcag2aa,wcag21aa,best-practice`), like `--tags` |
| `HARNESS_AXE_RULES` | unset | Only these rule ids, like `--rules`. `@axe-core/cli` ignores `--rules` when `--tags` is given, so the stage refuses both |
| `HARNESS_AXE_DISABLE` | unset | Rule ids to skip, like `--disable` |
| `HARNESS_AXE_INCLUDE` | whole page | CSS selectors to scan, comma separated, like `--include` |
| `HARNESS_AXE_EXCLUDE` | unset | CSS selectors to leave out, comma separated, like `--exclude` |
| `HARNESS_AXE_IMPACT` | `minor` | Lowest impact that fails the stage: `minor` (any violation, like `axe --exit`), `moderate`, `serious` or `critical` |
| `HARNESS_AXE_LOAD_DELAY` | `0` | Milliseconds to wait after the page loads, like `--load-delay` |
| `HARNESS_AXE_TIMEOUT` | `90` | Seconds allowed for loading a page and for axe on it, like `--timeout` |
| `HARNESS_AXE_VERSION` | `4.14.1` | axe-core release to run |
| `HARNESS_AXE_BROWSER` | `chromium` | `chromium` (Playwright's) or `chrome` (the installed Google Chrome) |
| `HARNESS_AXE_NEEDS_REVIEW` | `0` | `1` also counts axe's needs-review (incomplete) results, such as contrast over a background image, the way pa11y's axe runner does. They show `needs_review: true` in the result |
| `HARNESS_AXE_REPORT_ONLY` | `0` | `1` keeps the violations in the report and passes the stage |
| `HARNESS_AXE_TARGET` | first slot port that answers | Base URL of the app, for an app served on another local port |
| `HARNESS_AXE_MODULES` | unset | A `node_modules` folder (relative to the repo) to load axe-core, `@axe-core/playwright` and `playwright-core` from |

A setting with a value the stage can't use stops the stage with a message naming
the setting, before anything is scanned.

## Running

```bash
./.har/stages/a11y.sh <agent-id>
```

The stage scans `HARNESS_AXE_TARGET`, or else the first of the slot's `FE_PORT`
and `API_PORT` that answers. When neither answers, it fails and says to launch
the slot. A page that can't be loaded (connection refused or reset, timeout)
fails the stage with an error. A page that answers with an HTTP error is still
scanned, as axe would, and the result carries a `note` naming it, since a
wrong path usually means the page list needs fixing.

## Artifacts

Written to the **main repo root**:

| Path | Content |
|---|---|
| `.har/artifacts/a11y/pages/<n>-<path>.json` | axe-core's full result for each page (violations, passes, incomplete, inapplicable), the format `axe --save` writes |
| `.har/artifacts/a11y/a11y.log` | Per-page rule summary, npm and browser download output, browser errors |

The stage prints a JSON summary to stdout with `status`, `outcome`, `target`,
`versions` (axe-core, `@axe-core/playwright`, `playwright-core`, browser), the
`settings` used, `pages_scanned`, `pages` (URL, HTTP status, violations, failing),
`violations`, `failing_count`, `nodes`, `by_impact`, `by_rule` (impact, help,
pages, elements, whether it fails), the first 50 `failing` violations with the
first element's selector, and `note` or `error`.

Exit code 0 means pass. Exit code 1 means axe found violations at or above the
threshold (`outcome: "failed"`) or the scan could not run (`outcome: "error"`
with an `error` message). With `HARNESS_AXE_REPORT_ONLY=1` the stage passes and
keeps `outcome: "failed"` with a `note`.

## Accepting known violations

- **Rules.** `HARNESS_AXE_DISABLE=color-contrast,region` skips rules everywhere.
- **Parts of the page.** `HARNESS_AXE_EXCLUDE=#cookie-banner,.third-party-widget`
  leaves elements the team does not own out of the scan.
- **By impact.** `HARNESS_AXE_IMPACT=serious` fails only on serious and critical
  violations and lists the rest in the report.
- **Report only.** `HARNESS_AXE_REPORT_ONLY=1` passes the stage and keeps every
  violation in the report.

## Running it like the repo's CI

When the repo already runs axe against its built or served app, its CI decides
how this stage is set up. This takes priority over any general instruction to
make the stage pass. Look for `@axe-core/cli` (`axe <url> ...`, `npx @axe-core/cli`),
pa11y-ci with `"runners": ["axe"]` in `.pa11yci`, `.pa11yci.json` or a config
passed with `--config`, and `axe` steps in workflows. First make
`har env launch` serve the app the way CI does (a production build served
statically, the dev server, the same base path). CI runners set `CI=true` and
have no coding agent attached, so build with the same environment. Next.js
16.4.3, for one, stops `next build` once to show an upgrade advisory when it
detects a coding agent from variables such as `CLAUDECODE` or `AI_AGENT`, and
`env -u AI_AGENT -u CLAUDECODE CI=true npm run build` builds it as CI does.
Then copy the setup into `.har/harness.env`:

| In CI | Setting |
|---|---|
| `axe http://localhost:3000 http://localhost:3000/docs` (one or more URLs) | `HARNESS_AXE_URLS='/ /docs'` |
| `--tags wcag2a,wcag2aa` | `HARNESS_AXE_TAGS=wcag2a,wcag2aa` |
| `--rules image-alt,label` | `HARNESS_AXE_RULES=image-alt,label` |
| `--disable color-contrast,region` | `HARNESS_AXE_DISABLE=color-contrast,region` |
| `--include main`, `--exclude '#ads'` | `HARNESS_AXE_INCLUDE=main`, `HARNESS_AXE_EXCLUDE='#ads'` |
| `--load-delay 2000` | `HARNESS_AXE_LOAD_DELAY=2000` |
| `--timeout 30` | `HARNESS_AXE_TIMEOUT=30` |
| `--exit` | Nothing to set (any violation fails) |
| No `--exit`, `\|\| true`, `\|\| echo ...`, or `continue-on-error: true` | `HARNESS_AXE_REPORT_ONLY=1` |
| A pinned `axe-core@4.12.1` | `HARNESS_AXE_VERSION=4.12.1` |
| `@axe-core/cli@4.12.1` | `HARNESS_AXE_VERSION` set to the newest 4.12 release (`npm view axe-core@4.12 version`), since each CLI release takes the newest patch of its own axe-core minor (`~4.12.1`) |
| `@axe-core/cli` unpinned or `@4` | Keep the default, the current release |
| pa11y-ci `urls` or URL arguments | `HARNESS_AXE_URLS` with their paths |
| pa11y-ci `--sitemap http://localhost:4000/sitemap.xml` | `HARNESS_AXE_SITEMAP=/sitemap.xml` |
| pa11y-ci `--sitemap-exclude pattern` | `HARNESS_AXE_SITEMAP_EXCLUDE=pattern` |
| pa11y with the axe runner and `"standard": "WCAG2AA"` (pa11y's default) | `HARNESS_AXE_TAGS=wcag2a,wcag21a,wcag2aa,wcag21aa,best-practice` |
| pa11y with the axe runner and `"standard": "WCAG2A"` | `HARNESS_AXE_TAGS=wcag2a,wcag21a,best-practice` |
| pa11y-ci with the axe runner (it fails on every issue it reports, and by default reports axe's critical and serious results, violations and needs-review alike) | `HARNESS_AXE_IMPACT=serious` and `HARNESS_AXE_NEEDS_REVIEW=1` |
| pa11y `"includeWarnings": true` (adds moderate results) | `HARNESS_AXE_IMPACT=moderate` |
| pa11y `"includeNotices": true` (adds minor results) | `HARNESS_AXE_IMPACT=minor` |
| pa11y `"levelCapWhenNeedsReview": "warning"` or `"notice"` | `HARNESS_AXE_NEEDS_REVIEW=0` unless warnings or notices are included |
| pa11y `ignore` entries that are axe rule ids | `HARNESS_AXE_DISABLE` with those ids (HTML_CodeSniffer codes such as `WCAG2AA.Principle1...` belong to the htmlcs runner, leave them out) |
| pa11y `rootElement` | `HARNESS_AXE_INCLUDE` |
| pa11y `hideElements` | `HARNESS_AXE_EXCLUDE` |
| pa11y `wait` (milliseconds) | `HARNESS_AXE_LOAD_DELAY` |
| pa11y-ci `defaults.timeout` (milliseconds) | `HARNESS_AXE_TIMEOUT` in seconds |
| pa11y-ci@4 (pa11y 9, axe-core `~4.11.1`) | `HARNESS_AXE_VERSION` set to the newest 4.11 release (`npm view axe-core@4.11 version`) |

Some CI setups need a closer look:

- `@axe-core/cli` loads `axe.js` from the folder it runs in, then the repo's
  `node_modules/axe-core`, before its own copy. When CI runs it in a repo that
  installs `axe-core`, the repo's version is the one that ran. Copy that version.
- CI that scans a deployed preview or a staging URL scans another environment.
  Point the stage at the slot's own app and report the difference.
- A list of URLs built by a script (from the routes, the build output or the
  changed files) has no direct setting. Read the script, copy the pages it
  yields for the default branch, and report that the list is fixed here.

Not copied, so report them to the person:

- axe checks inside the repo's own tests (`@axe-core/playwright` or
  `axe-playwright` in Playwright specs, `cypress-axe`, `jest-axe`,
  `vitest-axe`). They run with the repo's test suite, in the stage that runs
  those tests. Leave them there and say so. When that is the repo's only axe
  check, keep this stage's defaults and tell the person which pages it scans.
- pa11y-ci's `threshold` (a number of errors allowed per page), `actions`
  (clicking and typing before the scan) and the `htmlcs` runner's own checks.
- `--browser firefox` or Safari. The stage runs Chromium or Chrome.
- Screenshots, HTML reports, PR comments and SARIF or issue uploads. The stage
  only writes its report.
- A page CI scans in a logged-in state. Report which pages need a login.

`@axe-core/cli` scans the browser's error page when a URL fails to load (and
`--exit` then fails on that page's violations). The stage stops with an error
that names the URL.

Report to the person, without changing it, any CI setup that looks weak:
axe in report-only mode (`continue-on-error`, `|| true`, no `--exit`), disabled
rules that cover a whole category such as `color-contrast`, a single page for a
multi-page app, `--include` limited to a small part of the page, or an
unpinned axe version. When the repo doesn't run axe, keep the defaults and add
the app's main pages to `HARNESS_AXE_URLS`.
