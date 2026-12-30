---
title: MCP tools
description: Structured tools available from the HAR MCP server.
---

Start the server with `har mcp --repo <path>`. Every tool accepts an optional
`repo`; tools that act on a slot require `agentId`.

## Discovery and setup

| Tool | Inputs | Result |
| --- | --- | --- |
| `har_describe_project` | `repo` | Manifest, stack hints, scripts, stages, and slot limits |
| `har_init_harness` | `repo`, `force`, `smoke`, `profile` (`default` \| `cli` \| `ios`) | Agent scaffold path (do not run `har onboard`). Returns the scaffold and validation result, plus a `docker` block (`cliInstalled`, `daemonRunning`, `version`, `warning`) — Docker is required for Mission Control and harness infra |
| `har_maintain` | `repo`, optional `finalize`, `summary`, `verifyLine` | Validation issues, template drift, and the maintenance bundle report; `mergedFiles` lists the `.har/` files it updated with clean upstream template merges, and `upgradeSlots` is set on the first run after a CLI upgrade while slots are still running; `finalize: true` records a completed manual adaptation in `.har/manifest.json`. A repo with neither a `verificationStages` list nor the `verify` pipeline gets `verifyLine: "missing"` and `verifyLineHint`, and nothing is written; `verifyLine: true` creates the pipeline, required at `full` (`verifyLine: "created"`). `stagesMarkedNoReuse` lists the stages of installed bundled plugins it marked `"reuse": false`. `verifyLineMigration` says whether a `verificationStages` list moved to the `verify` pipeline (with any renamed pipeline and unregistered ids, and `addedToVerifyLine` when the list was added to HAR's own line) |
| `har_add_plugin` | `plugin` (bundled id, path, npm package, or git URL), optional `force`, `withCi` | Registered stage ids, files written, warnings, and next steps |

## Session lifecycle

| Tool | Inputs | Result |
| --- | --- | --- |
| `har_preflight_environment` | `agentId` | Readiness, blockers, warnings (including untracked worktree paths), and whether launch is safe |
| `har_launch_environment` | `agentId`, optional `worktree`, `claude`, `resume`, `workUnitId`, `source`, `sourceUrl`, `title`, `parentWorkUnitId`, `relatedLinks` | Work directory, branch, work/attempt IDs, URLs, and normalized stage result |

Pass `workUnitId`, `source`, and `sourceUrl` when the task names a tracker issue or
ticket (short repo-scoped id such as `widget-123`, not a provider-prefixed composite).
Use `relatedLinks` or `har_add_work_unit_link` for secondary URLs (GitHub PR, mirrored
issue, Bitbucket). Omit work metadata for ad-hoc work with no tracker identity.
When the work id is only known after launch, call `har_bind_work_unit` from the slot.
| `har_add_work_unit_link` | `workUnitId`, `source`, `url`, optional `label` | Append a related external link to an existing work unit |
| `har_bind_work_unit` | `workUnitId`, `agentId` or `cwd` (path inside the slot work dir), optional `source`, `sourceUrl`, `title`, `parentWorkUnitId`, `relatedLinks` | Bind or change the work unit of a running slot (same as `har env work-bind`): a new attempt; a replaced unit keeps its attempt and evidence and is closed as abandoned |
| `har_recover_environment` | `agentId` | Resumed failed or partial launch |
| `har_get_status` | optional `agentId` | Structured slot status (same source as `har env status --json`): worktree, branch, dirty state, readiness, last run/verify, and the stage in progress (`running`). A pure read — writes no run records |
| `har_get_logs` | `agentId`, optional `service` | Recent service output |
| `har_complete_environment` | `agentId`, optional `verify` | Reuse last matching full validation (or re-run when `verify=true`), teardown, and retained branch |
| `har_teardown_environment` | `agentId`, `deleteBranch` | Teardown result |

Every launch creates a new session from the main checkout's current HEAD.
Occupied slots always block a new launch: call `har_get_status`, then
`har_complete_environment` or `har_teardown_environment` to free the slot,
then launch again. Occupied-slot errors include the upcoming base — launch
never chooses `main` for you. `resume=true` is only for a failed or starting
session (or use `har_recover_environment`); it is not a way to replace an
active session.

## Execution

| Tool | Inputs | Result |
| --- | --- | --- |
| `har_run_stage` | `stageId` or `kind`, optional `agentId`, `args` | Normalized generic stage result |
| `har_run_verification` | `agentId`, `full` | Status, timing, and failed-step output (passing steps omit logs); `proof` outcome after a full verify when Factory Commits proofs are on, `proofHint` when that proof names no work unit (the slot is not bound to one), and `proofPublish` when that proof was sent to Kerno right away (pushed or not), or, with HEAD already on its upstream, published with its note; a `failed` one stays queued and is retried. In a repository with the `verify` pipeline, it runs that line (`full: false` up to `quick`, `full: true` up to `full` and then the other required pipelines), and it returns `line` and `requiredLines` |
| `har_doctor` | `repo` | Harness contract validation (same report as `har env doctor --json`): pass/fail checks plus findings with remedies; `isError` when the contract is broken |
| `har_kerno_status` | — | Read-only: the Kerno login (never tokens) and the repositories Kerno receives with their scopes (`off`/`usage`/`outline`/`full`, text `none`/`redacted`/`masked`/`raw`), same as `har kerno status --json`. Logging in and choosing repositories are human-only (`har kerno connect`, `har kerno repos`). `har_hq_status`, the 2.x name, still answers but is no longer listed |

Stage kinds are `setup`, `launch`, `verify`, `test`, `inspect`, `reset`,
`teardown`, and `custom`.

## Evidence

| Tool | Inputs | Result |
| --- | --- | --- |
| `har_list_artifacts` | optional `stageId` | Files, reports, screenshots, traces, videos, and URLs |
| `har_list_runs` | optional `stageId`, `limit` | Persisted run records |
| `har_get_run` | `runId` | One normalized run record |
| `har_proof_show` | optional `rev` | Read-only: `git factory show --json` output (note and trailers) with its exit `code`, and `proofs`: what each proof in the note is for (`policyId`, `lineId`/`stationId` for a pipeline run, `verdict`, `runId`); `isError` when `git-factory` is unavailable |
| `har_proof_verify` | optional `rev` (or `A..B`), `minLevel`, `allowedSigners`, `acceptCarried`, `covers` (`<policy>[:<stage>]`, one commit), `waitSeconds`, `remote` | `git factory verify --json` output (level and problems for each commit, `carriedFrom` for a carried proof) with its exit `code`; for one commit, `proofs` as for `har_proof_show`; with `covers`, `result.covers` and `result.coverage` (code `1` when it does not cover); with `waitSeconds`, `result.wait`. Read-only, except that waiting fetches the remote's notes and merges them into `refs/notes/factory` |
| `har_proof_carry` | `original`, `base`, optional `rebased` (default HEAD), `oldBase` | Writes a local note: `git factory carry --json` output with its exit `code`; `isError` when it refuses (the change differs, no passing proof) or `git-factory` is older than 0.3.0 |
| `har_proof_publish` | optional `revs` (default `[HEAD]`), `remote`, `timeoutSeconds` | Publishes proofs only, never a branch: the commits' notes when `HAR_FACTORY_PROOF_PUSH=on`, their proofs queued for Kerno when connected. The `pre-push` hook already does it on `git push`. `ok`, `status` (`disabled`, `nothing`, `published`, `failed`), `commits`, `notes`, `kerno`, `warnings`; never an error |

## Verification pipelines

A **verification pipeline** is a multi-station program with a cumulative gate. Pipeline
stages are registered in `.har/stages.json` but are **never** added to
`verificationStages` — `har_run_verification` is unaffected by installing one
(except the `verify` pipeline, which it runs in a repository without
`verificationStages`; see the CLI reference).
Verification plugins (which *do* join verify) use `har_add_plugin` instead.

| Tool | Inputs | Result |
| --- | --- | --- |
| `har_pipeline_create` | `id`, optional `title`, `description`, `stations`, `gateStage`, `optInEnv`, `force`, `personal` | Scaffolds `.har/lines/<id>/` (or the gitignored `.har/local/lines/<id>/` with `personal: true`) — manifest, program, gate stage, README — and returns its `scope`, files written and next steps |
| `har_pipeline_promote` | `pipeline` (a personal pipeline id) | Pipeline id, team `lineDirRel` and `programPath`, stage ids moved into `.har/stages.json`, `filesToCommit`, warnings, next steps, and `verificationStagesUnchanged: true`. One way: there is no demote |
| `har_pipeline_require` | `pipeline` (a team pipeline id), optional `station` (default: the pipeline's last) | Pipeline id, `station` it is now required up to, `previousStation` if it was already required, and `ledgerPath` (`.har/lines.json`) to commit. Personal pipelines are refused |
| `har_pipeline_unrequire` | `pipeline` (a team pipeline id) | Pipeline id, `previousStation` (absent when it was not required — a no-op), and `ledgerPath` |
| `har_add_pipeline` | `pipeline` (local id, path, npm package, or git URL), optional `force`, `personal` | Installed pipeline id, `scope` (`team` or `personal`), stations, registered stage ids, files written, program path, adaptation prompt path, and `verificationStagesUnchanged: true` |
| `har_pipeline_list` | optional `scope` (`team` or `personal`) | Installed pipelines with title, `scope`, `required` (when set), description, stations, progress and `runAll` (the station and `force` that run every station), plus pipelines available to install. A line that cannot be read is listed as `unreadable` |
| `har_pipeline_describe` | optional `pipeline` | What a pipeline checks and where it stands: description, stations with cumulative gate progress from run records, gate stages (description, registered, last run status), registered stages, any stage that leaked onto the verify plan, slots in flight, `runAll` and `runStationCommand`. Without `line`, every installed pipeline (`{ lines }`; a broken one comes back as `unreadable`). A pure read — writes no run records |
| `har_run_pipeline_gate` | optional `station`, `pipeline`, `pipelines`, `all`, `agentId`, `force`, `rerun` | With `station` and one pipeline: that pipeline's `scope` and per-stage results for every gate stage tagged at that station or earlier. Otherwise (every required pipeline by default, `pipelines`, or `all`): one such result per pipeline, `errors` for lines that could not run, and an overall `pass`. A line that already passed on this exact tree runs nothing and carries `reusedFrom`; a stage shared by several lines runs once per call (`reused` in the others). `rerun` runs everything. In CI the result carries `ciLines` (`rerun`: no earlier pass is reused). With proofs on, a line that ran carries `proof` (and `proofNote` when HEAD's note already holds the full verify's proof for the tree): its own Factory Commits proof, policy `line:<line>/<station>`. The `verify` pipeline, with `agentId`, is a verify: it records the full verification the commit gate reads and carries the `har-verify-full` proof (up to `full`) |

`har_add_pipeline` refuses a verification-plugin bundle, and `har_add_plugin`
refuses a pipeline bundle — the two apply paths are deliberately not
interchangeable.

These tools were called factory lines before HAR 2.19 (`har_line_list`,
`har_run_line_gate`, …). A call to an old name, or one that still sends `line`
or `lines`, returns an error that names the new tool or input.

## Mission Control

| Tool | Inputs | Result |
| --- | --- | --- |
| `har_control_up` | `repo`, `detach` | Starts local Mission Control and syncs remembered repositories. `notice` says Mission Control is removed in HAR 3.0 |

## Recommended agent sequence

```text
har_describe_project
har_get_status
har_preflight_environment
har_launch_environment
har_run_verification
har_run_verification(full: true)
har_complete_environment
```

MCP and CLI share the same core execution service. The structured MCP result is not
a separate implementation of the harness.
