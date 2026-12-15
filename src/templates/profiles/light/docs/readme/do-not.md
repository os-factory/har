## Do not

- Work around a failing harness command with ad-hoc setup — fix the harness or report the failure
- Edit `.env.agent.<id>` by hand
- Start app servers, databases or containers from a stage — this profile verifies without them
- Edit the main checkout — all edits go under the session work dir
