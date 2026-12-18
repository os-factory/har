import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import * as path from 'path';
import { LINE_SCOPES } from '../harness/line-scope';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { addPlugin, describeProject, initHarness, maintainHarness, VERIFY_LINE_MISSING_MESSAGE } from '../core/harness';
import { controlOtlpEndpoints, startControlAndSync } from '../core/control-lifecycle';
import { getHarPackageVersion } from '../core/package-version';
import { detectDockerStatus, formatDockerRequirementWarning } from '../core/docker-status';
import {
  completeEnvironment,
  getEnvironmentLogs,
  getEnvironmentStatus,
  launchEnvironment,
  listArtifacts,
  preflightEnvironment,
  runStage,
  runVerification,
  teardownEnvironment,
  verifyLineRunner,
} from '../core/run-service';
import { getRun, listRuns } from '../core/runs';
import {
  addLine,
  promoteLine,
  requireLine,
  unrequireLine,
  createLineBundle,
  describeLine,
  describeLines,
  listLines,
  runLineGate,
  runLineGates,
} from '../core/lines';
import { addWorkUnitLinks } from '../core/work-units';
import { FACTORY_PROOF_LEVELS, type FactoryProofQueryResult, runFactoryProofCarry, runFactoryProofQuery } from '../core/proof';
import { publishProofs } from '../core/proof-publish';
import { MAX_PROOF_WAIT_MS, parseCoversSpec, PROOF_STORES, runProofVerify } from '../core/proof-verify';
import { summarizeRequiredLines, verifyLinesNextStep } from '../core/verify-lines';
import { bindWorkUnit } from '../core/work-bind';
import { resolveHarnessRoot } from '../harness/manifest';
import { runDoctor } from '../harness/doctor';
import { collectTelemetryHealth, withTelemetryHealth } from '../core/telemetry-health';
import { collectIngestHealth, withIngestHealth } from '../core/ingest-health';
import { runHqUpgradeMigration } from '../core/hq-upgrade';
import { describeHqStatus } from '../core/portal-connect';
import { displayPortalTargetLabel, redactPortalTargetRecord } from '../core/portal-targets';
import {
  agentIdJsonProperty,
  subagentIdJsonProperty,
  objectJsonSchema,
  repoJsonProperty,
  stageKindJsonProperty,
} from './schema-tools';
import { slimVerificationResult } from '../core/results';
import { reportError } from '../core/error-reporting';
import { validateAgentId } from '../utils/validation';
import {
  AddWorkUnitLinkInputSchema,
  BindWorkUnitInputSchema,
  CompleteEnvironmentInputSchema,
  CompleteEnvironmentOutputSchema,
  DescribeProjectOutputSchema,
  EnvironmentRunOutputSchema,
  GetLogsInputSchema,
  TeardownEnvironmentInputSchema,
  InitHarnessInputSchema,
  LaunchEnvironmentInputSchema,
  LaunchEnvironmentOutputSchema,
  PreflightEnvironmentInputSchema,
  PreflightEnvironmentOutputSchema,
  ListArtifactsInputSchema,
  ListArtifactsOutputSchema,
  ListRunsInputSchema,
  ListRunsOutputSchema,
  GetRunInputSchema,
  GetRunOutputSchema,
  ProofQueryOutputSchema,
  ProofShowInputSchema,
  ProofVerifyInputSchema,
  ProofCarryInputSchema,
  ProofPublishInputSchema,
  ControlUpInputSchema,
  ControlUpOutputSchema,
  GetStatusOutputSchema,
  MaintainHarnessInputSchema,
  AddPluginInputSchema,
  AddLineInputSchema,
  LinePromoteInputSchema,
  LineRequireInputSchema,
  LineUnrequireInputSchema,
  CreateLineInputSchema,
  LineDescribeInputSchema,
  LineListInputSchema,
  RunLineGateInputSchema,
  RunStageInputSchema,
  RunVerificationInputSchema,
  RunVerificationOutputSchema,
  StageResultSchema,
} from './schemas';

