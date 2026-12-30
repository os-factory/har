# Postman: authoring & adaptation guide

The `api-collections` stage runs the repo's [Postman](https://www.postman.com)
collections with [Newman](https://github.com/postmanlabs/newman), Postman's
open-source collection runner, against the slot's running API. Each request's test
scripts decide the verdict. A failed assertion, a test script that throws or a
request that errors fails the stage, named with the request, the test and the error.

## Prerequisite

Node.js. The stage uses the repo's installed `newman` when there is one.
Otherwise it installs the version the repo pins in `package.json` (else 6.2.3)
once into `~/.cache/har/newman/` with npm, about 60 MB. It looks for the install
and the pin in the collection's folder first, then in each folder up to the repo
root.

Newman needs no Postman account. It runs collection files, so the collections the
stage runs are the ones exported into the repo (or a URL in
`HARNESS_POSTMAN_COLLECTION`).

## Collections and environment

With no setting, the stage runs every collection in the repo: any `.json` file with
the Postman collection schema (`https://schema.getpostman.com/json/collection/...`),
whatever its name. It skips `node_modules`, `dist`, `build`, `vendor` and similar
folders. `HARNESS_POSTMAN_COLLECTION` picks them instead, as a comma-separated list
of paths or URLs.

The stage uses the repo's Postman environment file when it has exactly one (a
`.json` file with `"_postman_variable_scope": "environment"`).
`HARNESS_POSTMAN_ENVIRONMENT` picks one when there are several, or when the one
CI uses is a URL.

## The API under test

The stage runs against `http://localhost:<API_PORT>`, or
`http://localhost:<FE_PORT>` when only the frontend port answers (an app that
serves its API and pages from one process). `BASE_URL` in `.har/harness.env` wins.
`HARNESS_POSTMAN_URL` changes it, as a path (`/api`) or a full
`http://localhost:<port>` URL. The stage only tests the slot's API, so a URL on
another host is an error.

A collection holds its API's address in a variable, such as `{{baseUrl}}`. The
stage points that variable at the slot's API:

1. `HARNESS_POSTMAN_URL_VAR` names the variable. The stage sets it to the slot's
   API URL, path included.
2. Otherwise, every variable in the collection or the environment whose value is a
   localhost URL (the API CI starts, such as `http://localhost:8000/api`) moves to
   the slot's host and port, keeping its path.
3. Otherwise, `baseUrl`, when the collection uses `{{baseUrl}}` and nothing
   defines it.

The stage passes these as `--env-var`, which wins over collection and global
variables. With none of them, the collection runs with its own URLs and the
result says so. Requests that went to a host outside this machine are listed in
the note.

An API behind a login needs credentials. Pass a test account's values with
`--env-var` or `--global-var` in `HARNESS_POSTMAN_ARGS`, such as
`--env-var "EMAIL=test@example.com" --env-var "PASSWORD=$TEST_PASSWORD"`.

## Running

```bash
./.har/stages/api-collections.sh <agent-id>
```

| Setting | Default | What it does |
|---|---|---|
| `HARNESS_POSTMAN_COLLECTION` | every collection in the repo | Comma-separated collection paths (relative to the work dir) or URLs |
| `HARNESS_POSTMAN_ENVIRONMENT` | the repo's environment file, when it has exactly one | An environment file path or URL |
| `HARNESS_POSTMAN_URL` | the slot's API | The API's URL, as a path or a `http://localhost` URL |
| `HARNESS_POSTMAN_URL_VAR` | localhost-valued variables, else `baseUrl` | The variable that holds the API's base URL |
| `HARNESS_POSTMAN_NEWMAN_VERSION` | the repo's install, else its pin, else 6.2.3 | The Newman release to install into the cache |
| `HARNESS_POSTMAN_ARGS` | none | More `newman run` flags, such as `--folder`, `--iteration-data`, `--env-var`, `--global-var`, `--delay-request`, `--bail` |

The stage sets the reporters, the environment flag, colour and Unicode output
itself. It gives each request 60 seconds (`--timeout-request 60000`) unless
`HARNESS_POSTMAN_ARGS` sets `--timeout-request`.

| Result | Stage |
|---|---|
| Every request ran and every assertion passed | pass, with the number of requests and assertions |
| An assertion failed, a test script threw or a request errored | fail, with each failure's request, test and error |
| The slot's API does not answer | error, telling the person to start it |
| No collection in the repo | error, saying how to add or name one |
| Newman stopped without a report (a collection that does not parse, a URL that does not load) | error, with Newman's error lines |
| npm is missing or the install fails | error |

A request that errors (connection refused, a `{{variable}}` left in the URL) also
fails every assertion on its response. The reason names the request error alone,
and the full list is in `report.json`. A collection with no test assertions passes
as long as its requests answer, and the note says so.

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/api-collections/report.json` | The collections, the environment, the variables the stage set, each run's command and counts, and every failure |
| `.har/artifacts/api-collections/newman.log` | Each command and Newman's output |
| `.har/artifacts/api-collections/runs/<n>.json` | Newman's JSON report for the n-th collection, with every request and response |

The stage prints a JSON summary to stdout with `status`, `url`, `collections`,
`environment`, `variables`, `newman_version` and where it came from
(`newman_from`), `runs`, the request and assertion counts, `reason`, `note` and
`failures`. Exit code 0 means pass and 1 means fail or error (`status: "error"` and
an `error` message in the JSON).

## Tuning what fails

- **A real failure.** Fix the API. The failure names the request and the test, and
  `runs/<n>.json` holds the response it got.
- **A test that depends on data the slot's API lacks** (a seeded user, an existing
  record). Seed it the way CI does, and tell the person what the test needs.
- **A test that does not hold for this API**, or a request that targets a shared
  environment. Tell the person. Changing the collection is their decision.

## Running it like the repo's CI

When the repo already runs Newman or the Postman CLI in CI, its CI decides how this
stage is set up. This takes priority over any general instruction to make the stage
pass. Copy the collection, the environment and any flags into `.har/harness.env`.

| In CI | Setting |
|---|---|
| `newman run tests/api.json` | `HARNESS_POSTMAN_COLLECTION=tests/api.json` |
| `newman run https://raw.githubusercontent.com/.../Conduit.postman_collection.json` | `HARNESS_POSTMAN_COLLECTION=<that URL>` |
| `-e tests/ci.postman_environment.json` | `HARNESS_POSTMAN_ENVIRONMENT=tests/ci.postman_environment.json` |
| `--global-var "APIURL=http://localhost:8080/api"` | `HARNESS_POSTMAN_URL_VAR=APIURL` and `HARNESS_POSTMAN_URL=/api` |
| Other `--global-var`, `--env-var`, `--folder`, `-d`, `--delay-request` | `HARNESS_POSTMAN_ARGS` |
| `postman collection run ./collection.json` (Postman CLI on a file) | `HARNESS_POSTMAN_COLLECTION=collection.json` |

A Postman CLI or Newman step that loads the collection from the Postman cloud (a
collection ID with `postman login`, or `--postman-api-key`) needs an account the
stage does not have. Ask the person to export the collection into the repo.

Report to the person, without changing it, any CI setup that looks weak, such as a
Newman step with `continue-on-error` or `--suppress-exit-code`, or a collection
with no test assertions.
