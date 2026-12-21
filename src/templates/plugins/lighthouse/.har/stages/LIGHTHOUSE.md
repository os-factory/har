# Lighthouse CI (`web-audit` stage)

Installed by `har env add-plugin lighthouse`. The `web-audit` stage (kind `test`,
tier `full`) runs [Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci)
against the app running in the agent slot on every `har env verify --full`. It
uses the repo's own Lighthouse CI config, so the stage checks the same pages
with the same assertions as CI, and it fails when an error-level assertion fails.

## Requirements

- **The app up in the slot.** `har env launch <id>` starts it. Lighthouse
  measures what the slot serves, so launch must serve the app the way CI does
  (a production build when CI audits one).
- **Node.js and npm.** The stage runs `@lhci/cli` at `HARNESS_LHCI_VERSION`
  (0.18.0 by default, which runs Lighthouse 13.9.0 and needs Node.js 22.19 or
  newer). It uses `lhci` on PATH or `HARNESS_LHCI_BIN` at that version.
  Otherwise npm installs it once into `~/.cache/har/lhci/<version>` (about 130 MB).
  The repo's own `node_modules` is left alone.
- **Chrome or Chromium.** The stage takes the first of:
  1. `HARNESS_LHCI_CHROME_PATH`
  2. `CHROME_PATH`
  3. Google Chrome or Chromium installed on the machine (`/Applications` on
     macOS, `google-chrome-stable`, `google-chrome`, `chromium` or
     `chromium-browser` on PATH)
  4. Chrome for Testing from Playwright's browser cache or puppeteer's cache

  On macOS, Google Chrome 159 and Playwright's Chrome for Testing 159 both
  work. On Linux without a browser, `npx @puppeteer/browsers install chrome@stable`
  downloads Chrome for Testing into the current folder, and
  `HARNESS_LHCI_CHROME_PATH` points the stage at it. Chrome running as root or
  in a container needs `HARNESS_LHCI_CHROME_FLAGS="--no-sandbox"`. A path that
  does not exist fails the stage. The stage checks it because lhci itself
  quietly falls back to another installed Chrome.

## What it runs

The stage runs lhci in the work dir (or `HARNESS_LHCI_DIR`), the folder CI
runs it in:

```bash
lhci collect --config=<rc> --url=<slot url>... --numberOfRuns=<n> \
  --startServerCommand= --staticDistDir= --chromePath=<chrome>
lhci assert --config=<rc>
lhci upload --config=<rc> --target=filesystem --outputDir=.har/artifacts/web-audit/reports
```

lhci reads everything else from the config as CI does: Lighthouse settings
(`preset`, `throttlingMethod`, `throttling`, `chromeFlags`, `onlyCategories`),
the assertions, presets, `assertMatrix` and budgets, and `puppeteerScript`.
The stage changes only these:

| In the config | In the stage |
|---|---|
| `collect.url` | the same path, query and hash on the slot's app |
| `collect.staticDistDir` with no URLs | the HTML files lhci would find in that folder (same depth, limit and blocklist), on the slot's app |
| no URLs and no `staticDistDir` | the HTML files in the first of `dist`, `build`, `out`, `_site` and `public` that has any, as `lhci autorun` picks, else `/` |
| `collect.startServerCommand` | left out, since the slot's app is already running |
| `upload.target` | `filesystem`, into `.har/artifacts/web-audit/reports` |

The slot's app is `HARNESS_LHCI_BASE_URL` when set, otherwise the first of
`http://localhost:$FE_PORT` and `http://localhost:$API_PORT` that answers. It
must be on this machine. Every URL must answer with a status below 400 before
Chrome starts, so a wrong mapping fails fast and names the URL.

Assertions follow `lhci autorun`:

| The config has | The stage asserts |
|---|---|
| an `assert` section | that section |
| no `assert` and no `upload` section, or no config at all | `lighthouse:recommended` (or `HARNESS_LHCI_PRESET`) |
| an `upload` section and no `assert` section | nothing, as autorun skips `lhci assert` (or `HARNESS_LHCI_PRESET`) |

`HARNESS_LHCI_BUDGETS` runs `lhci assert --budgetsFile=<file>`. lhci refuses a
budgets file together with assertions from the config, as it does in CI.

## Serving a static build

For `staticDistDir` setups, the plugin ships `.har/stages/web-audit-serve.cjs`.
It serves a folder on `$PORT` the way lhci's server does in CI (static files,
gzip for text from 1 kB, `Cache-Control: public, max-age=0`, `index.html` for
folders, and every unknown path answered with `index.html` under `--spa`). Make
it the app process in `.har/ecosystem.agent.template.cjs`:

```js
{
  name: 'har-${HARNESS_PROJECT_NAME}-agent-${AGENT_ID}-api',
  script: 'node',
  args: '.har/stages/web-audit-serve.cjs dist',
  cwd: __dirname,
  env: { ...env, PORT: env.API_PORT },
},
```

Build the folder before launch, or in `HARNESS_INSTALL_CMD`, as CI builds it
before lhci runs. The folder is the server's root, as in lhci, so a page that
loads `../src/app.js` gets a 404 locally exactly as it does in CI.

