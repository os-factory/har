# Bombadil: authoring & adaptation guide

The `ui-properties` stage runs [Bombadil](https://github.com/antithesishq/bombadil)
against the slot's running web app. Bombadil clicks, types, scrolls and navigates
at random, and checks the repo's properties after every step. A violated property
fails the stage. Each violation is reported with the value that broke it, the page,
the steps before it and the command that replays it.

The stage uses Bombadil's fuzz mode. It starts many short runs from the first page,
several at a time, and each run switches off a random set of actions (swarm
testing). In local trials this found a bug hidden behind a specific click sequence
7 times out of 8 within 60 seconds, where a single long run found it 2 times out
of 10.

## Prerequisite

Chrome or Chromium. Bombadil finds it through `CHROME`, `PATH`
(`google-chrome`, `chromium` and similar) or the usual install folders. Bombadil
runs on Linux (x64 or arm64) and Apple Silicon macOS.

The stage uses the repo's installed `@antithesishq/bombadil` when there is one.
Otherwise it installs the version the repo pins (else 0.9.0) once into
`~/.cache/har/bombadil/` with npm, about 50 MB. It looks for the install and the
pin in the spec's folder first (a `bombadil/package.json` beside the spec), then in
each folder up to the repo root. It needs Bombadil 0.8.0 or later, the first
release with the trace files it reads violations from. On an older pin the stage
stops with an error: set `HARNESS_BOMBADIL_VERSION=0.9.0`, and check the spec still
loads on it.

## The app under test

The stage explores `http://localhost:<FE_PORT>`, or `http://localhost:<API_PORT>`
when only the API port answers (a single-process app runs there). `BASE_URL` in
`.har/harness.env` wins. `HARNESS_BOMBADIL_URL` picks the first page, as a path
(`/app`) or a full `http://localhost:<port>` URL. That URL is also the boundary
Bombadil stays inside. The stage only tests the slot's app, so a URL on another
host is an error.

An app behind a login needs a session. Pass a cookie or a header through
`HARNESS_BOMBADIL_ARGS`, such as `--cookie "session=<value>; Path=/"` or
`--header "Authorization=Bearer <token>"`, using a test account's values.

## Properties

With no spec, Bombadil checks its built-in properties after every step.

| Property | Breaks when |
|---|---|
| `noUncaughtExceptions` | the page throws an uncaught exception |
| `noUnhandledPromiseRejections` | a promise rejection goes unhandled |
| `noConsoleErrors` | the page calls `console.error` |
| `noHttpErrorCodes` | a page loads with an HTTP status of 400 or above |

A spec adds the repo's own properties and steers the exploration. The stage reads
`bombadil/spec.ts`, `bombadil/specification.ts` (or `.js`), or the file in
`HARNESS_BOMBADIL_SPEC`. A spec is a TypeScript module.

```typescript
import { always } from "@antithesishq/bombadil";
import { extract } from "@antithesishq/bombadil/browser";
export * from "@antithesishq/bombadil/browser/defaults";

const count = extract((state) => Number(state.document.querySelector("#count")?.textContent ?? 0));

// The cart count is never negative.
export const countNeverNegative = always(() => count.current >= 0);
```

`export *` from the defaults keeps the built-in properties and actions. To keep
Bombadil away from part of the page (a sign-out link, a delete button), filter the
default `clicks` and export only the filtered generator. The
[specification manual](https://antithesishq.github.io/bombadil/) has the operators
(`always`, `eventually`, `next`), extractors and action generators.

## Running

```bash
./.har/stages/ui-properties.sh <agent-id>
```

| Setting | Default | What it does |
|---|---|---|
| `HARNESS_BOMBADIL_SPEC` | `bombadil/spec.ts` or `bombadil/specification.ts` when present | The spec file, relative to the work dir |
| `HARNESS_BOMBADIL_URL` | the slot's app | The first page, as a path or a `http://localhost` URL |
| `HARNESS_BOMBADIL_TIME_LIMIT` | `60s` | The time budget, such as `30s`, `2m` or `1h`. Runs last at most 10 seconds each |
| `HARNESS_BOMBADIL_PARALLELISM` | `4` | Runs at a time, 1 to 16. Each one is a Chrome. Lower it on a small machine |
| `HARNESS_BOMBADIL_FAIL_ON` | `violation` | `never` makes a violation pass, listed in the note |
| `HARNESS_BOMBADIL_VERSION` | the repo's install, else its pin, else 0.9.0 (0.8.0 or later) | The Bombadil release to install into the cache |
| `HARNESS_BOMBADIL_ARGS` | none | More `bombadil browser fuzz` flags, such as `--cookie`, `--header`, `--width`, `--allow-url` |

The stage sets the time budget, parallel runs, swarm, headless, the output path and
`--exit-on-violation` itself. On Linux it adds `--no-sandbox`, which CI runners
need.

| Result | Stage |
|---|---|
| No property broke in the time budget | pass, with the number of runs |
| A property broke | fail, with each violation, the value that broke it, the page, the step and the replay command |
| A property broke and `HARNESS_BOMBADIL_FAIL_ON=never` | pass, with the violations in the note |
| The slot's app does not answer | error, telling the person to start it |
| The page offers nothing to do, Chrome does not start, or the spec does not load | error, with the cause and Bombadil's error lines |
| npm is missing or the install fails | error |

A pass means Bombadil found no violation in the time budget. A longer budget or a
spec that steers it toward the risky part of the app finds more.

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/ui-properties/report.json` | The command, the settings, and each violation with the last 10 steps before it |
| `.har/artifacts/ui-properties/bombadil.log` | The command and Bombadil's output |
| `.har/artifacts/ui-properties/traces/` | The trace of each run that broke a property. Runs without a violation are deleted |

The stage prints a JSON summary to stdout with `status`, `url`, `spec`,
`bombadil_version` and where it came from (`bombadil_from`), `command`, `runs`,
`reason`, `note` and `violations`. Exit code 0 means pass and 1 means fail or
error (`status: "error"` and an `error` message in the JSON).

To look at a violation, open its trace in Bombadil's inspector, or run its `replay`
command from the result. Both use the Bombadil the stage ran and the trace's full
path:

```bash
bombadil browser inspect .har/artifacts/ui-properties/traces/run-3.bin
bombadil trace .har/artifacts/ui-properties/traces/run-3.bin
```

A replay follows the recorded clicks by position, so it only reproduces the bug on
the same page layout.

## Tuning what fails

- **A real violation.** Fix the app. The steps in `report.json` and the trace show
  how Bombadil got there.
- **A property that does not hold for this app** (a console error from a
  third-party script, an expected 404 page). Tell the person. Narrowing the spec,
  such as exporting the built-in properties except `noConsoleErrors`, is their
  decision.
- **A violation that appears only sometimes.** Bombadil explores at random, so a
  run can miss a bug that another run finds. Report the violation with its replay
  command. Every violation is a real path through the app.

## Running it like the repo's CI

When the repo already runs Bombadil in CI, its CI decides how this stage is set
up. This takes priority over any general instruction to make the stage pass. Copy
the spec, the first page, the time limit and any flags into `.har/harness.env`.

| In CI | Setting |
|---|---|
| `bombadil-action` with `specification: ./e2e/bombadil/spec.ts` | `HARNESS_BOMBADIL_SPEC=e2e/bombadil/spec.ts` |
| `origin: http://localhost:3000/dashboard` | `HARNESS_BOMBADIL_URL=/dashboard` |
| `time-limit: 5m` | `HARNESS_BOMBADIL_TIME_LIMIT=5m` |
| `headers:` or `cookies:` | `HARNESS_BOMBADIL_ARGS` with `--header` or `--cookie` |
| A pinned `version:` | `HARNESS_BOMBADIL_VERSION` |

Report to the person, without changing it, any CI setup that looks weak, such as a
Bombadil job with `continue-on-error`, a spec that exports no properties, or a
time limit of a few seconds.
