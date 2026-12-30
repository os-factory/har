# Postman plugin

Adds an `api-collections` stage that runs the repo's
[Postman](https://www.postman.com) collections with
[Newman](https://github.com/postmanlabs/newman) against the slot's running API.
A failed test assertion or a request that errors fails the stage.

```bash
har env add-plugin postman
```

The stage finds every collection in the repo by its schema, uses the repo's
environment file, and points the collection's base URL variable at the slot's
API. Newman needs no Postman account. See `.har/stages/POSTMAN.md` after install.