## What fails the stage

| Check | Fails when |
|---|---|
| Assertions | `lhci assert` exits 1 with an error-level assertion in `assertion-results.json`. Warn-level failures are listed and noted, and the stage passes, as `lhci assert` does |
| Collect | Lighthouse can't load or audit a page (lhci retries each run up to 3 times). The result names Lighthouse's runtime error |
| App | no app answers on the slot's ports or `HARNESS_LHCI_BASE_URL`, or a mapped URL returns 4xx or 5xx |
| Tools | lhci can't be installed or is at another version, Node.js is older than lhci needs, or no Chrome is found |
| Settings | a setting below has a value it doesn't accept |

## Output

The JSON summary holds `status`, `outcome` (`passed`, `failed` or `error`),
the lhci and Lighthouse versions, the Chrome used, the config file, the base
URL and where the URLs came from, the runs per URL, where the assertions came
from, and for each URL the CI URL it maps, the run count and the median score
of every Lighthouse category. `failed_assertions` lists each failure with its
URL, audit, level, operator, expected and actual value, and marks the ones that
measure performance. `machine` records the benchmark index, throttling method,
CPU slowdown and form factor of the runs. `notes` reports what differs from CI
and the weak spots in the CI setup.

Files in `.har/artifacts/web-audit/`:

- `reports/`: an HTML and a JSON report per run and lhci's `manifest.json`
- `assertion-results.json`: lhci's assertion results
- `lighthouseci/`: the raw Lighthouse results (LHR) lhci collected
- `plan.json`: the config, URL mapping, runs and assertion source used
- `lhci.log`: every lhci command and its output

## Settings (`.har/harness.env`)

| Setting | Default | What it sets |
|---|---|---|
| `HARNESS_LHCI_VERSION` | `0.18.0` | the `@lhci/cli` release to run |
| `HARNESS_LHCI_CONFIG` | the `lighthouserc` file lhci finds | the config file, relative to `HARNESS_LHCI_DIR`, or `none` for no config (`--no-lighthouserc`) |
| `HARNESS_LHCI_DIR` | the work dir | the folder CI runs lhci in, relative to the work dir |
| `HARNESS_LHCI_URLS` | the config's URLs | paths or URLs to audit, separated by spaces or commas, mapped onto the slot's app |
| `HARNESS_LHCI_STATIC_DIST_DIR` | the config's `staticDistDir` | the build folder whose HTML files are audited when no URLs are set, relative to `HARNESS_LHCI_DIR` |
| `HARNESS_LHCI_RUNS` | the config's `numberOfRuns`, else 3 | Lighthouse runs per URL |
| `HARNESS_LHCI_PRESET` | `lighthouse:recommended` when nothing else asserts | `lighthouse:recommended`, `lighthouse:no-pwa`, `lighthouse:all` or `none`, used when the config has no assertions |
| `HARNESS_LHCI_BUDGETS` | none | a budgets file for `lhci assert --budgetsFile` |
| `HARNESS_LHCI_UPLOAD` | `filesystem` | `temporary-public-storage` or `lhci` also uploads the reports there (the `lhci` target reads the server URL and token from the config or `LHCI_TOKEN`) |
| `HARNESS_LHCI_REPORT_ONLY` | `0` | `1` passes the stage when error-level assertions fail, with a note |
| `HARNESS_LHCI_CHROME_PATH` | found as above | the Chrome or Chromium binary |
| `HARNESS_LHCI_CHROME_FLAGS` | the config's `chromeFlags` | Chrome flags, replacing the config's |
| `HARNESS_LHCI_BASE_URL` | the slot's first answering port | the slot app's base URL, on this machine |
| `HARNESS_LHCI_BIN` | `lhci` on PATH, else the cache | path to an `lhci` at `HARNESS_LHCI_VERSION` |

## Running it like the repo's CI

When the repo runs Lighthouse CI in CI, its CI decides how this stage is set
up. This takes priority over any general instruction to make the stage pass.
Copy it into `.har/harness.env` and make `har env launch` serve the app the way
CI serves it:

