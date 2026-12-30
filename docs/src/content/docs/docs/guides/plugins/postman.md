---
title: "Postman"
description: "Newman runs the repo's Postman collections against the slot's running API, and fails when a test assertion fails or a request errors"
---

```bash
har env add-plugin postman
```

This adds an `api-collections` test stage that runs the repo's
[Postman](https://www.postman.com) collections with
[Newman](https://github.com/postmanlabs/newman), Postman's open-source collection
runner, against the slot's running API. Each request's test scripts decide the
verdict. A failed assertion, a test script that throws or a request that errors
fails the stage, reported with the request, the test and the error, such as
`Items / Create item "status is 201": expected response to have status code 201
but got 200`.

The stage runs every collection in the repo, found by the Postman collection
schema whatever the file is called, or the paths and URLs in
`HARNESS_POSTMAN_COLLECTION`. It uses the repo's environment file when there is
exactly one, or `HARNESS_POSTMAN_ENVIRONMENT`. It points the collection at the
slot's API by moving every variable that holds a localhost URL to the slot's port,
or by setting the variable named in `HARNESS_POSTMAN_URL_VAR`. More `newman run`
flags go in `HARNESS_POSTMAN_ARGS`.

It uses the repo's installed `newman`, or installs the version the repo pins (else
6.2.3) into the user cache. Newman needs Node.js and no Postman account. It joins
the `verify` line at `full`.

`har onboard` adds the plugin to repos whose `package.json` depends on `newman`.
Reports land in `.har/artifacts/api-collections/`, with Newman's JSON report for
each collection. See `.har/stages/POSTMAN.md` after install.