export const HAR_MCP_TOOLS: Tool[] = [
  {
    name: 'har_describe_project',
    description: 'Read manifest, stack hints, available scripts, and harness stages for a repository.',
    inputSchema: objectJsonSchema({ repo: repoJsonProperty }),
  },
  {
    name: 'har_init_harness',
    description:
      'Scaffold .har/ boilerplate for a coding agent to adapt. Docker is required (Mission Control container + harness infra); the response reports Docker availability.',
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      force: { type: 'boolean' },
      smoke: { type: 'boolean' },
      profile: { type: 'string', enum: ['default', 'cli', 'ios'] },
    }),
  },
  {
    name: 'har_maintain',
    description:
      'Validate .har/ against the bundled templates: returns validation issues, drift, and a maintenance bundle report. Upstream template changes that merge cleanly are written into .har/ and listed in mergedFiles; upgradeSlots is set when slots outlived a CLI upgrade. Pass finalize=true (optionally with summary) to record a completed manual adaptation in .har/manifest.json.',
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      finalize: {
        type: 'boolean',
        description: 'Record the completed manual adaptation in .har/manifest.json',
      },
      summary: {
        type: 'string',
        description: 'Adaptation summary stored in the manifest (finalize only)',
      },
      verifyLine: {
        type: 'boolean',
        description:
          'Create the verify pipeline, required at full, when the repo has neither it nor a verificationStages list (commits then need it to pass). Without it the result only reports verifyLine: "missing"',
      },
    }),
  },
  {
    name: 'har_add_plugin',
    description:
      'Install a verification plugin (bundled id, local path, npm package, or git URL) that registers stages in .har/stages.json.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        plugin: {
          type: 'string',
          description: 'Bundled plugin id, local path (./plugin), npm package (@org/pkg), or git URL',
        },
        force: { type: 'boolean', description: 'Overwrite existing plugin files and stage entry' },
        withCi: {
          type: 'boolean',
          description: 'Also copy optional CI workflow files (skipped by default)',
        },
      },
      ['plugin'],
    ),
  },
  {
    name: 'har_launch_environment',
    description:
      'Start a FRESH agent session from the main checkout HEAD (switch that checkout to main first for a new unrelated task). Run BEFORE editing any file: returns workDir — ALL edits go there, never the main checkout. Occupied slots always block: call har_get_status, then har_complete_environment or har_teardown_environment, then relaunch — unless the session is failed/starting, in which case pass resume=true (or use har_recover_environment).',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        agentId: agentIdJsonProperty,
        worktree: {
          type: 'boolean',
          description:
            'Omit to use the user/repo setting (reported back as worktreeMode); set only when the user asks.',
        },
        claude: { type: 'boolean' },
        resume: {
          type: 'boolean',
          description:
            'Resume a failed or partial launch (status failed/starting) without creating a new worktree. Preserves worktree and env. Not usable to replace an active/completed slot — free it with har_complete_environment or har_teardown_environment first.',
        },
        workUnitId: {
          type: 'string',
          description:
            'Short repo-scoped work id (e.g. widget-123). Pass when the task names a tracker issue or ticket so Factory records work → attempt → evidence. Omit for ad-hoc work.',
        },
        source: {
          type: 'string',
          description: 'Tracker provider when binding work (e.g. github, linear).',
        },
        sourceUrl: {
          type: 'string',
          description: 'Canonical URL for the work item (e.g. GitHub issue URL).',
        },
        title: { type: 'string', description: 'Human-readable work title when known.' },
        parentWorkUnitId: {
          type: 'string',
          description: 'Optional parent work unit identifier.',
        },
        relatedLinks: {
          type: 'array',
          description:
            'Additional tracker links (append-only). Each item: source, url, optional label.',
          items: {
            type: 'object',
            properties: {
              source: { type: 'string' },
              url: { type: 'string' },
              label: { type: 'string' },
            },
            required: ['source', 'url'],
          },
        },
        subagentId: subagentIdJsonProperty,
      },
      ['agentId'],
    ),
  },
  {
    name: 'har_add_work_unit_link',
    description:
      'Append a related external link (PR, mirrored issue, alternate tracker) to an existing work unit.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        workUnitId: {
          type: 'string',
          description: 'Repo-scoped work unit id bound at launch.',
        },
        source: { type: 'string', description: 'Tracker provider (e.g. github, jira).' },
        url: { type: 'string', description: 'Canonical URL for the link.' },
        label: { type: 'string', description: 'Optional display label.' },
      },
      ['workUnitId', 'source', 'url'],
    ),
  },
  {
    name: 'har_bind_work_unit',
    description:
      'Bind (or change) the work unit of a slot that is already running — use when the work id is only known after reading the task. Pass agentId, or cwd inside the slot work dir. Rebinding to another unit starts a new attempt; the previous unit keeps its attempt, evidence and usage and is closed as abandoned. Binding the same unit again only merges metadata.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        agentId: {
          ...agentIdJsonProperty,
          description: 'Slot to bind. Omit to use the slot whose work dir contains cwd.',
        },
        cwd: {
          type: 'string',
          description: 'Path inside the slot work dir (the agent working directory) when agentId is omitted.',
        },
        workUnitId: {
          type: 'string',
          description: 'Short repo-scoped work id (e.g. FE-2071).',
        },
        source: {
          type: 'string',
          description: 'Tracker provider (e.g. github, linear).',
        },
        sourceUrl: {
          type: 'string',
          description: 'Canonical URL for the work item.',
        },
        title: { type: 'string', description: 'Human-readable work title.' },
        parentWorkUnitId: {
          type: 'string',
          description: 'Optional parent work unit identifier.',
        },
        relatedLinks: {
          type: 'array',
          description: 'Additional tracker links (append-only). Each item: source, url, optional label.',
          items: {
            type: 'object',
            properties: {
              source: { type: 'string' },
              url: { type: 'string' },
              label: { type: 'string' },
            },
            required: ['source', 'url'],
          },
        },
      },
      ['workUnitId'],
    ),
  },
  {
    name: 'har_recover_environment',
    description:
      'Resume a failed or partial agent launch without replacing the worktree. Alias for har_launch_environment with resume=true.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        agentId: agentIdJsonProperty,
        subagentId: subagentIdJsonProperty,
      },
      ['agentId'],
    ),
  },
  {
    name: 'har_preflight_environment',
    description:
      'Readiness gate before launch: checks ports, foreign PM2, Docker conflicts, occupied slot, and untracked paths that will be missing from a session worktree. Returns canLaunch with actionable blockers and warnings. Call before har_launch_environment.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        agentId: agentIdJsonProperty,
      },
      ['agentId'],
    ),
  },
  {
    name: 'har_run_stage',
    description: 'Run one generic harness stage by id or kind.',
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      stageId: { type: 'string' },
      kind: stageKindJsonProperty,
      agentId: agentIdJsonProperty,
      args: { type: 'array', items: { type: 'string' } },
    }),
  },
  {
    name: 'har_run_verification',
    description:
      'Run the project verification pipeline for an agent slot. Returns status, timing, and failed-step output (passing steps omit logs; stdout is not the raw JSON dump), plus `proof` (Factory Commits outcome) after a full verify when a proof was attempted (only when HAR_FACTORY_PROOF=notes|notes+trailers in .har/harness.env; unset means off), and `proofNote` when that proof was also added to the note on HEAD because HEAD already had the verified tree (re-verify after a rebase or amend), `proofPublish` when that proof was published right away: to Kerno when connected, pushed or not, and, when HEAD was already pushed to its upstream, its note too with HAR_FACTORY_PROOF_PUSH=on (otherwise the pre-push hook publishes the note on git push); never push refs yourself, and `proofHint` (one line) when that proof names no work unit because the slot is not bound to one — bind it with har_bind_work_unit and verify again so the proof and the Work-Unit trailer carry it. In a repo with the `verify` pipeline (no verificationStages), this runs that pipeline: up to `quick`, or with full: true up to `full` and then every other required pipeline (`requiredLines`; one that fails fails the call — `verification.status` is `fail` and `code` 1 — as it fails the commit gate) — `line` names the station run. Otherwise verification pipeline gates are never run here. After a pass, `lines` lists the installed pipelines (with the `verify` pipeline: only optional pipelines not green yet) with runAll (station, force) for this slot — check what one covers with har_pipeline_describe and run it with har_run_pipeline_gate (pipeline, runAll.station, runAll.force, agentId) if it covers your change.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        agentId: agentIdJsonProperty,
        full: { type: 'boolean' },
        pipeline: { type: 'string', description: 'Verification pipeline this verify runs under (needs station)' },
        station: { type: 'string', description: 'Station of the pipeline, recorded on the factory run' },
      },
      ['agentId'],
    ),
  },
  {
    name: 'har_doctor',
    description:
      'Validate the harness contract: harness.env schema, stages.json, stage scripts exist and are executable, lifecycle stages resolve, verificationStages ids resolve, port lanes are coherent, slot registry entries point at existing worktrees. Returns pass/fail with actionable findings.',
    inputSchema: objectJsonSchema({ repo: repoJsonProperty }),
  },
  {
    name: 'har_kerno_status',
    description:
      'Read-only: whether this machine is logged in to Kerno and which repositories it receives, at which scope (off/usage/outline/full, text none/redacted/masked/raw). Logging in and choosing repositories are human-only (har kerno connect, har kerno repos add).',
    inputSchema: objectJsonSchema({}),
  },
  {
    name: 'har_get_status',
    description:
      'Return structured slot status for one agent or all slots (same source as har env status/--json). Call BEFORE har_launch_environment when a slot may already be in use — shows worktree path, dirty state, branch, and readiness.',
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      agentId: agentIdJsonProperty,
    }),
  },
  {
    name: 'har_get_logs',
    description: 'Return recent logs for a slot/process.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        agentId: agentIdJsonProperty,
        service: { type: 'string' },
      },
      ['agentId'],
    ),
  },
  {
    name: 'har_teardown_environment',
    description: 'Stop a running agent environment slot. The session git branch is kept unless deleteBranch=true.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        agentId: agentIdJsonProperty,
        deleteBranch: { type: 'boolean', description: 'Also delete the session git branch' },
      },
      ['agentId'],
    ),
  },
  {
    name: 'har_complete_environment',
    description:
      'Finish a session when the work is done: reuses the last passing full validation for the current worktree (or re-runs verify when verify=true), tears the slot down, and KEEPS the session branch so the user can push it and open a PR.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        agentId: agentIdJsonProperty,
        verify: {
          type: 'boolean',
          description:
            'Re-run full verification before teardown when the tree may have changed since the last passing --full',
        },
        skipVerify: {
          type: 'boolean',
          description:
            'Deprecated. Complete already skips re-verification by default. Pass verify=true to re-run.',
        },
      },
      ['agentId'],
    ),
  },
  {
    name: 'har_list_artifacts',
    description: 'List result JSON, screenshots, traces, reports, or other files under .har/artifacts/.',
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      stageId: { type: 'string' },
    }),
  },
  {
    name: 'har_list_runs',
    description: 'List persisted harness run records from .har/runs/.',
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      stageId: { type: 'string' },
      limit: { type: 'number' },
    }),
  },
  {
    name: 'har_get_run',
    description: 'Fetch one harness run record by runId.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        runId: { type: 'string' },
      },
      ['runId'],
    ),
  },
  {
    name: 'har_proof_show',
    description:
      'Read-only. Show the Factory Commits note and trailers on a commit (passes through `git factory show --json`). Needs the git-factory executable (HAR_FACTORY_PROOF_BIN or PATH).',
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      rev: { type: 'string', description: 'Commit (default HEAD)' },
    }),
  },
  {
    name: 'har_proof_verify',
    description:
      "Verify Factory Commits proofs on a commit or range A..B (passes through `git factory verify --json`: per-commit level none|L0..L3 and problem codes). minLevel defaults to L1 for one commit and for a range. code 1 = below minLevel or problems found. `covers` (one commit only) adds `result.covers` (true only when the proof verified and the commit's own attestation for its exact tree passed under that policy, with that stage passed; never for a carried or copied proof) and `result.coverage` (reason, attestation); code 1 when it does not cover. `waitSeconds` keeps fetching the remote's notes (fetch and merge, never a push or an overwrite of local notes) and checking until the proof qualifies or the time runs out, then reports `result.wait` (for, outcome present|arrived|timed-out|stopped, fetches, sources). When the repository is connected to Kerno, a commit the local notes do not prove is also looked up there (its id and tree are sent; `result.kerno`), checked by the same verifier and never written to the notes; `store: notes` turns that off. Read-only, except that waiting merges the remote's notes into refs/notes/factory.",
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      rev: { type: 'string', description: 'Commit or range A..B (default HEAD)' },
      minLevel: { type: 'string', enum: [...FACTORY_PROOF_LEVELS], description: 'Minimum level for every commit (default L1)' },
      allowedSigners: { type: 'string', description: 'ssh allowed_signers file (relative to repo) for L2' },
      acceptCarried: {
        type: 'boolean',
        description: 'Accept proofs carried across a patch-identical rebase: level L1 with carriedFrom (needs git-factory 0.3.0+). Default false.',
      },
      covers: {
        type: 'string',
        description: "<policy>[:<stage>], e.g. har-verify-full:unit-tests: also require the commit's own proof to attest a passing run of its exact tree under that policy, with that stage passed. One commit only.",
      },
      waitSeconds: {
        type: 'number',
        description: `When the proof is not there yet, keep fetching the remote's notes and checking for up to this many seconds (at most ${MAX_PROOF_WAIT_MS / 1000})`,
      },
      remote: { type: 'string', description: "Remote waitSeconds fetches notes from (default: the branch's upstream remote, else origin)" },
      store: { type: 'string', enum: [...PROOF_STORES], description: 'Proof stores to read: the factory notes, Kerno, or all (default: the notes, then Kerno when this repository is connected or HAR_PORTAL_TOKEN is set)' },
    }),
  },
  {
    name: 'har_proof_carry',
    description:
      'Writes a local git note. Carry the passing Factory Commits proof of `original` onto its patch-identical rebase (passes through `git factory carry --json`). code 2 = refused (the change differs, or the original has no passing proof) or git-factory older than 0.3.0. A carried proof counts only where verify accepts carried proofs, and never above L1.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        original: { type: 'string', description: 'Commit that holds the passing proof' },
        rebased: { type: 'string', description: 'Rebased commit (default HEAD)' },
        base: { type: 'string', description: 'Branch or commit the rebased commit is based on (e.g. origin/main)' },
        oldBase: { type: 'string', description: 'Branch or commit the original was based on (default: base)' },
      },
      ['original', 'base'],
    ),
  },
  {
    name: 'har_proof_publish',
    description:
      "Publishes proofs only, never a branch. Publish the Factory Commits proofs of these commits (default HEAD) now: their factory notes to the remote when the repository sets HAR_FACTORY_PROOF_PUSH=on (fetch, merge, push without force, like har proof sync), and their proofs queued for Kerno when the repository is connected. The pre-push hook already does this on every git push, so call it only to publish without pushing (a branch pushed with --no-verify or before the hook was installed). Idempotent, bounded by a time limit, never throws: `ok` false with `warnings` when something could not be published. status: disabled (proofs off), nothing (no local proof), published, failed.",
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      revs: { type: 'array', items: { type: 'string' }, description: 'Commits (default HEAD)' },
      remote: { type: 'string', description: "Remote for the notes (default: the current branch's push remote, else origin)" },
      timeoutSeconds: { type: 'number', description: 'Time limit in seconds (default 8, or HAR_PROOF_PUBLISH_TIMEOUT)' },
    }),
  },
  {
    name: 'har_control_up',
    description:
      'Start local Mission Control (a single self-contained Docker container backed by SQLite) and sync all harness repositories that were scaffolded with har onboard or har_init_harness.',
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      detach: { type: 'boolean', description: 'Run the container in detached mode (default true)' },
    }),
  },
  {
    name: 'har_pipeline_create',
    description:
      'Scaffold a project-owned verification pipeline at .har/lines/<id>/ (or the gitignored .har/local/lines/<id>/ with personal: true) — manifest, program, optional gate stage, README. A pipeline is a multi-station program, not a verification plugin.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        id: { type: 'string', description: 'Pipeline id (lowercase slug, e.g. onboarding-line)' },
        title: { type: 'string', description: 'Human-readable pipeline title' },
        description: { type: 'string', description: 'One-paragraph description of the program' },
        stations: {
          type: 'array',
          items: { type: 'string' },
          description: 'Station ids in order (default: S1, S2)',
        },
        gateStage: {
          type: 'boolean',
          description: 'Scaffold one registered-but-off-verify gate stage (default true)',
        },
        optInEnv: {
          type: 'string',
          description: 'Env var that must be "1" for the gate to run (e.g. HAR_FIXTURE_E2E)',
        },
        force: { type: 'boolean', description: 'Overwrite an existing pipeline' },
        personal: {
          type: 'boolean',
          description: 'Scaffold under the gitignored .har/local/lines/ (yours only, not the team or CI)',
        },
      },
      ['id'],
    ),
  },
  {
    name: 'har_add_pipeline',
    description:
      'Install a verification pipeline bundle (local id, path, npm package, or git URL). Registers the pipeline\'s stages but NEVER adds them to verificationStages — default verify stays unchanged. Verification plugins use har_add_plugin instead.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        pipeline: {
          type: 'string',
          description: 'Pipeline id, local path (./line), npm package (@org/pkg), or git URL',
        },
        force: { type: 'boolean', description: 'Overwrite existing pipeline files and stage entries' },
        personal: {
          type: 'boolean',
          description: 'Install under the gitignored .har/local/ (yours only, not the team or CI)',
        },
      },
      ['pipeline'],
    ),
  },
  {
    name: 'har_pipeline_promote',
    description:
      'Share a personal pipeline with the team: move it from the gitignored .har/local/ into the committed .har/lines/, .har/stages.json and .har/lines.json, and return the files to commit. One way only — there is no demote. Never touches verificationStages.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        pipeline: { type: 'string', description: 'Personal pipeline id to share with the team' },
      },
      ['pipeline'],
    ),
  },
  {
    name: 'har_pipeline_require',
    description:
      'Mark a team pipeline as required up to a station (default: its last). Writes the policy to the committed .har/lines.json — commit it; CI checks required pipelines, this runs no gate. Personal pipelines cannot be required (promote first).',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        pipeline: { type: 'string', description: 'Team pipeline id to mark as required' },
        station: { type: 'string', description: "Required up to this station (default: the pipeline's last station)" },
      },
      ['pipeline'],
    ),
  },
  {
    name: 'har_pipeline_unrequire',
    description:
      "Drop a team pipeline's required policy from the committed .har/lines.json (no-op when it was not required; previousStation tells which).",
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        pipeline: { type: 'string', description: 'Team pipeline id whose required policy to drop' },
      },
      ['pipeline'],
    ),
  },
  {
    name: 'har_pipeline_list',
    description:
      'Installed verification pipelines with what each covers (title, description), stations, progress, and how to run every station (runAll), plus pipelines available to install. Use it to decide whether a pipeline is relevant to your change. A pipeline that cannot be read is listed with `unreadable`. Pure read.',
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      scope: {
        type: 'string',
        enum: [...LINE_SCOPES],
        description: 'Only team (committed) or personal (gitignored) pipelines',
      },
    }),
  },
  {
    name: 'har_pipeline_describe',
    description:
      'What an installed verification pipeline checks and where it stands: description, stations with cumulative gate progress from run records, each gate stage (description, registered, last run status), registered stages, any stage that leaked onto the verify plan, slots in flight, and how to run it (runAll for every station, runStationCommand for one). Without `pipeline`, describes every installed pipeline (a pipeline that cannot be read comes back as `unreadable`). Pass runAll.station and runAll.force to har_run_pipeline_gate. Pure read — writes no run records.',
    inputSchema: objectJsonSchema({
      repo: repoJsonProperty,
      pipeline: { type: 'string', description: 'Installed pipeline id (default: every installed pipeline)' },
    }),
  },
  {
    name: 'har_run_pipeline_gate',
    description:
      'Run verification pipeline gates. A station\'s gate is its cumulative set: every gate stage tagged at that station or earlier. With no pipeline, pipelines or all, runs every required team pipeline up to its required station (what the commit gate checks); `pipelines` runs the named pipelines, `all` every team pipeline, each to its last station. Every pipeline runs even when one fails; the result lists each pipeline plus an overall `pass`. With `station` and one `pipeline`, runs that single gate and returns the single-gate result as before. Records each result against the working tree, writes run records; does not widen the verify plan. Where the team `verify` pipeline is the verify plan (no `verificationStages` list), a run of it with `agentId` is a verify: it records the same validation, `har-verify-full` proof (at `full`) and factory run as `har_run_verification`. A pipeline that already passed the station (or a later one) on this exact tree runs nothing and comes back with `reusedFrom` (the earlier gate run); a stage several pipelines share runs once per call, its result marked `reused` in the other pipelines. `rerun` runs everything.',
    inputSchema: objectJsonSchema(
      {
        repo: repoJsonProperty,
        station: {
          type: 'string',
          description: "Station to run up to, with one line (default: the pipeline's last station)",
        },
        pipeline: { type: 'string', description: 'One line to run' },
        pipelines: {
          type: 'array',
          items: { type: 'string' },
          description: 'Pipelines to run (default: every required pipeline)',
        },
        all: { type: 'boolean', description: 'Run every team pipeline to its last station' },
        agentId: agentIdJsonProperty,
        force: {
          type: 'boolean',
          description: 'Run even when the program declares an opt-in env var that is not set',
        },
        rerun: {
          type: 'boolean',
          description:
            'Run everything: do not reuse a pass already recorded on this tree, nor share a stage between pipelines',
        },
      },
      [],
    ),
  },
];