| In CI | Setting or change |
|---|---|
| `npm i -g @lhci/cli@<version>` or `npx @lhci/cli@<version>` | `HARNESS_LHCI_VERSION=<version>` |
| `@lhci/cli` unpinned or `latest`, or `treosh/lighthouse-ci-action` (v12 bundles `@lhci/cli` `^0.15.1`, v13 bundles `^0.18.0`) | keep the pinned default, or set the release the action bundles, and report that CI's version floats |
| `lhci autorun --config=<path>`, or the action's `configPath` | `HARNESS_LHCI_CONFIG=<path>` |
| `working-directory:` for the lhci step | `HARNESS_LHCI_DIR=<folder>` |
| `--collect.url=...`, or the action's `urls` | `HARNESS_LHCI_URLS` with the same paths |
| `--collect.staticDistDir=<folder>` | `HARNESS_LHCI_STATIC_DIST_DIR=<folder>` |
| `--collect.numberOfRuns=<n>`, or the action's `runs` (1 when neither the input nor the config sets it) | `HARNESS_LHCI_RUNS=<n>` |
| The action's `budgetPath`, or `--assert.budgetsFile` | `HARNESS_LHCI_BUDGETS=<file>` |
| `--assert.preset=...` with no config assertions | `HARNESS_LHCI_PRESET` |
| `lhci autorun --upload.target=...` and no `assert` section in the config (autorun then skips `lhci assert`) | `HARNESS_LHCI_PRESET=none` |
| `--collect.settings.chromeFlags=...` | `HARNESS_LHCI_CHROME_FLAGS` |
| The action without `configPath` and without `budgetPath` (it never runs `lhci assert`) | `HARNESS_LHCI_REPORT_ONLY=1` |
| `continue-on-error: true`, `\|\| true`, or the step's result ignored | `HARNESS_LHCI_REPORT_ONLY=1` |
| A build step before lhci (`npm run build`) and `startServerCommand` serving the build | make `har env launch` build the app and start the same server, so the slot serves what CI audits |
| `staticDistDir` (lhci serves the folder itself) | make `har env launch` build the folder as CI does and serve it with `node .har/stages/web-audit-serve.cjs <folder>` (add `--spa` when the config sets `isSinglePageApplication`). It serves files the way lhci's own server does, gzip included. See below |

What this stage doesn't copy. Report it to the person when CI uses it:

- URLs of a deployed preview (Vercel, Netlify). The stage maps their paths onto
  the slot's app, which runs this change locally
- `collect.method: psi` (PageSpeed Insights), which only reaches public URLs
- the upload to an LHCI server or temporary public storage, and the GitHub
  status checks `githubToken` or the LHCI GitHub App post. The stage keeps
  reports local unless `HARNESS_LHCI_UPLOAD` says otherwise, and never posts a
  status
- the action's `uploadArtifacts`, `artifactName` and `basicAuth*` inputs
- environment variables starting with `LHCI_` that CI sets for the step

Report weak CI setups too:

- every assertion at `warn` (Lighthouse CI never fails the build)
- no assertions at all (an `upload` section and no `assert` section, or the
  action without `configPath` and `budgetPath`)
- one run per URL (scores move between runs, and lhci uses 3 by default)
- Lighthouse run only on a schedule or only on deploy previews
- an unpinned `@lhci/cli`

## Performance on a laptop and in CI

Lighthouse simulates a slow phone by default (`throttlingMethod: simulate`, a
4x CPU slowdown on top of the machine's own speed). Category scores for
accessibility, best practices and SEO come from the page itself and match CI.
Performance scores and timings depend on the machine's CPU, so a laptop and a
CI runner can disagree on the same commit.

Each run records the machine's benchmark index, and the stage reports the
median in `machine.benchmark_index`. Compare it with the `benchmarkIndex` in a
CI run's report (`environment.benchmarkIndex` in the LHR JSON). Assertion
results come first when comparing with CI, and failed assertions that measure
performance are marked `performance: true` with a note giving this machine's
benchmark index. To keep the two close:

- copy CI's `numberOfRuns` and Lighthouse settings unchanged, since lhci
  compares the median of the runs
- keep Lighthouse's default simulated throttling. Lighthouse's variability
  guide says it partly evens out hardware differences, and `devtools`
  throttling leaves them in
- run one Lighthouse job at a time on the machine, since parallel runs slow
  each other down (another slot's verify counts)
- compare against a CI run on the same commit before reading a performance
  failure as a regression
- run the `@lhci/cli` release CI runs. Each release bundles one Lighthouse
  version, and audits and scoring change between them

Measured on `paulirish/lite-youtube-embed` (commit `c9c0a2f`, 5 pages, 3 runs
each), comparing the stage on an Apple silicon Mac with the repo's GitHub
Actions run on `ubuntu-latest`:

| | GitHub Actions | Mac, `HARNESS_LHCI_VERSION=0.12.0` | Mac, default 0.18.0 |
|---|---|---|---|
| Lighthouse | 10.1.0 | 10.1.0 | 13.9.0 |
| Benchmark index | 3954 to 4379 | 3156 to 3221 | 3219 |
| Category scores | perf 1, a11y 1, best practices 0.92, SEO 0.91 | identical on every page | a11y 0.94 to 0.96, best practices 0.96, SEO 0.8 to 0.9 |
| Largest Contentful Paint (simulated) | 810 to 978 ms | 810 to 976 ms | |

With CI's lhci release, CI's settings and the build served like lhci serves
it, the scores matched on every page and the simulated timings stayed within
3 ms, although the two machines' benchmark indexes differ by about a quarter.
The default release scored the same pages differently, so set
`HARNESS_LHCI_VERSION` to CI's release when comparing results with CI.
Pages that do more work on the main thread than this one leave more room for
the machine to show in the timings.

## Declining a finding

Assertions live in the repo's `lighthouserc` file, reviewed like any other
change to the gate. Lower a threshold, set an audit to `warn` or `off`, or add
`assertMatrix` entries for specific URLs there, in CI and locally at once.