/** git-factory's exit code and parsed `--json` output; exit 2 (usage, environment, refusal) is a tool error. */
function proofResult(result: FactoryProofQueryResult) {
  return {
    ...jsonContent(
      ProofQueryOutputSchema.parse({
        code: result.code,
        available: result.available,
        result: result.result,
        stderr: result.stderr,
        ...(result.proofs ? { proofs: result.proofs } : {}),
      }),
    ),
    ...(result.code === 2 ? { isError: true } : {}),
  };
}

function jsonContent(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

/** Factory lines are now verification pipelines (BE-3972): the old tool names, and what they are now. */
const RENAMED_PIPELINE_TOOLS: Readonly<Record<string, string>> = {
  har_line_create: 'har_pipeline_create',
  har_add_line: 'har_add_pipeline',
  har_line_promote: 'har_pipeline_promote',
  har_line_require: 'har_pipeline_require',
  har_line_unrequire: 'har_pipeline_unrequire',
  har_line_list: 'har_pipeline_list',
  har_line_describe: 'har_pipeline_describe',
  har_run_line_gate: 'har_run_pipeline_gate',
};

/** Tools whose `line` input is now `pipeline` (and `lines` now `pipelines`). */
const RENAMED_PIPELINE_INPUT_TOOLS: ReadonlySet<string> = new Set([
  ...Object.values(RENAMED_PIPELINE_TOOLS),
  'har_run_verification',
]);

/**
 * An old tool name or input fails with what to use instead. Zod drops keys a schema does not know, so without this an
 * agent that still sent `line` would run without it and never learn why. Returned as a tool error, not thrown, so the
 * caller's mistake is not reported as a HAR failure.
 */
function renamedPipelineError(
  toolName: string,
  args: Record<string, unknown>,
): { content: { type: 'text'; text: string }[]; isError: true } | undefined {
  let message: string | undefined;
  const renamedTool = RENAMED_PIPELINE_TOOLS[toolName];
  if (renamedTool) {
    message = `${toolName} is now ${renamedTool}: factory lines are now verification pipelines.`;
  } else if (RENAMED_PIPELINE_INPUT_TOOLS.has(toolName)) {
    const old = ['line', 'lines'].filter((key) => args[key] !== undefined);
    if (old.length > 0) {
      message = old.map((key) => `\`${key}\` is now \`${key === 'line' ? 'pipeline' : 'pipelines'}\``).join('; ') + '.';
    }
  }
  if (!message) return undefined;
  return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true };
}

export async function handleMcpToolCall(
  toolName: string,
  args: Record<string, unknown>,
  defaultRepo = '.',
): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
  const repo = (args.repo as string | undefined) ?? defaultRepo;

  const renamed = renamedPipelineError(toolName, args);
  if (renamed) return renamed;

  switch (toolName) {
    case 'har_describe_project': {
      const description = describeProject(repo);
      const output = DescribeProjectOutputSchema.parse(description);
      return jsonContent(output);
    }

    case 'har_init_harness': {
      const input = InitHarnessInputSchema.parse({ ...args, repo });
      const result = await initHarness({
        repoPath: repo,
        force: input.force,
        smoke: input.smoke,
        profile: input.profile,
      });
      const docker = detectDockerStatus();
      return jsonContent({
        harnessDir: result.harnessDir,
        validation: result.validation,
        smoke: result.smoke,
        docker: {
          ...docker,
          warning: formatDockerRequirementWarning(docker),
        },
      });
    }

    case 'har_maintain': {
      const input = MaintainHarnessInputSchema.parse({ ...args, repo });
      const result = await maintainHarness({
        repoPath: repo,
        finalize: input.finalize,
        summary: input.summary,
        verifyLine: input.verifyLine,
      });
      return jsonContent({
        validation: result.validation,
        drift: result.drift,
        bundleReport: result.bundle?.report,
        finalized: input.finalize,
        removedStaleRunner: result.removedStaleRunner,
        // Files this call rewrote in .har/ (clean three-way merges) — also on finalize, which has no bundle report.
        mergedFiles: result.mergedFiles,
        upgradeSlots: result.upgradeSlots,
        ...(result.verifyLine === 'created' ? { verifyLine: 'created' } : {}),
        ...(result.verifyLine === 'missing' ? { verifyLine: 'missing', verifyLineHint: VERIFY_LINE_MISSING_MESSAGE } : {}),
        ...(result.stagesMarkedNoReuse ? { stagesMarkedNoReuse: result.stagesMarkedNoReuse } : {}),
        verifyLineMigration: result.verifyLineMigration,
      });
    }

    case 'har_add_plugin': {
      const input = AddPluginInputSchema.parse({ ...args, repo });
      const result = addPlugin(repo, input.plugin, {
        force: input.force,
        skipCi: !input.withCi,
        spec: input.plugin,
      });
      return jsonContent({
        pluginId: result.pluginId,
        stageIds: result.stageIds,
        filesWritten: result.filesWritten,
        warnings: result.warnings,
        nextSteps: result.nextSteps,
        docsPath: result.docsPath,
        source: result.source,
        adaptPromptPath: result.adaptPromptPath,
      });
    }

    case 'har_launch_environment': {
      const input = LaunchEnvironmentInputSchema.parse({ ...args, repo });
      const agentId = validateAgentId(input.agentId, repo);
      const result = await launchEnvironment({
        repoPath: repo,
        agentId,
        worktree: input.worktree,
        claude: input.claude,
        resume: input.resume,
        workUnitId: input.workUnitId,
        source: input.source,
        sourceUrl: input.sourceUrl,
        title: input.title,
        parentWorkUnitId: input.parentWorkUnitId,
        relatedLinks: input.relatedLinks,
        capture: true,
        trigger: 'mcp',
        ...(input.subagentId ? { subagentId: input.subagentId } : {}),
      });
      const parsed = LaunchEnvironmentOutputSchema.parse(result);
      return {
        ...jsonContent(parsed),
        ...(result.blocked ? { isError: true } : {}),
      };
    }

    case 'har_recover_environment': {
      const input = LaunchEnvironmentInputSchema.parse({ ...args, repo, resume: true });
      const agentId = validateAgentId(input.agentId, repo);
      const result = await launchEnvironment({
        repoPath: repo,
        agentId,
        worktree: input.worktree,
        claude: input.claude,
        resume: true,
        workUnitId: input.workUnitId,
        source: input.source,
        sourceUrl: input.sourceUrl,
        title: input.title,
        parentWorkUnitId: input.parentWorkUnitId,
        relatedLinks: input.relatedLinks,
        capture: true,
        trigger: 'mcp',
        ...(input.subagentId ? { subagentId: input.subagentId } : {}),
      });
      const parsed = LaunchEnvironmentOutputSchema.parse(result);
      return {
        ...jsonContent(parsed),
        ...(result.blocked ? { isError: true } : {}),
      };
    }

    case 'har_add_work_unit_link': {
      const input = AddWorkUnitLinkInputSchema.parse({ ...args, repo });
      const harnessRoot = resolveHarnessRoot(repo);
      try {
        const record = addWorkUnitLinks(harnessRoot, input.workUnitId, [
          { source: input.source, url: input.url, label: input.label },
        ]);
        return jsonContent({
          ok: true,
          workUnitId: record.workUnitId,
          relatedLinks: record.relatedLinks,
        });
      } catch (err) {
        return {
          ...jsonContent({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
          isError: true,
        };
      }
    }

    case 'har_bind_work_unit': {
      const input = BindWorkUnitInputSchema.parse({ ...args, repo });
      try {
        const agentId =
          input.agentId !== undefined ? validateAgentId(input.agentId, repo) : undefined;
        const result = bindWorkUnit({
          repoPath: repo,
          agentId,
          cwd: input.cwd,
          workUnitId: input.workUnitId,
          source: input.source,
          sourceUrl: input.sourceUrl,
          title: input.title,
          parentWorkUnitId: input.parentWorkUnitId,
          relatedLinks: input.relatedLinks,
        });
        return jsonContent(result);
      } catch (err) {
        return {
          ...jsonContent({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
          isError: true,
        };
      }
    }

    case 'har_preflight_environment': {
      const input = PreflightEnvironmentInputSchema.parse({ ...args, repo });
      const agentId = validateAgentId(input.agentId, repo);
      const result = await preflightEnvironment({
        repoPath: repo,
        agentId,
      });
      const parsed = PreflightEnvironmentOutputSchema.parse(result);
      return {
        ...jsonContent(parsed),
        ...(result.blocked ? { isError: true } : {}),
      };
    }

    case 'har_run_stage': {
      const input = RunStageInputSchema.parse({ ...args, repo });
      const agentId = input.agentId !== undefined ? validateAgentId(input.agentId, repo) : undefined;
      const result = await runStage({
        repoPath: repo,
        stageId: input.stageId,
        kind: input.kind,
        agentId,
        args: input.args,
        capture: true,
        trigger: 'mcp',
      });
      return jsonContent(StageResultSchema.parse(result));
    }

    case 'har_run_verification': {
      const input = RunVerificationInputSchema.parse({ ...args, repo });
      const agentId = validateAgentId(input.agentId, repo);
      const result = await runVerification({
        repoPath: repo,
        agentId,
        full: input.full,
        capture: true,
        trigger: 'mcp',
        line: input.pipeline,
        station: input.station,
      });
      const passed = result.code === 0 && result.verification?.status !== 'fail';
      return jsonContent(
        RunVerificationOutputSchema.parse({
          code: result.code,
          stdout: '',
          stderr: result.stderr,
          verification: slimVerificationResult(result.verification, { requiredLinesPass: result.requiredLines?.pass }),
          ...(result.proof ? { proof: result.proof } : {}),
          ...(result.proofNote ? { proofNote: result.proofNote } : {}),
          ...(result.proofHint ? { proofHint: result.proofHint } : {}),
          ...(result.proofPublish ? { proofPublish: result.proofPublish } : {}),
          ...(result.verifyLine ? { line: `${result.verifyLine.lineId}@${result.verifyLine.station}` } : {}),
          ...(result.requiredLines ? { requiredLines: summarizeRequiredLines(result.requiredLines) } : {}),
          lines: passed
            ? verifyLinesNextStep(repo, agentId, { optionalOnly: Boolean(result.verifyLine) })
            : undefined,
        }),
      );
    }

    case 'har_doctor': {
      // Destination health is advisory: it never turns the contract verdict.
      const report = withIngestHealth(
        withTelemetryHealth(runDoctor(repo), collectTelemetryHealth()),
        await collectIngestHealth({ checkCapabilities: true }),
      );
      return {
        ...jsonContent(report),
        ...(report.ok ? {} : { isError: true }),
      };
    }

    // `har_hq_status`: the 2.x name, unlisted but still answered for agents with a cached tool list.
    case 'har_hq_status':
    case 'har_kerno_status': {
      const status = describeHqStatus();
      return jsonContent({
        connection: status.connection
          ? { ...redactPortalTargetRecord(status.connection), label: displayPortalTargetLabel(status.connection) }
          : null,
        envToken: status.envToken,
        repositories: status.repositories,
        destinationEnabled: status.destinationEnabled,
        telemetryLevel: status.telemetryLevel,
        agentTelemetryScoped: status.agentTelemetryScoped,
        hint: status.hint ?? null,
      });
    }

    case 'har_get_status': {
      const agentIdRaw = args.agentId as number | undefined;
      const agentId = agentIdRaw !== undefined ? validateAgentId(agentIdRaw, repo) : undefined;
      const result = await getEnvironmentStatus({
        repoPath: repo,
        agentId,
        capture: true,
        trigger: 'mcp',
      });
      return jsonContent(GetStatusOutputSchema.parse(result.status));
    }

    case 'har_get_logs': {
      const input = GetLogsInputSchema.parse({ ...args, repo });
      const agentId = validateAgentId(input.agentId, repo);
      const result = await getEnvironmentLogs({
        repoPath: repo,
        agentId,
        service: input.service,
        trigger: 'mcp',
      });
      return jsonContent(EnvironmentRunOutputSchema.parse(result));
    }

    case 'har_teardown_environment': {
      const input = TeardownEnvironmentInputSchema.parse({ ...args, repo });
      const agentId = validateAgentId(input.agentId, repo);
      const result = await teardownEnvironment({
        repoPath: repo,
        agentId,
        deleteBranch: input.deleteBranch,
        capture: true,
        trigger: 'mcp',
      });
      return jsonContent(EnvironmentRunOutputSchema.parse(result));
    }

    case 'har_complete_environment': {
      const input = CompleteEnvironmentInputSchema.parse({ ...args, repo });
      const agentId = validateAgentId(input.agentId, repo);
      const result = await completeEnvironment({
        repoPath: repo,
        agentId,
        verify: input.verify,
        skipVerify: input.skipVerify,
        capture: true,
        trigger: 'mcp',
      });
      return jsonContent(
        CompleteEnvironmentOutputSchema.parse({
          ...result,
          verification: slimVerificationResult(result.verification),
        }),
      );
    }

    case 'har_list_artifacts': {
      const input = ListArtifactsInputSchema.parse({ ...args, repo });
      const artifacts = listArtifacts({ repoPath: repo, stageId: input.stageId });
      return jsonContent(ListArtifactsOutputSchema.parse({ artifacts }));
    }

    case 'har_list_runs': {
      const input = ListRunsInputSchema.parse({ ...args, repo });
      const runs = listRuns(repo, { stageId: input.stageId, limit: input.limit });
      return jsonContent(ListRunsOutputSchema.parse({ runs }));
    }

    case 'har_get_run': {
      const input = GetRunInputSchema.parse({ ...args, repo });
      const run = getRun(repo, input.runId);
      if (!run) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: `Run not found: ${input.runId}` }) }],
          isError: true,
        };
      }
      return jsonContent(GetRunOutputSchema.parse({ run }));
    }

    case 'har_proof_show': {
      const query = ProofShowInputSchema.parse({ ...args, repo });
      return proofResult(runFactoryProofQuery({ ...query, command: 'show', repoPath: path.resolve(query.repo) }));
    }

    case 'har_proof_verify': {
      const { covers: coversRaw, waitSeconds, remote, store, ...query } = ProofVerifyInputSchema.parse({ ...args, repo });
      const covers = coversRaw !== undefined ? parseCoversSpec(coversRaw) : undefined;
      if (covers && 'error' in covers) {
        return proofResult({ available: true, code: 2, stdout: '', stderr: covers.error, result: null });
      }
      const result = await runProofVerify({
        ...query,
        repoPath: path.resolve(query.repo),
        ...(covers ? { covers } : {}),
        ...(waitSeconds ? { waitMs: waitSeconds * 1000 } : {}),
        ...(remote ? { remote } : {}),
        ...(store ? { store } : {}),
      });
      return proofResult(result);
    }

    case 'har_proof_carry': {
      const input = ProofCarryInputSchema.parse({ ...args, repo });
      return proofResult(runFactoryProofCarry({ ...input, repoPath: path.resolve(input.repo) }));
    }

    case 'har_proof_publish': {
      const input = ProofPublishInputSchema.parse({ ...args, repo });
      const result = await publishProofs({
        repoPath: path.resolve(input.repo),
        ...(input.revs ? { revs: input.revs } : {}),
        ...(input.remote ? { remote: input.remote } : {}),
        ...(input.timeoutSeconds !== undefined ? { timeoutMs: input.timeoutSeconds * 1000 } : {}),
      });
      return jsonContent(result);
    }

    case 'har_control_up': {
      const input = ControlUpInputSchema.parse({ ...args, repo });
      const result = await startControlAndSync({
        detach: input.detach,
        cwd: path.resolve(input.repo),
      });
      if (result.code !== 0) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: `Mission Control failed to start (exit ${result.code})` }),
            },
          ],
          isError: true,
        };
      }
      const otlp = controlOtlpEndpoints(result.apiUrl, result.otlpGrpc?.hostPort ?? null);
      return jsonContent(
        ControlUpOutputSchema.parse({
          apiUrl: result.apiUrl,
          synced: result.synced,
          failed: result.failed,
          apiReady: result.apiReady,
          otlpHttpUrl: otlp.http,
          ...(otlp.grpc ? { otlpGrpcUrl: otlp.grpc } : {}),
        }),
      );
    }

    case 'har_pipeline_create': {
      const input = CreateLineInputSchema.parse({ ...args, repo });
      const result = createLineBundle(repo, {
        id: input.id,
        title: input.title,
        description: input.description,
        stations: input.stations,
        gateStage: input.gateStage,
        optInEnv: input.optInEnv,
        force: input.force,
        scope: input.personal ? 'personal' : 'team',
      });
      return jsonContent({
        lineId: result.lineId,
        scope: result.scope,
        lineDir: result.lineDirRel,
        filesWritten: result.filesWritten,
        nextSteps: result.nextSteps,
      });
    }

    case 'har_add_pipeline': {
      const input = AddLineInputSchema.parse({ ...args, repo });
      const result = addLine(repo, input.pipeline, {
        force: input.force,
        spec: input.pipeline,
        scope: input.personal ? 'personal' : 'team',
      });
      return jsonContent({
        lineId: result.lineId,
        title: result.title,
        scope: result.scope,
        stationIds: result.stationIds,
        firstGatedStationId: result.firstGatedStationId,
        stageIds: result.stageIds,
        filesWritten: result.filesWritten,
        warnings: result.warnings,
        nextSteps: result.nextSteps,
        programPath: result.programPath,
        docsPath: result.docsPath,
        source: result.source,
        adaptPromptPath: result.adaptPromptPath,
        verificationStagesUnchanged: true,
      });
    }

    case 'har_pipeline_promote': {
      const input = LinePromoteInputSchema.parse({ ...args, repo });
      return jsonContent({ ...promoteLine(repo, input.pipeline), verificationStagesUnchanged: true });
    }

    case 'har_pipeline_require': {
      const input = LineRequireInputSchema.parse({ ...args, repo });
      return jsonContent(requireLine(repo, input.pipeline, input.station));
    }

    case 'har_pipeline_unrequire': {
      const input = LineUnrequireInputSchema.parse({ ...args, repo });
      return jsonContent(unrequireLine(repo, input.pipeline));
    }

    case 'har_pipeline_list': {
      const input = LineListInputSchema.parse({ ...args, repo });
      return jsonContent(listLines(repo, { scope: input.scope }));
    }

    case 'har_pipeline_describe': {
      const input = LineDescribeInputSchema.parse({ ...args, repo });
      return jsonContent(input.pipeline ? describeLine(repo, input.pipeline) : { lines: describeLines(repo) });
    }

    case 'har_run_pipeline_gate': {
      const input = RunLineGateInputSchema.parse({ ...args, repo });
      const agentId = input.agentId === undefined ? undefined : validateAgentId(input.agentId, repo);
      const lineIds = [...(input.pipeline ? [input.pipeline] : []), ...(input.pipelines ?? [])];
      // `station` with one line keeps the single-gate result; everything else runs several lines.
      if (input.station && lineIds.length <= 1 && !input.all) {
        return jsonContent(
          await runLineGate({
            repoPath: repo,
            lineId: lineIds[0],
            station: input.station,
            agentId,
            force: input.force,
            rerun: input.rerun,
            runVerifyLine: verifyLineRunner,
          }),
        );
      }
      return jsonContent(
        await runLineGates({
          repoPath: repo,
          lineIds,
          all: input.all,
          station: input.station,
          agentId,
          force: input.force,
          rerun: input.rerun,
          requireLinesInCi: true,
          runVerifyLine: verifyLineRunner,
        }),
      );
    }

    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}

export async function runHarMcpServer(defaultRepo = '.'): Promise<void> {
  // Same one-time 1.x → 2.0 migration as the CLI; its notice goes to stderr, never the protocol stream.
  runHqUpgradeMigration();
  const server = new Server(
    { name: 'har', version: getHarPackageVersion() },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: HAR_MCP_TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    try {
      return await handleMcpToolCall(request.params.name, args, defaultRepo);
    } catch (err: unknown) {
      await reportError(err, { tool: request.params.name });
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: message }) }],
        isError: true,
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
