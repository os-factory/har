import * as fs from 'fs';
import * as path from 'path';
import type { Argv } from 'yargs';
import { finishCommand, finishWithError } from '../finish-command';
import { initHarness, maintainHarness, addPlugin, VERIFY_LINE_MISSING_MESSAGE } from '../../core/harness';
import type { MaintainMigrationInfo } from '../../core/harness';
import {
  listPluginIds,
} from '../../harness/plugins';
import { HarnessDriftResult } from '../../harness/drift';
import { partitionHarnessExtras } from '../../harness/retired-files';
import type { MaintainBundleReport } from '../../harness/maintain-bundle';
import {
  buildInitAdaptationPrompt,
  buildMaintainAdaptationPrompt,
  offerAdaptationPromptClipboard,
  printAdaptationPrompt,
  writeAdaptationPrompt,
} from '../../harness/adaptation-prompt';
import { handleCursorRule } from '../../harness/cursor-rule';
import { handleAgentSkills, recordAgentsAnswered } from '../../harness/agent-skills';
import type { AgentSkillTarget } from '../../harness/schema';
import {
  handleInstructionFiles,
  type InstructionFilesResult,
} from '../../harness/instruction-files';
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
} from '../../core/run-service';
import { listRuns, getRun, resolveAgentWorkDir } from '../../core/runs';
import { runAgentOp } from '../../runtime';
import { addWorkUnitLinks, parseWorkLinkSpec } from '../../core/work-units';
import { bindWorkUnit } from '../../core/work-bind';
import {
  getManifestPath,
  isHarnessAwaitingAdaptation,
  resolveCheckoutHarnessRoot,
  resolveHarnessRoot,
  rebaselineFileChecksums,
} from '../../harness/manifest';
import { adoptHarness, ejectHarness } from '../../harness/eject';
import { formatDoctorReport, runDoctor, summarizeDoctorReport } from '../../harness/doctor';
import { collectTelemetryHealth, withTelemetryHealth } from '../../core/telemetry-health';
import { collectIngestHealth, withIngestHealth } from '../../core/ingest-health';
import { describeWorktreeMode, resolveWorktreeMode } from '../../core/worktree-mode';
import { harnessSetupNotes } from '../../core/worktree-untracked';
import {
  confirmCleanupSelection,
  discoverCleanupCandidates,
  executeCleanupCandidates,
  formatCleanupPlan,
  parseCleanupKeepPins,
  selectAutoApprovedCandidates,
} from '../../core/cleanup-service';
import { stopServices } from '../../core/shared-services';
import { handleCommitGateOnboarding } from '../../core/commit-gate-onboarding';
import {
  COMMIT_GATE_FLAG_VALUES,
  describeErrorReportingSummaryLine,
  describeGateLine,
  describeProofLines,
  describeTelemetryLine,
  describeTelemetryNowhereLine,
  describeTelemetryNowhereTodo,
  errorReportingPending,
  pendingRepoQuestions,
  prompter,
  resolveErrorReportingQuestion,
  applyRepoFeatureAnswers,
  applyTelemetryAnswer,
  errorReportingQuestionOpen,
  telemetryConsentPending,
  type CommitGateFlag,
} from '../feature-questions';
import { detectExistingHarHooks, readAgentHookConsent, recordSkippedAgents } from '../../core/agent-hook-consent';
import {
  StepScreen,
  maintainTelemetryPending,
  stepMaintainAgents,
  unansweredAgents,
  stepGateAndProofs,
  stepMaintainTelemetry,
  telemetryRecordedNowhere,
  type OnboardingStep,
} from '../onboarding-steps';
import { applyOnboardingHqScope, defaultEnsureControl } from '../../core/onboarding';
import { getTelemetryLevel } from '../../core/telemetry-config';
import {
  ANNOUNCEMENT_LINES,
  UPGRADE_GUIDE_URL,
  breakingChangeTodo,
  changedHarnessPaths,
  detectBreakingChanges,
  readPreviousHarnessVersion,
  type BreakingChange,
  type PreviousHarnessVersion,
} from '../../core/upgrade-2-0';
import { FACTORY_PROOF_MODES, type FactoryProofMode } from '../../core/proof';
import { publishProofsIfPushed } from '../../core/proof-publish';
import { readProofState } from '../../core/feature-choices';
import { warnIfDockerUnavailable } from '../../core/docker-status';
import { readOnboardingPreferences } from '../../core/onboarding-preferences';
import { EnvironmentStatusSchema, SlotReadinessSchema } from '../../harness/schema';
import { validateAgentId } from '../../utils/validation';
import { slimVerificationResult } from '../../core/results';
import { info, success, error, header, divider, warn, dim } from '../../utils/logging';
import { reportIgnoredHarnessPaths } from '../ignored-harness';
import { watchStatus, watchUnavailable } from '../status-watch';
import { describeVerifyLineMigration } from '../../harness/verify-line-migration';
import { summarizeRequiredLines, verifyLinesNextStep, type VerifyNextStepLine } from '../../core/verify-lines';
import type { RunLineGatesResult } from '../../core/lines';
import { printGateStages } from './line';
import {
  HAR_ENV_EPILOG,
  LAUNCH_COMMAND_DESCRIBE,
  LAUNCH_EPILOG,
  LAUNCH_RESUME_DESCRIBE,
} from '../help-text';
import { noteSessionWorktreeRedirect } from '../session-worktree-note';
import { noteDeprecatedLineFlag } from '../deprecated-names';
import { cliLineHint, shellArg } from '../../core/line-programs';
import { HarUsageError } from '../../core/expected-errors';

// Operation × surface matrix (CLI ↔ MCP) is documented in AGENTS.md — keep it
// current when adding or removing a subcommand here or a tool in mcp/server.ts.
const workLinkOptions = (y: Argv) =>
  y
    .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
    .option('work-id', {
      type: 'string',
      demandOption: true,
      describe: 'Repo-scoped work unit id (same as --work-id at launch)',
    })
    .option('link', {
      type: 'string',
      describe: 'Link as source|url or source|url|label',
    })
    .option('source', { type: 'string', describe: 'Tracker provider (e.g. github, jira)' })
    .option('url', { type: 'string', describe: 'Canonical URL for the link' })
    .option('label', { type: 'string', describe: 'Optional display label' });

export const envCommand = {
  command: 'env <subcommand>',
  describe: 'Manage agent environments (launch → verify → complete)',
  builder: (yargs: Argv) =>
    yargs
      .middleware(noteSessionWorktreeRedirect)
      .command(
        'init',
        'Mechanical scaffold of .har/ (fixtures / --force). Humans use har onboard.',
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('verbose', { alias: 'v', type: 'boolean', default: false })
            .option('force', { type: 'boolean', default: false, describe: 'Overwrite existing .har/' })
            .option('smoke', { type: 'boolean', default: false, describe: 'Run `har env setup-infra` after adaptation' })
            .option('profile', {
              type: 'string',
              choices: ['default', 'cli', 'ios'] as const,
              default: 'default' as const,
              describe: 'Boilerplate profile: default (web app), cli (library/CLI, no PM2), ios (iOS mobile app)',
            })
            .option('yes', {
              type: 'boolean',
              default: false,
              describe: 'Accept recommended onboarding actions without prompting',
            })
            .option('cursor-rule', {
              type: 'boolean',
              // No default: unset → prompt/auto-detect; --cursor-rule → true; --no-cursor-rule → false
              // (do not declare a separate --no-cursor-rule option — yargs negation owns that.)
              describe:
                'Create .cursor/rules/har-workflow.mdc without prompting (use --no-cursor-rule to skip)',
            })
            .option('agents', {
              type: 'string',
              // --no-agents is yargs negation of this string option (sets agents=false). Do not
              // declare a separate --no-agents boolean — it collides and crashes parseAgentTargets.
              describe:
                'Scaffold agent skills for these targets (comma-separated: claude,cursor,codex); when omitted, no skills are added (installed ones are refreshed); --no-agents to skip',
            })
            .option('commit-gate', {
              choices: ['prompt', 'always', 'never'] as const,
              describe: 'Install commit hooks during onboarding (defaults to user preferences)',
            })
            .option('gate-mode', {
              choices: ['block', 'warn'] as const,
              describe: 'Policy for commits without a passing full verification',
            })
            .option('gate-scope', {
              choices: ['worktrees', 'all'] as const,
              describe: 'Apply the commit policy to HAR worktrees or every checkout',
            }),
        handleInit,
      )
      .command(
        'maintain',
        'Validate .har/ and print a maintenance prompt',
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.' })
            .option('verbose', { alias: 'v', type: 'boolean', default: false })
            .option('yes', {
              type: 'boolean',
              default: false,
              describe:
                'Ask nothing: keep every feature as it is and turn on nothing new (flags still apply)',
            })
            .option('finalize', {
              type: 'boolean',
              default: false,
              describe: 'Record the completed manual adaptation in .har/manifest.json (updates file checksums)',
            })
            .option('migrate', {
              type: 'boolean',
              default: false,
              describe:
                'Apply the pending mechanical migration steps (pre-1.0 → 1.0; backups in .har/migrate/backup/)',
            })
            .option('summary', {
              type: 'string',
              describe: 'Adaptation summary to store in the manifest (--finalize only)',
            })
            .option('verify-line', {
              type: 'boolean',
              default: false,
              describe:
                'Create the verify pipeline, required at full, when the repo has neither it nor a verificationStages list (commits then need it to pass)',
            })
            .option('cursor-rule', {
              type: 'boolean',
              // No default: unset → prompt/auto-detect; --cursor-rule → true; --no-cursor-rule → false
              describe:
                'Create .cursor/rules/har-workflow.mdc without prompting (use --no-cursor-rule to skip)',
            })
            .option('agents', {
              type: 'string',
              describe:
                'Scaffold agent skills for these targets (comma-separated: claude,cursor,codex); when omitted, no skills are added (installed ones are refreshed); --no-agents to skip',
            })
            .option('commit-gate', {
              choices: COMMIT_GATE_FLAG_VALUES,
              describe:
                'Commit gate: off, warn or block (recorded in .har/stages.json; asked once when not chosen). The older prompt / always / never still work',
            })
            .option('gate-mode', {
              choices: ['block', 'warn'] as const,
              describe: 'Policy for commits without a passing full verification (same as --commit-gate block|warn)',
            })
            .option('gate-scope', {
              choices: ['worktrees', 'all'] as const,
              describe: 'Apply the commit policy to HAR worktrees or every checkout',
            })
            .option('proofs', {
              choices: FACTORY_PROOF_MODES,
              describe: 'Factory proofs: off, notes or notes+trailers (HAR_FACTORY_PROOF in .har/harness.env)',
            })
            .option('proofs-push', {
              type: 'boolean',
              describe:
                'Push factory notes with the repository when a branch is pushed (pre-push hook; --no-proofs-push: keep them local)',
            })
            .option('telemetry', {
              type: 'string',
              describe:
                'Telemetry consent on this machine: on, off, or a level (full, outline, usage). Asked when not recorded',
            })
            .option('error-reporting', {
              type: 'string',
              choices: ['on', 'off'] as const,
              describe: 'Send crash reports to the HAR maintainers (published builds only)',
            }),
        handleMaintain,
      )
      .command(
        'add-plugin [plugin]',
        'Install a verification plugin (bundled id, path, npm package, or git URL) that registers stages',
        (y: Argv) =>
          y
            .positional('plugin', {
              type: 'string',
              describe:
                'Bundled plugin id, local path (./plugin), npm package (@org/pkg), or git URL (github:org/repo)',
            })
            .option('list', {
              type: 'boolean',
              default: false,
              describe: 'List bundled plugins and exit',
            })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('force', {
              type: 'boolean',
              default: false,
              describe: 'Overwrite existing plugin files and stage entry',
            })
            .option('skip-ci', {
              type: 'boolean',
              default: true,
              describe:
                'Do not copy optional CI workflow files (default; pass --with-ci to include them)',
            })
            .option('with-ci', {
              type: 'boolean',
              default: false,
              describe: 'Copy optional CI workflow files (e.g. .github/workflows/playwright.yml)',
            }),
        handleAddPlugin,
      )
      .command(
        'add-stage [template]',
        `Install a plugin (deprecated alias for add-plugin); --custom was removed in 1.0 (use har plugin create)`,
        (y: Argv) =>
          y
            .positional('template', {
              type: 'string',
              describe: 'Plugin id / path / npm / git spec (deprecated alias for add-plugin)',
            })
            .option('list', {
              type: 'boolean',
              default: false,
              describe: 'List available plugins and exit (prefer: har env add-plugin --list)',
            })
            .option('custom', {
              type: 'boolean',
              default: false,
              hidden: true,
              describe: 'Removed in 1.0 — use: har plugin create <id>',
            })
            .option('kind', { type: 'string', hidden: true })
            .option('command', { type: 'string', hidden: true })
            .option('script', { type: 'boolean', default: false, hidden: true })
            .option('description', { type: 'string', hidden: true })
            .option('verification', { type: 'boolean', default: false, hidden: true })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('force', {
              type: 'boolean',
              default: false,
              describe: 'Overwrite existing plugin files and stage entry',
            })
            .option('skip-ci', {
              type: 'boolean',
              default: true,
              describe:
                'Do not copy optional CI workflow files (default; pass --with-ci to include them)',
            })
            .option('with-ci', {
              type: 'boolean',
              default: false,
              describe: 'Copy optional CI workflow files (e.g. .github/workflows/playwright.yml)',
            }),
        handleAddStage,
      )
      .command(
        'launch <id>',
        LAUNCH_COMMAND_DESCRIBE,
        (y: Argv) =>
          y
            .positional('id', { type: 'number', describe: 'Agent slot id (see .har/stages.json agentSlots)' })
            .option('repo', {
              type: 'string',
              default: '.',
              describe: 'Main checkout whose HEAD becomes the new session base',
            })
            .option('worktree', {
              type: 'boolean',
              describe:
                'Use an isolated git worktree; --no-worktree runs in this checkout (default: har worktree status)',
            })
            .option('claude', { type: 'boolean', default: false })
            .option('resume', {
              type: 'boolean',
              default: false,
              describe: LAUNCH_RESUME_DESCRIBE,
            })
            .option('work-id', {
              type: 'string',
              describe:
                'Short repo-scoped work id (e.g. widget-123). Bind when the task names a tracker issue or ticket',
            })
            .option('work-source', {
              type: 'string',
              describe: 'Tracker provider when binding work (for example github or linear)',
            })
            .option('work-url', {
              type: 'string',
              describe: 'Canonical URL for the work item (for example a GitHub issue URL)',
            })
            .option('work-title', {
              type: 'string',
              describe: 'Human-readable work title when known',
            })
            .option('parent-work-id', {
              type: 'string',
              describe: 'Optional parent work unit identifier',
            })
            .option('work-link', {
              type: 'array',
              string: true,
              describe:
                'Additional tracker link: source|url or source|url|label (repeatable)',
            })
            .option('subagent-id', {
              type: 'string',
              hidden: true,
              describe: "The Claude Code subagent running this launch (set by HAR's PreToolUse hook)",
            })
            .epilog(LAUNCH_EPILOG),
        handleLaunch,
      )
      .command(
        'work-link',
        'Append a related external link to an existing work unit',
        workLinkOptions,
        handleWorkLink,
      )
      .command(
        'work-bind [id]',
        'Bind (or change) the work unit of a running slot — default: the slot whose work dir contains the cwd',
        (y: Argv) =>
          y
            .positional('id', {
              type: 'number',
              describe: 'Agent slot id (default: the slot whose work dir contains the current directory)',
            })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('work-id', {
              type: 'string',
              demandOption: true,
              describe: 'Short repo-scoped work id (e.g. FE-2071)',
            })
            .option('work-source', {
              type: 'string',
              describe: 'Tracker provider (for example github or linear)',
            })
            .option('work-url', {
              type: 'string',
              describe: 'Canonical URL for the work item',
            })
            .option('work-title', { type: 'string', describe: 'Human-readable work title' })
            .option('parent-work-id', {
              type: 'string',
              describe: 'Optional parent work unit identifier',
            })
            .option('work-link', {
              type: 'array',
              string: true,
              describe: 'Additional tracker link: source|url or source|url|label (repeatable)',
            })
            .option('json', { type: 'boolean', default: false, describe: 'Structured JSON output' })
            .epilog(
              'Rebinding a slot to another unit starts a new attempt; the previous unit keeps its attempt, evidence and usage and is closed as abandoned. Binding the unit the slot already carries only updates its metadata.',
            ),
        handleWorkBind,
      )
      .command(
        'recover <id>',
        'Resume a failed or partial launch (alias for launch --resume)',
        (y: Argv) =>
          y
            .positional('id', { type: 'number', describe: 'Agent slot id (see .har/stages.json agentSlots)' })
            .option('repo', { type: 'string', default: '.' }),
        handleRecover,
      )
      .command(
        'preflight <id>',
        'Check whether a slot can launch now (ports, PM2, Docker, occupied slot, untracked worktree paths)',
        (y: Argv) =>
          y
            .positional('id', { type: 'number', describe: 'Agent slot id (see .har/stages.json agentSlots)' })
            .option('repo', { type: 'string', default: '.' })
            .option('json', { type: 'boolean', default: false, describe: 'Structured JSON output' }),
        handlePreflight,
      )
      .command(
        'verify <id>',
        'Run verification suite for an agent',
        (y: Argv) =>
          y
            .positional('id', { type: 'number', describe: 'Agent slot id (see .har/stages.json agentSlots)' })
            .option('repo', { type: 'string', default: '.' })
            .option('full', { type: 'boolean', default: false })
            .option('pipeline', {
              alias: 'line',
              type: 'string',
              describe: 'Verification pipeline this verify runs under (needs --station; optional when one pipeline is installed)',
            })
            .option('station', {
              type: 'string',
              describe: 'Station of the pipeline, recorded on the factory run',
            })
            .option('json', {
              type: 'boolean',
              default: false,
              describe: 'Structured JSON (passing steps omit output; default is progress only)',
            }),
        handleVerify,
      )
      .command(
        'teardown <id>',
        'Tear down an agent environment (keeps the session branch)',
        (y: Argv) =>
          y
            .positional('id', { type: 'number', describe: 'Agent slot id (see .har/stages.json agentSlots)' })
            .option('repo', { type: 'string', default: '.' })
            .option('delete-branch', {
              type: 'boolean',
              default: false,
              describe: 'Also delete the session git branch',
            }),
        handleTeardown,
      )
      .command(
        'complete <id>',
        'Finish a session: reuse the last matching full validation, teardown, keep the branch for a PR',
        (y: Argv) =>
          y
            .positional('id', { type: 'number', describe: 'Agent slot id (see .har/stages.json agentSlots)' })
            .option('repo', { type: 'string', default: '.' })
            .option('verify', {
              type: 'boolean',
              default: false,
              describe:
                'Re-run full verification before teardown (use when the tree may have changed since the last passing --full)',
            })
            .option('skip-verify', {
              type: 'boolean',
              hidden: true,
              describe: 'Deprecated no-op: complete already skips re-verification by default',
            }),
        handleComplete,
      )
      .command(
        'setup-infra',
        'Set up shared infrastructure for all agent slots (Docker services, template DB, or the iOS toolchain)',
        (y: Argv) => y.option('repo', { type: 'string', default: '.', describe: 'Path to the repository' }),
        handleSetupInfra,
      )
      .command(
        'agent <id> <command> [args..]',
        'Per-slot operations against a running environment (status, logs, restart, psql, health, url, reset-db, slow-queries, exec, attach)',
        (y: Argv) =>
          y
            .positional('id', { type: 'number', describe: 'Agent slot id (see .har/stages.json agentSlots)' })
            .positional('command', { type: 'string', describe: 'Operation to run' })
            .positional('args', { type: 'string', array: true, describe: 'Operation arguments' })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' }),
        handleAgent,
      )
      .command(
        'doctor',
        'Validate the harness contract: harness.env schema, stages.json, stage scripts, verification ids, port lanes, slot registry',
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.' })
            .option('json', { type: 'boolean', default: false, describe: 'Structured JSON output (exit 0 pass, 1 errors)' }),
        handleDoctor,
      )
      .command(
        'eject',
        'Vendor the HAR runtime into .har/runtime/ (reversible: har env adopt)',
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('yes', {
              alias: 'y',
              type: 'boolean',
              default: false,
              describe: 'Skip the confirmation prompt',
            }),
        handleEject,
      )
      .command(
        'adopt',
        'Return an ejected harness to the packaged runtime (removes .har/runtime/, keeps your config)',
        (y: Argv) => y.option('repo', { type: 'string', default: '.', describe: 'Path to the repository' }),
        handleAdopt,
      )
      .command(
        'status',
        'Show status of all running agents',
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.' })
            .option('json', { type: 'boolean', default: false, describe: 'Structured JSON output' })
            .option('watch', { alias: 'w', type: 'boolean', default: false, describe: 'Keep refreshing in place until ^C' }),
        handleStatus,
      )
      .command(
        'logs <id> [service]',
        'Show recent logs for an agent slot (optionally one service)',
        (y: Argv) =>
          y
            .positional('id', { type: 'number', describe: 'Agent slot id (see .har/stages.json agentSlots)' })
            .positional('service', { type: 'string', describe: 'Limit logs to one service' })
            .option('repo', { type: 'string', default: '.' }),
        handleLogs,
      )
      .command(
        'run-stage <id> <stage> [args..]',
        'Run one registered harness stage by id for an agent slot (args after -- are passed through verbatim)',
        (y: Argv) =>
          y
            // `-- <args>` reaches the stage verbatim, flags included (otherwise yargs drops them).
            .parserConfiguration({ 'populate--': true })
            .positional('id', { type: 'number', describe: 'Agent slot id (see .har/stages.json agentSlots)' })
            .positional('stage', { type: 'string', describe: 'Stage id from .har/stages.json' })
            .positional('args', { type: 'string', array: true, describe: 'Extra arguments passed to the stage' })
            .option('repo', { type: 'string', default: '.' })
            .option('json', { type: 'boolean', default: false, describe: 'Structured JSON output' }),
        handleRunStage,
      )
      .command(
        'artifacts',
        'List result JSON, screenshots, traces, and reports under .har/artifacts/',
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.' })
            .option('stage', { type: 'string', describe: 'Filter by stage id' })
            .option('json', { type: 'boolean', default: false, describe: 'Structured JSON output' }),
        handleArtifacts,
      )
      .command(
        'stop-services',
        "Stop the repo's shared services (database and other containers) once every slot is free",
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('volumes', {
              type: 'boolean',
              default: false,
              describe: 'Also delete their data (volumes); kept by default',
            })
            .option('json', { type: 'boolean', default: false, describe: 'Structured JSON output' }),
        handleStopServices,
      )
      .command(
        'cleanup',
        'Discover stale session worktrees across registered repos and tear them down',
        (y: Argv) =>
          y
            .option('repo', {
              type: 'string',
              describe: 'Limit cleanup scan to one repository path',
            })
            .option('dry-run', {
              type: 'boolean',
              default: false,
              describe: 'Show the cleanup plan without executing',
            })
            .option('yes', {
              alias: 'y',
              type: 'boolean',
              default: false,
              describe: 'Approve teardown/remove for recommended rows without prompting',
            })
            .option('keep', {
              type: 'string',
              describe:
                'Pin sessions to keep (comma-separated repoPath:agentId or worktree paths)',
            })
            .option('stale', {
              type: 'number',
              default: 7,
              describe: 'Age in days before a clean idle session is recommended for teardown',
            })
            .option('orphans', {
              type: 'boolean',
              default: true,
              describe: 'Include orphan worktree directories under ~/worktrees',
            })
            .option('include-review', {
              type: 'boolean',
              default: false,
              describe: 'With --yes, also teardown/remove rows marked review (dirty or recent active)',
            })
            .option('json', { type: 'boolean', default: false, describe: 'Structured JSON output' }),
        handleCleanup,
      )
      .command(
        'runs',
        'Inspect harness run history',
        (y: Argv) =>
          y
            .command(
              'list',
              'List harness runs',
              (y2: Argv) =>
                y2
                  .option('repo', { type: 'string', default: '.' })
                  .option('stage', { type: 'string', describe: 'Filter by stage id' })
                  .option('limit', { type: 'number', default: 50 })
                  .option('json', { type: 'boolean', default: false }),
              handleRunsList,
            )
            .command(
              'get <runId>',
              'Get one harness run by id',
              (y2: Argv) =>
                y2
                  .positional('runId', { type: 'string', describe: 'Run UUID' })
                  .option('repo', { type: 'string', default: '.' })
                  .option('json', { type: 'boolean', default: true }),
              (argv) =>
                handleRunsGet({
                  repo: argv.repo as string,
                  runId: argv.runId as string,
                  json: argv.json as boolean,
                }),
            )
            .demandCommand(1, 'Use: runs list | runs get <runId>'),
        () => {},
      )
      .demandCommand(
        1,
        'Please specify a subcommand: init, maintain, add-plugin, add-stage, launch, recover, verify, complete, teardown, doctor, eject, adopt, status, logs, run-stage, artifacts, stop-services, cleanup, runs',
      )
      .epilog(HAR_ENV_EPILOG),
  handler: () => {},
};

export async function handleInit(argv: {
  repo: string;
  verbose: boolean;
  force: boolean;
  smoke: boolean;
  yes: boolean;
  profile: 'default' | 'cli' | 'ios';
  /** Tri-state from yargs: unset | --cursor-rule | --no-cursor-rule */
  cursorRule?: boolean;
  /** String from --agents=…, or `false` when --no-agents (yargs negation). */
  agents?: string | false;
  commitGate?: 'prompt' | 'always' | 'never';
  gateMode?: 'block' | 'warn';
  gateScope?: 'worktrees' | 'all';
}): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  const onboarding = resolveOnboardingOptions(argv);

  header('har env init');
  info(`Repository: ${repoPath}`);
  // Docker is required (Mission Control container + harness infra) — warn early.
  warnIfDockerUnavailable();

  try {
    const result = await initHarness({
      repoPath,
      force: argv.force,
      verbose: argv.verbose,
      smoke: argv.smoke,
      profile: argv.profile,
    });

    divider();
    info('Validating harness...');
    printValidation(result.validation);

    if (result.smoke) {
      printValidation(result.smoke);
      if (!result.smoke.pass) return finishCommand(1);
    }

    if (!result.validation.pass) {
      warn('Harness has validation errors — review .har/ and fix manually.');
      return finishCommand(1);
    }

    await emitManualAdaptationPrompt(repoPath, 'init', argv.profile, undefined, argv.yes);

    divider();
    success('Harness initialized!');
    await handleCommitGateOnboarding({
      repoPath,
      ...onboarding.commitGate,
      autoYes: argv.yes,
    });
    await applyAgentIntegrations({
      repoPath,
      mode: 'init',
      autoYes: argv.yes,
      force: argv.force,
      cursorRule: onboarding.cursorRule,
      ...onboarding.agentSkills,
    });
    printNextSteps(repoPath);
    if (reportIgnoredHarnessPaths(repoPath)) return finishCommand(1);
  } catch (err: unknown) {
    return finishWithError(err);
  }
}

export async function handleMaintain(argv: {
  repo: string;
  verbose: boolean;
  yes: boolean;
  finalize: boolean;
  migrate?: boolean;
  verifyLine?: boolean;
  summary?: string;
  /** Tri-state from yargs: unset | --cursor-rule | --no-cursor-rule */
  cursorRule?: boolean;
  /** String from --agents=…, or `false` when --no-agents (yargs negation). */
  agents?: string | false;
  commitGate?: CommitGateFlag;
  gateMode?: 'block' | 'warn';
  gateScope?: 'worktrees' | 'all';
  proofs?: FactoryProofMode;
  proofsPush?: boolean;
  telemetry?: string;
  errorReporting?: 'on' | 'off';
}): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  const onboarding = resolveOnboardingOptions({
    ...argv,
    commitGate: argv.commitGate === 'prompt' || argv.commitGate === 'always' || argv.commitGate === 'never' ? argv.commitGate : undefined,
  });

  header('har env maintain');
  info(`Repository: ${repoPath}`);

  try {
    // Read before maintainHarness stamps the manifest with this version.
    const previous = readPreviousHarnessVersion(repoPath);
    const breaking = previous.from1x ? detectBreakingChanges(repoPath) : [];
    if (previous.from1x) printUpgradeAnnouncement(repoPath, previous, breaking, argv.yes, argv);

    // The onboarding steps still open for this repository, asked before any
    // write and before the long prompts (#588, #640); answered ones are skipped.
    // --finalize only records the adaptation: it asks nothing, installs no
    // integration and refreshes no hook; a flag still applies (#588).
    const quiet = argv.yes || argv.finalize;
    const featureOptions = {
      repoPath,
      flow: 'maintain' as const,
      yes: quiet,
      flags: argv,
      preferredMode: onboarding.commitGate.mode,
      preferredScope: onboarding.commitGate.scope,
      refreshHooks: !argv.finalize,
    };
    const ask = !quiet && prompter.interactive();
    // "Your agents": only for an agent never answered here (a 1.x repository, an agent installed since).
    const agentsAsked = ask && argv.agents === undefined && unansweredAgents(repoPath).length > 0;
    const telemetryAsked = maintainTelemetryPending({ yes: quiet, flag: argv.telemetry });
    const gateAsked = ask && pendingGateQuestions(repoPath, argv).length > 0;
    const crashAsked = errorReportingQuestionOpen({ yes: quiet, flag: argv.errorReporting, onlyIfUnset: true });
    const questions: OnboardingStep[] = [
      ...(agentsAsked ? (['agents'] as const) : []),
      ...(telemetryAsked ? (['telemetry'] as const) : []),
      ...(gateAsked ? (['gate'] as const) : []),
    ];
    const steps: OnboardingStep[] =
      questions.length > 0 || crashAsked ? [...questions, 'apply', ...(crashAsked ? (['crashReports'] as const) : [])] : [];
    const screen = new StepScreen(steps, steps.length > 0);
    const agentStep = await stepMaintainAgents(screen, { repoPath, show: agentsAsked });
    const telemetryStep = await stepMaintainTelemetry(screen, { repoPath, yes: quiet, flag: argv.telemetry });
    const telemetryRecord = telemetryStep.record;
    const featureAnswers = await stepGateAndProofs(screen, { ...featureOptions, show: gateAsked });
    if (steps.length > 0) screen.begin('apply');

    const result = await maintainHarness({
      repoPath,
      verbose: argv.verbose,
      finalize: argv.finalize,
      migrate: argv.migrate,
      summary: argv.summary,
      verifyLine: argv.verifyLine,
    });

    if (result.verifyLine === 'created') {
      info('Created the verify pipeline (.har/lines/verify/), required at full: commit the .har/ changes.');
    } else if (result.verifyLine === 'missing') {
      warn(VERIFY_LINE_MISSING_MESSAGE);
    }
    if (result.stagesMarkedNoReuse) {
      info(
        `Marked ${result.stagesMarkedNoReuse.join(', ')} "reuse": false in .har/stages.json: ` +
          'they read input outside the files, so a pipeline gate always runs them. Commit the change.',
      );
    }
    if (result.removedStaleRunner) {
      info(
        `Removed .har/${result.removedStaleRunner}: a stale stage-runner copy from an older HAR (HAR runs its packaged runner).`,
      );
    }
    // Never suppressed (not by --yes either): slots keep the old version's files.
    if (result.upgradeSlots) {
      divider();
      for (const line of result.upgradeSlots.lines) warn(line);
    }
    for (const message of result.verifyLineMigration ? describeVerifyLineMigration(result.verifyLineMigration) : []) {
      (message.level === 'warn' ? warn : info)(message.text);
    }
    if (result.migration) {
      printMigrationSummary(result.migration);
    } else if (argv.migrate) {
      info('No pending migration — the harness is already on the 1.0 shape.');
    }

    divider();
    info('Validating harness...');
    printValidation(result.validation);
    printDrift(result.drift);

    // Doctor runs automatically on every maintain (#232).
    if (result.doctor.ok) {
      const summary = summarizeDoctorReport(result.doctor);
      info(summary ? `Doctor: PASS (${summary})` : 'Doctor: PASS');
      for (const hint of result.doctor.hints ?? []) info(`hint: ${hint}`);
    } else {
      warn('Doctor: FAIL — harness contract is broken:');
      for (const line of formatDoctorReport(result.doctor).split('\n')) {
        info(line);
      }
    }

    if (result.bundle) {
      printMaintainBundleSummary(result.bundle.report);
    }

    if (argv.finalize) {
      if (!result.validation.pass) {
        warn('Harness has validation errors — fix them before finalizing.');
        return finishCommand(1);
      }
      info('Manifest updated — file checksums recorded.');
    } else if (!result.validation.pass) {
      warn('Harness has validation errors — fix them before running --finalize.');
    }

    divider();
    if (argv.finalize) {
      success('Harness finalized!');
    } else if (result.bundle) {
      success('Maintenance bundle ready!');
    } else {
      success('Harness updated!');
    }
    // Last, so it is not lost above the report: maintain changed tracked files.
    if (result.mergedFiles.length > 0) {
      warn(`${result.mergedFiles.length} file(s) in .har/ were modified (upstream template changes merged in):`);
      for (const file of result.mergedFiles) warn(`  .har/${file}`);
      warn('Review with `git diff .har/`, then commit them.');
    }
    // Finalize records the adaptation (AGENTS.md included, in maintainHarness);
    // the Cursor rule and skills are refreshed by a plain maintain only (#588).
    if (!argv.finalize) {
      await applyAgentIntegrations({
        repoPath,
        mode: 'maintain',
        autoYes: argv.yes,
        cursorRule: onboarding.cursorRule,
        ...onboarding.agentSkills,
      });
    }

    // The answers, recorded now that the harness is up to date.
    const repoFeatures = applyRepoFeatureAnswers(featureOptions, featureAnswers);
    // Recorded answers live in harness.env / stages.json: part of what this
    // finalize records, not user edits for the next maintain to report.
    if (argv.finalize) rebaselineFileChecksums(repoPath);
    // The agents not chosen in "Your agents" join the ones left out on this machine.
    const skipAgents = agentStep
      ? [
          ...new Set([
            ...(readAgentHookConsent().skipAgents ?? []),
            ...agentStep.asked.filter((agent) => !agentStep.chosen.includes(agent)),
          ]),
        ]
      : undefined;
    if (agentStep) recordAgentsAnswered(repoPath, agentStep.asked);
    if (!telemetryRecord && skipAgents) recordSkippedAgents(skipAgents);
    if (telemetryRecord) {
      applyTelemetryAnswer({ ...telemetryRecord, ...(skipAgents ? { skipAgents } : {}) }, 'maintain');
      if (telemetryRecord.consent === 'granted') {
        info(
          detectExistingHarHooks().length > 0
            ? 'Telemetry consent recorded; your existing hooks keep working.'
            : 'Telemetry consent recorded; the next har env launch installs the hooks (or now: har telemetry enable).',
        );
      } else if (telemetryAsked) {
        info('Telemetry off. Hooks already in your settings export nothing; remove them: har telemetry uninstall');
      }
    }
    // Where: what the telemetry step chose, applied like onboarding's Apply step.
    let controlStarted = false;
    if (telemetryRecord?.consent !== 'declined') {
      if (telemetryStep.hqScope) applyOnboardingHqScope(telemetryStep.hqScope, repoPath);
      if (telemetryStep.startControl) {
        const control = await defaultEnsureControl({ startControl: true, telemetry: getTelemetryLevel(), cwd: repoPath });
        if (control.warning) warn(control.warning);
        controlStarted = control.started;
      }
    }
    const telemetry = {
      consent: readAgentHookConsent(),
      changed: telemetryRecord !== undefined || telemetryStep.startControl || telemetryStep.hqScope !== undefined,
    };

    // Crash reports: last, apart from telemetry.
    await resolveErrorReportingQuestion({
      yes: quiet,
      flag: argv.errorReporting,
      onlyIfUnset: true,
      onAsk: () => screen.begin('crashReports'),
    });

    divider();
    info('Features (one line each, with how to change it):');
    if (agentStep) {
      const left = agentStep.asked.filter((agent) => !agentStep.chosen.includes(agent));
      info(
        `Agents:        ${agentStep.chosen.length > 0 ? `set up ${agentStep.chosen.join(', ')} (workflow in AGENTS.md)` : 'none of the new ones set up'}${left.length > 0 ? `; left out ${left.join(', ')} (hook: har telemetry enable --agents ${left.join(',')})` : ''}`,
      );
    }
    info(describeGateLine(repoFeatures.gate, 'har env maintain', repoFeatures.gateHooksNotInstalled));
    for (const line of describeProofLines(repoFeatures.proofs, 'har env maintain')) info(line);
    info(describeTelemetryLine(telemetry.consent));
    const nowhere = describeTelemetryNowhereLine({
      consent: telemetry.consent,
      level: getTelemetryLevel(),
      controlStarted,
      repoPath,
    });
    if (nowhere) warn(nowhere);
    info(describeErrorReportingSummaryLine());
    if (
      quiet &&
      (!repoFeatures.gate.recorded ||
        !repoFeatures.proofs.recorded ||
        telemetryConsentPending(telemetry.consent) ||
        unansweredAgents(repoPath).length > 0)
    ) {
      info(
        argv.finalize
          ? '--finalize only records the adaptation and kept every feature as it was; run har env maintain to choose.'
          : '--yes kept every feature as it was and turned on nothing new; run har env maintain without --yes to choose.',
      );
    }

    // The long prompts come after every question.
    if (!argv.finalize) {
      if (result.migration) {
        info(
          `Migration prompt for your coding agent: .har/MIGRATE-PROMPT.md (${result.migration.prompt.split('\n').length} lines) — it moves this harness to the current shape`,
        );
        await offerAdaptationPromptClipboard(result.migration.prompt, {
          autoYes: argv.yes,
          fileLabel: '.har/MIGRATE-PROMPT.md',
          noun: 'migration prompt',
        });
        info(
          'After your coding agent finishes the migration, record it with: har env maintain --finalize',
        );
      } else {
        await emitManualAdaptationPrompt(
          repoPath,
          'maintain',
          'default',
          result.bundle?.report,
          argv.yes,
          false,
        );
        info('After your coding agent finishes adapting, record it with: har env maintain --finalize');
      }
    }

    const tracesTodo = describeTelemetryNowhereTodo({
      consent: telemetry.consent,
      level: getTelemetryLevel(),
      controlStarted,
      repoPath,
    });
    if (previous.from1x) {
      printUpgradeChecklist(repoPath, breaking, {
        telemetryChanged: telemetry.changed,
        hqConnectNeeded: repoFeatures.hqConnectNeeded === true,
        ...(tracesTodo ? { tracesTodo } : {}),
      });
    } else if (tracesTodo) {
      divider();
      info('Checklist:');
      info(`  [ ] ${tracesTodo}`);
    }
  } catch (err: unknown) {
    return finishWithError(err);
  }
}

interface FeatureFlagArgs {
  commitGate?: CommitGateFlag;
  gateMode?: 'block' | 'warn';
  proofs?: FactoryProofMode;
  proofsPush?: boolean;
  telemetry?: string;
  errorReporting?: 'on' | 'off';
  agents?: string | false;
}

/** The commit-gate and proof questions this run will still ask; a flag answers its own. */
function pendingGateQuestions(repoPath: string, flags: FeatureFlagArgs): string[] {
  const gateFlagged = (flags.commitGate !== undefined && flags.commitGate !== 'prompt') || flags.gateMode !== undefined;
  return pendingRepoQuestions(repoPath).filter(
    (question) =>
      !(gateFlagged && question.startsWith('commit gate')) &&
      !(flags.proofs !== undefined && question.startsWith('proofs')) &&
      !(flags.proofsPush !== undefined && question.startsWith('where proofs')),
  );
}

/** The questions this run will still ask (or, under --yes, leave unanswered); a flag answers its own. */
function pendingFeatureQuestions(repoPath: string, flags: FeatureFlagArgs): string[] {
  const gate = pendingGateQuestions(repoPath, flags);
  const open = flags.agents === undefined ? unansweredAgents(repoPath) : [];
  const pending = [...(open.length > 0 ? [`which agents to set up (${open.join(', ')})`] : []), ...gate];
  if (flags.telemetry === undefined && telemetryConsentPending()) pending.push('telemetry consent');
  else if (telemetryRecordedNowhere()) pending.push('where agent sessions go');
  if (flags.errorReporting === undefined && errorReportingPending()) pending.push('crash reports');
  return pending;
}

/** The 2.0 announcement for a repository last maintained by HAR 1.x. */
function printUpgradeAnnouncement(
  repoPath: string,
  previous: PreviousHarnessVersion,
  breaking: BreakingChange[],
  yes: boolean,
  flags: FeatureFlagArgs,
): void {
  divider();
  success(
    `HAR 2.0 — this repository was last maintained by HAR ${previous.cliVersion ?? '1.x (no version recorded)'}`,
  );
  for (const line of ANNOUNCEMENT_LINES) info(line);
  if (breaking.length > 0) {
    info('Changes that affect this repository:');
    for (const change of breaking) info(`  • ${change.line}`);
  }
  info(`Upgrade guide: ${UPGRADE_GUIDE_URL}`);
  const pending = pendingFeatureQuestions(repoPath, flags);
  if (pending.length > 0) {
    if (yes || !prompter.interactive()) {
      info(`Not chosen yet (kept as they are; ${yes ? '--yes' : 'no terminal'} asks nothing): ${pending.join(', ')}`);
    } else {
      info(`Maintain asks once, before it changes anything, about: ${pending.join(', ')}`);
    }
  }
  // No divider here: the next step screen, or the validation, opens with its own.
}

/** What is left to do after an upgrade from 1.x. */
function printUpgradeChecklist(
  repoPath: string,
  breaking: BreakingChange[],
  state: { telemetryChanged: boolean; hqConnectNeeded: boolean; tracesTodo?: string },
): void {
  const todo: string[] = [];
  const changed = changedHarnessPaths(repoPath);
  if (changed.length > 0) todo.push(`Commit the updated harness: git add .har AGENTS.md && git commit (${changed.length} changed)`);
  for (const change of breaking) {
    const item = breakingChangeTodo(repoPath, change);
    if (item) todo.push(item);
  }
  if (state.tracesTodo) todo.push(state.tracesTodo);
  if (state.hqConnectNeeded && !todo.some((item) => item.includes('har kerno connect'))) {
    todo.push('Connect Kerno and pick this repository: har kerno connect');
  }
  const proofs = readProofState(repoPath);
  if (proofs.mode !== 'off' && proofs.push) {
    todo.push('Reinstall the hooks, so git push publishes proofs first: har hooks install');
    todo.push('Push the notes you already have: har proof sync');
  }
  if (state.telemetryChanged) todo.push('Start new agent sessions: running ones keep the hook settings they started with');
  todo.push('Verify once on 2.0: har env launch 1, then har env verify 1 --full');
  divider();
  info('Checklist:');
  for (const item of todo) info(`  [ ] ${item}`);
}

/**
 * Map yargs `--cursor-rule` / `--no-cursor-rule` onto the tri-state handleCursorRule expects.
 * Do not declare a separate `--no-cursor-rule` option — yargs negation sets this to false.
 */
export function resolveCursorRuleFlag(cursorRule: boolean | undefined): boolean | undefined {
  return cursorRule;
}

/**
 * Map yargs `--agents` / `--no-agents` onto handleAgentSkills options.
 * `--no-agents` is yargs negation of the string `--agents` option and yields `false`.
 */
export function resolveAgentsScaffoldOptions(agents: string | false | undefined): {
  agents?: string;
  enabled?: boolean;
} {
  if (agents === false) return { enabled: false };
  if (typeof agents === 'string') return { agents };
  return {};
}

export function resolveOnboardingOptions(argv: {
  cursorRule?: boolean;
  agents?: string | false;
  commitGate?: 'prompt' | 'always' | 'never';
  gateMode?: 'block' | 'warn';
  gateScope?: 'worktrees' | 'all';
}): {
  cursorRule?: boolean;
  agentSkills: { agents?: string; enabled?: boolean };
  commitGate: {
    install: 'prompt' | 'always' | 'never';
    mode: 'block' | 'warn';
    scope: 'worktrees' | 'all';
  };
} {
  const preferences = readOnboardingPreferences();
  const preferredCursorRule =
    preferences.cursorRule === 'auto' ? undefined : preferences.cursorRule === 'on';
  const preferredAgentSkills =
    preferences.agentSkills === 'auto'
      ? {}
      : preferences.agentSkills.length === 0
        ? { enabled: false }
        : { agents: preferences.agentSkills.join(',') };

  return {
    cursorRule: argv.cursorRule ?? preferredCursorRule,
    agentSkills:
      argv.agents === undefined ? preferredAgentSkills : resolveAgentsScaffoldOptions(argv.agents),
    commitGate: {
      install: argv.commitGate ?? preferences.commitGate.install,
      mode: argv.gateMode ?? preferences.commitGate.mode,
      scope: argv.gateScope ?? preferences.commitGate.scope,
    },
  };
}

async function emitManualAdaptationPrompt(
  repoPath: string,
  mode: 'init' | 'maintain',
  profile: 'default' | 'cli' | 'ios' = 'default',
  bundleReport?: MaintainBundleReport,
  autoYes = false,
  print = true,
): Promise<void> {
  const prompt =
    mode === 'init'
      ? buildInitAdaptationPrompt(repoPath, profile)
      : buildMaintainAdaptationPrompt(repoPath, bundleReport);

  writeAdaptationPrompt(repoPath, prompt);

  if (!print) {
    // One line, as onboarding does: the prompt is in the file.
    process.stderr.write('\n');
    info(
      mode === 'init'
        ? `Adaptation prompt for your coding agent: .har/ADAPT-PROMPT.md (${prompt.split('\n').length} lines) — it adapts the scaffold to this repository`
        : `Maintenance prompt for your coding agent: .har/ADAPT-PROMPT.md (${prompt.split('\n').length} lines) — it reviews the drift this run found and refreshes .har/ and AGENTS.md${
            bundleReport ? ' (reference templates: .har/maintain/templates/)' : ''
          }`,
    );
    await offerAdaptationPromptClipboard(prompt, {
      autoYes,
      noun: mode === 'init' ? 'adaptation prompt' : 'maintenance prompt',
    });
    return;
  }

  process.stderr.write('\n');
  if (mode === 'init') {
    info('Harness scaffolded. Adapt it with your coding agent:');
  } else {
    info('Review harness drift with your coding agent:');
  }
  info('  Paste the prompt below (also saved to .har/ADAPT-PROMPT.md)');
  if (mode === 'init') {
    info('  TODO validation warnings are expected until adaptation is complete.');
  } else if (bundleReport) {
    info('  Reference templates are in .har/maintain/templates/');
  }
  printAdaptationPrompt(prompt);
  await offerAdaptationPromptClipboard(prompt, { autoYes });
}


/**
 * Detect instruction files, write AGENTS.md, migrate legacy instruction files, then install
 * Cursor rule + skills for confirmed targets (no double prompts).
 */
export async function applyAgentIntegrations(options: {
  repoPath: string;
  mode: 'init' | 'maintain';
  autoYes?: boolean;
  force?: boolean;
  cursorRule?: boolean;
  agents?: string;
  enabled?: boolean;
  /** Skip AGENTS.md writes (e.g. already handled during maintain --finalize). */
  writeAgentsMd?: boolean;
  finalize?: boolean;
  /** Skill targets already answered (onboarding's "Your agents" step). */
  skills?: AgentSkillTarget[];
  /** Print no detection report, install plan or per-file lines (onboarding lists what changed). */
  quiet?: boolean;
}): Promise<{ agentsMd: InstructionFilesResult['agentsMdAction']; cursorRule: boolean; skills: AgentSkillTarget[] }> {
  const instruction = await handleInstructionFiles({
    repoPath: options.repoPath,
    agents: options.agents,
    enabled: options.enabled,
    cursorRule: options.cursorRule,
    autoYes: options.autoYes,
    mode: options.mode,
    writeAgentsMd: options.writeAgentsMd,
    finalize: options.finalize,
    ...(options.skills !== undefined ? { skills: options.skills } : {}),
    ...(options.quiet ? { quiet: true } : {}),
  });

  // On maintain the plan only refreshes an existing rule (handleCursorRule):
  // a detected .cursor/ directory is no request to create one (#588).
  const cursorRuleFlag =
    options.cursorRule === false
      ? false
      : options.cursorRule === true || (options.mode === 'init' && instruction.plan.cursorRule)
        ? true
        : options.mode === 'maintain'
          ? undefined
          : false;

  const cursorRule = await handleCursorRule({
    repoPath: options.repoPath,
    cursorRule: cursorRuleFlag,
    autoYes: options.autoYes,
    mode: options.mode,
  });

  let skills: AgentSkillTarget[] = [];
  if (instruction.plan.skills.length > 0) {
    await handleAgentSkills({
      repoPath: options.repoPath,
      agents: instruction.plan.skills.join(','),
      autoYes: options.autoYes,
      force: options.force,
      mode: options.mode,
      ...(options.quiet ? { quiet: true } : {}),
    });
    skills = instruction.plan.skills;
  }
  return { agentsMd: instruction.agentsMdAction, cursorRule, skills };
}

export async function handleAddPlugin(argv: {
  plugin?: string;
  list: boolean;
  repo: string;
  force: boolean;
  skipCi: boolean;
  withCi?: boolean;
}): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  const available = listPluginIds();

  if (argv.list) {
    for (const id of available) {
      console.log(id);
    }
    return;
  }

  if (!argv.plugin) {
    error(
      `Missing plugin. Bundled: ${available.join(', ') || '(none)'}. ` +
        `Or pass a path, npm package, or git URL. For a project-owned plugin, scaffold one with: har plugin create <id>`,
    );
    return finishCommand(1);
  }

  header('har env add-plugin');
  info(`Repository: ${repoPath}`);
  info(`Plugin: ${argv.plugin}`);

  try {
    const result = addPlugin(repoPath, argv.plugin, {
      force: argv.force,
      // --with-ci wins over the skip-ci default: CI workflows are opt-in.
      skipCi: argv.withCi ? false : argv.skipCi,
      spec: argv.plugin,
    });

    divider();
    const stageLabel =
      result.stageIds.length > 1
        ? `stages: ${result.stageIds.join(', ')}`
        : `stage: ${result.stageId}`;
    success(`Plugin applied — registered ${stageLabel} (source: ${result.source})`);
    console.error('');
    console.error('  Next steps:');
    for (const step of result.nextSteps) {
      console.error(`    ${step}`);
    }
    console.error('');
    console.error(`  Docs: ${result.docsPath}`);
    console.error('');
    // #195: hand the structured prompt to the coding agent, like init does.
    info(`Adaptation prompt saved to ${result.adaptPromptPath}`);
    const promptContent = fs.readFileSync(path.join(repoPath, result.adaptPromptPath), 'utf8');
    await offerAdaptationPromptClipboard(promptContent, { fileLabel: result.adaptPromptPath });
    if (reportIgnoredHarnessPaths(repoPath)) return finishCommand(1);
  } catch (err: unknown) {
    return finishWithError(err);
  }
}

export async function handleAddStage(argv: {
  template?: string;
  list: boolean;
  custom: boolean;
  kind?: string;
  command?: string;
  script: boolean;
  description?: string;
  verification: boolean;
  repo: string;
  force: boolean;
  skipCi: boolean;
  withCi?: boolean;
}): Promise<void> {
  const available = listPluginIds();

  if (argv.list) {
    warn('har env add-stage --list is deprecated; prefer: har env add-plugin --list');
    for (const id of available) {
      console.log(id);
    }
    return;
  }

  if (argv.custom) {
    const id = argv.template ?? '<id>';
    error(
      `har env add-stage --custom was removed in 1.0. Custom stages are local plugins now — run: har plugin create ${id}` +
        (argv.command
          ? `. For a one-liner like "${argv.command}", register a command stage directly in .har/stages.json instead (see .har/STAGES.md).`
          : '. For a simple one-liner, register a command stage directly in .har/stages.json (see .har/STAGES.md).'),
    );
    return finishCommand(1);
  }

  if (!argv.template) {
    error(
      `Unknown plugin: (missing). Available: ${available.join(', ')}. Prefer: har env add-plugin <id>. For a project-owned plugin, scaffold one with: har plugin create <id>`,
    );
    return finishCommand(1);
  }

  warn(
    `har env add-stage ${argv.template} is deprecated; use: har env add-plugin ${argv.template}`,
  );
  await handleAddPlugin({
    plugin: argv.template,
    list: false,
    repo: argv.repo,
    force: argv.force,
    skipCi: argv.skipCi,
    withCi: argv.withCi,
  });
}

export async function handlePreflight(argv: {
  id?: number;
  repo: string;
  json?: boolean;
}): Promise<void> {
  const repo = path.resolve(argv.repo);
  const agentId = validateAgentId(argv.id, repo);
  const result = await preflightEnvironment({
    repoPath: repo,
    agentId,
  });

  if (argv.json) {
    const output = SlotReadinessSchema.parse(result.readiness);
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
    return finishCommand(result.code);
    return;
  }

  if (result.stdout) process.stdout.write(result.stdout);
  return finishCommand(result.code);
}

export async function handleLaunch(argv: {
  id?: number;
  repo: string;
  worktree?: boolean;
  claude: boolean;
  resume: boolean;
  workId?: string;
  workSource?: string;
  workUrl?: string;
  workTitle?: string;
  parentWorkId?: string;
  workLink?: string[];
  subagentId?: string;
}): Promise<void> {
  const repo = path.resolve(argv.repo);
  const agentId = validateAgentId(argv.id, repo);
  // ADR 0004 section 2b: the Claude Code subagent running this launch, as HAR's PreToolUse hook passes it.
  const subagentId = argv.subagentId || process.env.HAR_SUBAGENT_ID || undefined;

  // The launch guard runs exactly once, inside run-service (also on --resume);
  // this layer only renders the outcome.
  const result = await launchEnvironment({
    repoPath: repo,
    agentId,
    worktree: argv.worktree,
    claude: argv.claude,
    resume: argv.resume,
    workUnitId: argv.workId,
    source: argv.workSource,
    sourceUrl: argv.workUrl,
    title: argv.workTitle,
    parentWorkUnitId: argv.parentWorkId,
    relatedLinks: argv.workLink?.map(parseWorkLinkSpec),
    capture: false,
    ...(subagentId ? { subagentId } : {}),
  });
  if (result.blocked) {
    error(result.stderr || 'Launch blocked: slot is occupied.');
    return finishCommand(result.code || 2);
  }
  for (const warning of result.warnings ?? []) {
    warn(warning);
  }
  if (result.code === 0 && result.workDir) {
    // The runtime's own output was streamed as it ran; print only the banner,
    // structured, rather than picking lines out of stderr (which dropped every
    // line that did not mention telemetry, e.g. the git factory version).
    for (const line of result.banner ?? []) info(line);
    divider();
    success(`Session ready — make ALL file edits under: ${result.workDir}`);
    if (result.branch) info(`Branch: ${result.branch}`);
    if (result.worktreeMode) info(describeWorktreeMode(result.worktreeMode));
    for (const { pluginId, notes } of result.sessionNotes ?? []) {
      info(`Plugin ${pluginId}:`);
      for (const note of notes) info(`  - ${note}`);
    }
  }
  return finishCommand(result.code);
}

export async function handleWorkLink(argv: {
  repo: string;
  workId: string;
  link?: string;
  source?: string;
  url?: string;
  label?: string;
}): Promise<void> {
  if (!argv.link && !(argv.source && argv.url)) {
    error('Provide --link or both --source and --url');
    return finishCommand(1);
  }

  const harnessRoot = resolveHarnessRoot(path.resolve(argv.repo));
  const links = argv.link
    ? [parseWorkLinkSpec(argv.link)]
    : [{ source: argv.source!, url: argv.url!, label: argv.label }];

  try {
    const record = addWorkUnitLinks(harnessRoot, argv.workId, links);
    success(`Added link to work unit ${record.workUnitId}`);
    return finishCommand(0);
  } catch (err) {
    return finishWithError(err);
  }
}

export async function handleWorkBind(argv: {
  id?: number;
  repo: string;
  workId: string;
  workSource?: string;
  workUrl?: string;
  workTitle?: string;
  parentWorkId?: string;
  workLink?: string[];
  json?: boolean;
}): Promise<void> {
  const repo = path.resolve(argv.repo);
  try {
    const agentId = argv.id !== undefined ? validateAgentId(argv.id, repo) : undefined;
    const result = bindWorkUnit({
      repoPath: repo,
      agentId,
      cwd: process.cwd(),
      workUnitId: argv.workId,
      source: argv.workSource,
      sourceUrl: argv.workUrl,
      title: argv.workTitle,
      parentWorkUnitId: argv.parentWorkId,
      relatedLinks: argv.workLink?.map(parseWorkLinkSpec),
    });
    if (argv.json) {
      console.log(JSON.stringify(result, null, 2));
      return finishCommand(0);
    }
    for (const notice of result.notices) info(notice);
    success(
      result.changed
        ? `Slot ${result.agentId} bound to work unit ${result.workUnitId} (attempt ${result.attemptId})`
        : `Slot ${result.agentId} already on work unit ${result.workUnitId} (attempt ${result.attemptId})`,
    );
    return finishCommand(0);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (argv.json) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    else error(message);
    return finishCommand(1);
  }
}

export async function handleRecover(argv: { id?: number; repo: string }): Promise<void> {
  return handleLaunch({
    id: argv.id,
    repo: argv.repo,
    claude: false,
    resume: true,
    workId: undefined,
    workSource: undefined,
    workUrl: undefined,
    workTitle: undefined,
    parentWorkId: undefined,
  });
}

/**
 * Installed verification pipelines as an optional next step after a passing verify.
 * Verify never runs them and never asks; these are the commands to run each
 * one against the slot that was just verified.
 */
export function renderLinesNextStep(lines: VerifyNextStepLine[]): string[] {
  if (lines.length === 0) return [];
  const width = Math.max(...lines.map((line) => line.lineId.length));
  return [
    'Optional next step — verification pipelines installed (not run by verify):',
    ...lines.flatMap((line) => {
      const progress = line.allGreen ? 'all stations green' : `next: ${line.nextStationId}`;
      return [
        `  ${line.lineId.padEnd(width)}  ${line.title} [${line.scope}] (${line.stationIds.join(' → ')}, ${progress})`,
        `    ${line.runAll.command}`,
      ];
    }),
    'What a pipeline checks: har pipeline describe <id>',
  ];
}

/**
 * One section per required line a full verify ran (BE-3858). `verifyGateRunId`
 * is the `verify` pipeline's run this verify just made: that line "passed (this
 * run)", not "already passed".
 */
export function printRequiredLines(result: RunLineGatesResult, verifyGateRunId?: string): void {
  if (result.lines.length === 0 && result.errors.length === 0) return;
  console.error('');
  console.error('Required pipelines:');
  for (const line of result.lines) {
    const verdict = line.skipped
      ? 'skipped'
      : line.reusedFrom && line.reusedFrom === verifyGateRunId
        ? 'passed (this run)'
        : line.reusedFrom
          ? 'already passed on this tree'
          : line.pass
            ? 'passed'
            : 'FAILED';
    console.error(`  ${line.lineId} up to ${line.station}: ${verdict}`);
    printGateStages(line, { thisRun: verifyGateRunId });
  }
  for (const failure of result.errors) error(`  ${failure.lineId} (${failure.station}): ${failure.error}`);
  if (!result.pass) error('Required pipelines did not pass: the commit gate will refuse this change.');
}

export async function handleVerify(argv: {
  id?: number;
  repo: string;
  full: boolean;
  json?: boolean;
  pipeline?: string;
  station?: string;
}): Promise<void> {
  noteDeprecatedLineFlag();
  const repo = path.resolve(argv.repo);
  const agentId = validateAgentId(argv.id, repo);
  let result: Awaited<ReturnType<typeof runVerification>>;
  try {
    result = await runVerification({
      repoPath: repo,
      agentId,
      full: argv.full,
      capture: Boolean(argv.json),
      line: argv.pipeline,
      station: argv.station,
      lineHint: cliLineHint((id) =>
        [
          `har env verify ${agentId} --pipeline ${id} --station ${shellArg(argv.station ?? '')}`,
          argv.repo !== '.' ? `--repo ${shellArg(argv.repo)}` : '',
          argv.full ? '--full' : '',
          argv.json ? '--json' : '',
        ]
          .filter(Boolean)
          .join(' '),
      ),
    });
  } catch (err) {
    // A usage mistake (e.g. --pipeline left out with several lines) is one line, not yargs' help and a stack.
    if (err instanceof HarUsageError) return finishWithError(err);
    throw err;
  }
  const passed = result.code === 0 && result.verification?.status !== 'fail';
  const lines = passed ? verifyLinesNextStep(repo, agentId, { optionalOnly: Boolean(result.verifyLine) }) : [];

  if (argv.json) {
    const payload = slimVerificationResult(result.verification, { requiredLinesPass: result.requiredLines?.pass }) ?? {
      status: result.code === 0 ? 'pass' : 'fail',
      agent_id: agentId,
      stages: [],
    };
    const output = {
      ...payload,
      ...(result.verifyLine ? { line: `${result.verifyLine.lineId}@${result.verifyLine.station}` } : {}),
      ...(result.requiredLines ? { requiredLines: summarizeRequiredLines(result.requiredLines) } : {}),
      ...(lines.length > 0 ? { lines } : {}),
    };
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
    return finishCommand(result.code);
  }

  if (result.verification) {
    const failed = result.verification.stages.filter((stage) => !stage.pass).map((stage) => stage.name);
    const elapsed =
      result.verification.total_ms != null ? ` (${result.verification.total_ms}ms)` : '';
    if (failed.length > 0) {
      error(`Verification failed: ${failed.join(', ')}${elapsed}`);
    } else if (result.verification.status !== 'pass') {
      // BE-4015: nothing failed, yet no pass — most often no stage ran at all.
      const why = result.verification.stages.length === 0 ? ': no stage ran (check `har env doctor`)' : '';
      error(`Verification ${result.verification.status}${why}${elapsed}`);
    } else {
      success(`Verification ${result.verification.status}${elapsed}`);
    }
  }
  if (result.verifyLine) dim(`  ran pipeline ${result.verifyLine.lineId} up to ${result.verifyLine.station}`);
  // The verify's own proof first, then the required lines: a line that failed
  // ends the output with "Required lines did not pass", not with a passing proof.
  if (result.proof) {
    if (result.proof.status === 'attested') info(result.proof.message);
    else warn(result.proof.message);
  }
  if (result.proofNote) {
    if (result.proofNote.status === 'attested') info(result.proofNote.message);
    else warn(result.proofNote.message);
  }
  if (result.proofHint) warn(result.proofHint);
  if (result.hooksRefreshed) info(result.hooksRefreshed);
  if (result.proofPublish) {
    if (result.proofPublish.status === 'attested') info(result.proofPublish.message);
    else warn(result.proofPublish.message);
  }
  if (result.requiredLines) printRequiredLines(result.requiredLines, result.verifyLine?.gateRunId);
  if (result.spanExport && result.spanExport.failed.length > 0) {
    dim(`  verification trace not delivered to: ${result.spanExport.failed.join(', ')}`);
  }
  if (result.traceDelivery && result.traceDelivery.spooled > 0) {
    dim('  verification trace queued for retry (next verify or `har telemetry destination flush`)');
  }

  if (!passed) {
    const hint = unadaptedHarnessHint(repo, agentId);
    if (hint) warn(hint);
  }

  const nextStep = renderLinesNextStep(lines);
  if (nextStep.length > 0) {
    console.error('');
    for (const line of nextStep) console.error(line);
  }

  return finishCommand(result.code);
}

/**
 * A failed verify on a harness nobody has adapted yet is usually the scaffold
 * not fitting the project, not the change. The slot's own copy of `.har/` is
 * the one an agent adapts, so it is read first.
 */
export function unadaptedHarnessHint(repo: string, agentId: number): string | undefined {
  let dir = repo;
  try {
    const workDir = resolveAgentWorkDir(repo, agentId);
    if (workDir && fs.existsSync(getManifestPath(workDir))) dir = workDir;
  } catch {
    // fall back to the main checkout's manifest
  }
  if (!isHarnessAwaitingAdaptation(dir)) return undefined;
  return 'This harness is not adapted to the project yet; its stages are the scaffold\'s. Adapt it with .har/ADAPT-PROMPT.md, then run: har env maintain --finalize';
}

export async function handleTeardown(argv: {
  id?: number;
  repo: string;
  deleteBranch: boolean;
}): Promise<void> {
  const repo = path.resolve(argv.repo);
  const agentId = validateAgentId(argv.id, repo);
  const result = await teardownEnvironment({
    repoPath: repo,
    agentId,
    deleteBranch: argv.deleteBranch,
    capture: false,
  });
  return finishCommand(result.code);
}

export async function handleComplete(argv: {
  id?: number;
  repo: string;
  verify?: boolean;
  skipVerify?: boolean;
}): Promise<void> {
  const repo = path.resolve(argv.repo);
  const agentId = validateAgentId(argv.id, repo);
  const result = await completeEnvironment({
    repoPath: repo,
    agentId,
    verify: argv.verify,
    skipVerify: argv.skipVerify,
    capture: false,
  });
  if (result.code === 0) {
    divider();
    success('Session completed.');
    if (result.branch) {
      info(`Branch kept: ${result.branch}`);
      info(`Push it with: git push -u origin ${result.branch}`);
    }
    await publishLeftoverProofsAfterComplete(repo, result.branch);
  } else if (result.stderr) {
    error(result.stderr.trim());
  }
  return finishCommand(result.code);
}

/**
 * Proofs are published when the branch is pushed (the pre-push hook, #720), not
 * here. What complete still does, best effort: when the session branch is
 * already on its upstream and its proof never got out (pushed with
 * `--no-verify`, or before the hook was installed), publish that one now. Only
 * local reads when there is nothing to send; bounded; a failure is a warning,
 * never a failed complete.
 */
export async function publishLeftoverProofsAfterComplete(repoPath: string, branch: string | undefined): Promise<void> {
  if (!branch) return;
  const proofs = readProofState(repoPath);
  if (proofs.mode === 'off') return;
  const published = await publishProofsIfPushed({ repoPath, branch });
  if (!published || published.status === 'nothing' || published.status === 'disabled') return;
  if (published.notes.status === 'up-to-date' && published.kerno.status === 'none') return;
  if (published.ok) success(`Proof of ${branch} published: ${published.message}`);
  else warn(`Proof of ${branch} not published (${published.warnings.join('; ')}). Retry: har proof publish ${branch}`);
}

export async function handleSetupInfra(argv: { repo: string }): Promise<void> {
  const repo = path.resolve(argv.repo);
  const result = await runStage({
    repoPath: repo,
    kind: 'setup',
    capture: false,
    trigger: 'cli',
  });
  return finishCommand(result.code ?? (result.status === 'pass' ? 0 : 1));
}

export async function handleAgent(argv: {
  id?: number;
  command?: string;
  args?: string[];
  repo: string;
}): Promise<void> {
  const repo = path.resolve(argv.repo);
  const agentId = validateAgentId(argv.id, repo);
  const result = await runAgentOp({
    repoPath: repo,
    agentId,
    command: argv.command ?? 'status',
    args: argv.args,
  });
  return finishCommand(result.code);
}

export async function handleDoctor(argv: { repo: string; json?: boolean }): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  // Destination health is advisory: it never turns the contract verdict.
  const report = withIngestHealth(
    withTelemetryHealth(runDoctor(repoPath), collectTelemetryHealth()),
    await collectIngestHealth({ checkCapabilities: true }),
  );

  if (argv.json) {
    console.log(JSON.stringify(report, null, 2));
    return finishCommand(report.ok ? 0 : 1);
  }

  header('har env doctor');
  info(`Repository: ${repoPath}`);
  info(describeWorktreeMode(resolveWorktreeMode(repoPath)));
  divider();
  for (const line of formatDoctorReport(report).split('\n')) {
    info(line);
  }
  divider();
  if (report.ok) {
    success('Harness contract is healthy.');
  } else {
    error('Harness contract is broken — fix the errors above.');
  }
  return finishCommand(report.ok ? 0 : 1);
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const readline = await import('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

export async function handleEject(argv: { repo: string; yes: boolean }): Promise<void> {
  // The checkout's own .har/: ejecting from a slot worktree changes files on the session branch.
  const repoPath = resolveCheckoutHarnessRoot(path.resolve(argv.repo));

  header('har env eject');
  warn('This vendors the complete HAR runtime into .har/runtime/ — from then on');
  warn('YOU OWN that directory:');
  warn('  • drive it with `har env …` or `node .har/runtime/har.cjs env …`');
  warn('  • har env maintain will no longer update it (no upstream drift reports)');
  warn('  • upstream fixes and features reach you only by re-ejecting or adopting');
  warn('  • support covers issues reproducible with the packaged runtime; changes');
  warn('    you make to the ejected runtime are yours to maintain');
  warn('Config files (harness.env, stages.json, stages/, hooks, docs) stay managed.');
  info('Reversible anytime: `har env adopt` (or `har env init --force`).');

  if (!argv.yes) {
    const ok = await confirm('Eject the runtime into .har/runtime/? [y/N] ');
    if (!ok) {
      info('Aborted — nothing changed. Pass --yes to skip this prompt.');
      return finishCommand(1);
    }
  }

  try {
    const result = ejectHarness(repoPath);
    success(`Ejected @osfactory/har@${result.version} → .har/runtime/`);
    info('  Invocation: har env …  or  node .har/runtime/har.cjs env …');
    info('  Recorded in .har/manifest.json (ejected: true) — commit .har/ to keep it.');
    info('  Return to the packaged runtime anytime: har env adopt');
  } catch (err) {
    return finishWithError(err);
  }
  return finishCommand(0);
}

export async function handleAdopt(argv: { repo: string }): Promise<void> {
  // The checkout's own .har/: ejecting from a slot worktree changes files on the session branch.
  const repoPath = resolveCheckoutHarnessRoot(path.resolve(argv.repo));
  try {
    const result = adoptHarness(repoPath);
    success('Returned to the packaged runtime — .har/runtime/ removed, eject flag cleared.');
    if (result.scripts.length > 0) {
      info(`  Pruned leftover wrappers: ${result.scripts.map((s) => `.har/${s}`).join(', ')}`);
    }
    info('  Config surface files (harness.env, stages.json, stages/, docs) were not touched.');
  } catch (err) {
    return finishWithError(err);
  }
  return finishCommand(0);
}

export async function handleStatus(argv: { repo: string; json?: boolean; watch?: boolean }): Promise<void> {
  const repoPath = path.resolve(argv.repo);

  if (argv.watch) {
    const reason = argv.json ? '--watch cannot be combined with --json' : watchUnavailable();
    if (reason) {
      error(reason);
      return finishCommand(1);
    }
    return watchStatus(repoPath);
  }

  // One status implementation for text, --json, and MCP: the structured
  // collector inside getEnvironmentStatus. Status is a pure read (no run records).
  const result = await getEnvironmentStatus({
    repoPath,
    capture: false,
  });

  if (argv.json) {
    const output = EnvironmentStatusSchema.parse(result.status);
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
    return;
  }

  if (result.stdout) process.stdout.write(result.stdout);
}

export async function handleLogs(argv: {
  id?: number;
  repo: string;
  service?: string;
}): Promise<void> {
  const repo = path.resolve(argv.repo);
  const agentId = validateAgentId(argv.id, repo);
  const result = await getEnvironmentLogs({
    repoPath: repo,
    agentId,
    service: argv.service,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return finishCommand(result.code);
}

/** Stage args: positionals after the stage id, then everything after `--`, in order. */
export function runStageArgs(argv: { args?: Array<string | number>; '--'?: Array<string | number> }): string[] | undefined {
  const args = [...(argv.args ?? []), ...(argv['--'] ?? [])].map(String);
  return args.length > 0 ? args : undefined;
}

export async function handleRunStage(argv: {
  id?: number;
  stage?: string;
  repo: string;
  args?: string[];
  '--'?: Array<string | number>;
  json?: boolean;
}): Promise<void> {
  const repo = path.resolve(argv.repo);
  const agentId = validateAgentId(argv.id, repo);
  if (!argv.stage) {
    error('Missing stage id. Usage: har env run-stage <id> <stage> [args..] [-- args..]');
    return finishCommand(1);
  }

  try {
    const result = await runStage({
      repoPath: repo,
      stageId: argv.stage,
      agentId,
      args: runStageArgs(argv),
      capture: Boolean(argv.json),
    });
    if (argv.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    }
    const code = result.code ?? (result.status === 'pass' ? 0 : 1);
    return finishCommand(code);
  } catch (err: unknown) {
    return finishWithError(err);
  }
}

export async function handleArtifacts(argv: {
  repo: string;
  stage?: string;
  json?: boolean;
}): Promise<void> {
  const artifacts = listArtifacts({
    repoPath: path.resolve(argv.repo),
    stageId: argv.stage,
  });

  if (argv.json) {
    process.stdout.write(JSON.stringify({ artifacts }, null, 2) + '\n');
    return;
  }

  header('har env artifacts');
  if (artifacts.length === 0) {
    info('No artifacts found under .har/artifacts/');
    return;
  }
  for (const artifact of artifacts) {
    info(`${artifact.relativePath}  (${artifact.sizeBytes} bytes, ${artifact.modifiedAt})`);
  }
}

export async function handleStopServices(argv: { repo: string; volumes?: boolean; json?: boolean }): Promise<void> {
  const result = stopServices({ repoPath: path.resolve(argv.repo), volumes: argv.volumes });
  const code = result.status === 'in-use' || result.status === 'failed' ? 1 : 0;
  if (argv.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return finishCommand(code);
  }
  switch (result.status) {
    case 'none':
      info('This harness has no shared services (HARNESS_INFRA_SERVICES is empty).');
      break;
    case 'in-use':
      error(`Not stopped: ${result.project} is shared by slots that are still in use.`);
      for (const slot of result.holders) {
        info(`  slot ${slot.agentId}${slot.branch ? ` (${slot.branch})` : ''} in ${slot.harnessRoot}`);
      }
      info('Free them first (har env complete <id> or teardown <id>), then run this again.');
      break;
    case 'failed':
      error(`Could not stop ${result.project}: ${result.error}`);
      break;
    case 'stopped':
      success(`Stopped shared services: ${result.project}`);
      info(
        result.volumesRemoved
          ? 'Their data was deleted. The next launch creates it again.'
          : 'Their volumes were kept. The next launch starts them again.',
      );
  }
  return finishCommand(code);
}

export async function handleCleanup(argv: {
  repo?: string;
  dryRun?: boolean;
  yes?: boolean;
  keep?: string;
  stale?: number;
  orphans?: boolean;
  includeReview?: boolean;
  json?: boolean;
}): Promise<void> {
  const keepValues = argv.keep
    ?.split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const keep = parseCleanupKeepPins(keepValues);
  const repoPaths = argv.repo ? [path.resolve(argv.repo)] : undefined;

  const plan = await discoverCleanupCandidates({
    cwd: process.cwd(),
    repoPaths,
    keep,
    staleDays: argv.stale,
    orphans: argv.orphans,
  });

  if (argv.json) {
    process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
    if (argv.dryRun) return;
  } else {
    header('har env cleanup');
    process.stdout.write(`${formatCleanupPlan(plan)}\n\n`);
    if (argv.dryRun) {
      info('Dry run — no changes made.');
      return;
    }
  }

  let selected = selectAutoApprovedCandidates(plan, { includeReview: argv.includeReview });
  if (!argv.yes) {
    try {
      const interactive = await confirmCleanupSelection(plan.candidates);
      selected = interactive;
    } catch (err: unknown) {
      return finishWithError(err);
    }
  }

  if (selected.length === 0) {
    info('Nothing selected for cleanup.');
    return;
  }

  const outcomes = await executeCleanupCandidates(selected, { dryRun: false });
  let failed = 0;
  for (const outcome of outcomes) {
    const label =
      outcome.candidate.kind === 'orphan_worktree'
        ? outcome.candidate.worktreePath
        : `${outcome.candidate.projectName} agent ${outcome.candidate.agentId}`;
    if (outcome.ok) {
      success(`Cleaned ${label}`);
    } else {
      failed++;
      error(`${label}: ${outcome.error ?? 'failed'}`);
    }
  }

  return finishCommand(failed > 0 ? 1 : 0);
}

export async function handleRunsList(argv: {
  repo: string;
  stage?: string;
  limit: number;
  json?: boolean;
}): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  const runs = listRuns(repoPath, { stageId: argv.stage, limit: argv.limit });

  if (argv.json) {
    process.stdout.write(JSON.stringify({ runs }, null, 2) + '\n');
    return;
  }

  header('har env runs');
  if (runs.length === 0) {
    info('No runs found');
    return;
  }

  for (const run of runs) {
    const agent = run.agentId !== undefined ? ` agent-${run.agentId}` : '';
    info(`${run.startedAt}  ${run.stageId}${agent}  ${run.status}  (${run.trigger})`);
  }
}

export async function handleRunsGet(argv: {
  repo: string;
  runId: string;
  json?: boolean;
}): Promise<void> {
  const run = getRun(path.resolve(argv.repo), argv.runId);
  if (!run) {
    error(`Run not found: ${argv.runId}`);
    return finishCommand(1);
  }

  if (argv.json !== false) {
    process.stdout.write(JSON.stringify(run, null, 2) + '\n');
    return;
  }

  info(JSON.stringify(run, null, 2));
}

function printValidation(result: {
  pass: boolean;
  issues: { file: string; message: string; severity: string }[];
}): void {
  for (const issue of result.issues) {
    const prefix = issue.severity === 'error' ? '✗' : '⚠';
    warn(`  ${prefix} ${issue.file}: ${issue.message}`);
  }
  if (result.pass && result.issues.length === 0) {
    success('  All checks passed');
  }
}

function printDrift(drift: HarnessDriftResult): void {
  if (drift.ownedByUser.length > 0) {
    info(`  User-owned (ejected, never drift-checked): ${drift.ownedByUser.join(', ')}`);
  }
  if (drift.conflict.length > 0) {
    warn(`  Conflict (upstream updated AND user edited — merge): ${drift.conflict.join(', ')}`);
  }
  if (drift.upstreamUpdated.length > 0) {
    warn(`  Upstream template updates: ${drift.upstreamUpdated.join(', ')}`);
  }
  if (drift.merged.length > 0) {
    info(`  Upstream changes merge cleanly (maintain applies them): ${drift.merged.join(', ')}`);
  }
  if (drift.noMergeBase.length > 0) {
    info(
      `  No stored template base (finalized by an older HAR) — two-way diffs for: ${drift.noMergeBase.join(', ')}; --finalize records it`,
    );
  }
  if (drift.userAdapted.length > 0) {
    info(
      `  Adapted locally (current with upstream — finalize to bless): ${drift.userAdapted.join(', ')}`,
    );
  }
  if (drift.missing.length > 0) {
    warn(`  Missing from .har/: ${drift.missing.join(', ')}`);
  }
  const extras = partitionHarnessExtras(drift.extra);
  if (extras.stale.length > 0) {
    warn(`  Stale HAR scaffold files: ${extras.stale.join(', ')}`);
  }
  if (extras.projectOwned.length > 0) {
    info(
      `  Project-owned files (not part of the template — keep): ${extras.projectOwned.join(', ')}`,
    );
  }
  if (drift.missingPortVars.length > 0) {
    warn(
      `  Missing port documentation vars in harness.env: ${drift.missingPortVars.join(', ')}`,
    );
    warn('  See maintain/templates/harness.env in the maintenance bundle.');
  }
  if (drift.agentSlotMismatch) {
    warn(
      `  Agent slot limits disagree: stages.json ${drift.agentSlotMismatch.stages.min}–${drift.agentSlotMismatch.stages.max}, harness.env ${drift.agentSlotMismatch.env.min}–${drift.agentSlotMismatch.env.max}`,
    );
    warn('  Canonical source is .har/stages.json — har env maintain --finalize syncs harness.env.');
  }
  if (
    drift.conflict.length === 0 &&
    drift.upstreamUpdated.length === 0 &&
    drift.merged.length === 0 &&
    drift.missing.length === 0 &&
    extras.stale.length === 0 &&
    drift.missingPortVars.length === 0 &&
    !drift.agentSlotMismatch
  ) {
    // After a finalize every adaptation is the baseline (`unchanged`), so say
    // how many files are adapted rather than claim the stock templates (#588).
    const adapted = drift.files.filter((f) => f.differsFromTemplate).length;
    success(
      drift.userAdapted.length > 0
        ? '  No actionable drift (local adaptations are current with upstream)'
        : adapted > 0
          ? `  No actionable drift (${adapted} file${adapted === 1 ? '' : 's'} adapted locally, recorded at finalize)`
          : extras.projectOwned.length > 0
            ? '  No actionable drift (project-owned files are not stale)'
            : '  Harness matches bundled templates',
    );
  }
}

function printMaintainBundleSummary(report: MaintainBundleReport): void {
  const missing = report.actions.filter((a) => a.kind === 'missing').length;
  const upstream = report.actions.filter((a) => a.kind === 'upstream-updated').length;
  const conflicts = report.actions.filter((a) => a.kind === 'conflict').length;
  const pluginMissing = report.pluginActions.filter((a) => a.kind === 'missing').length;
  const pluginDrifted = report.pluginActions.filter((a) => a.kind === 'drift').length;
  const stale = report.stale.length;
  info(`Maintenance bundle: .har/maintain/`);
  info(
    `  Harness: ${missing} missing, ${upstream} upstream-updated, ${conflicts} conflict(s), ${report.adapted.length} adapted (no action), ${stale} stale`,
  );
  if (report.pluginDrift.length > 0) {
    info(
      `  Plugins (${report.pluginDrift.map((p) => p.pluginId).join(', ')}): ${pluginMissing} missing, ${pluginDrifted} drifted`,
    );
  }
  if (!report.validation.pass) {
    warn(`  Validation: ${report.validation.errors.length} error(s) — blocks --finalize`);
  }
}

/** Loud pre-1.0 → 1.0 migration report (#241). */
function printMigrationSummary(migration: MaintainMigrationInfo): void {
  divider();
  if (migration.applied) {
    const applied = migration.appliedResult;
    success(`Migration applied: ${migration.title}`);
    if (applied) {
      if (applied.written.length > 0) info(`  Rewritten: ${applied.written.join(', ')}`);
      if (applied.deleted.length > 0) info(`  Removed:   ${applied.deleted.join(', ')}`);
      info(`  Backups:   .har/migrate/backup/`);
    }
    info(`  Manifest stamped runtimeVersion=${migration.to}`);
    if (migration.plan.residue.length > 0) {
      warn(
        `  ${migration.plan.residue.length} adapted item(s) need lifting into config/stages/hooks/plugins — see .har/MIGRATE-PROMPT.md`,
      );
    }
  } else {
    warn(`PRE-1.0 HARNESS DETECTED — migration available: ${migration.title}`);
    warn('  Your vendored .har/*.sh scripts keep working for now (deprecated, compat window).');
    info(`  Plan:    .har/migrate/plan.json`);
    info(`  Prompt:  .har/MIGRATE-PROMPT.md (paste into your coding agent)`);
    info(`  Apply mechanical steps: har env maintain --migrate`);
  }
}

function printNextSteps(repoPath: string): void {
  console.error('');
  console.error('  Read:         .har/README.md');
  console.error('  Adapt:        paste clipboard / prompt above into your coding agent');
  console.error('  Prompt file:  .har/ADAPT-PROMPT.md');
  for (const note of harnessSetupNotes(repoPath)) warn(note);
  console.error('  Setup infra:  har env setup-infra      # when Docker infra is enabled');
  console.error('  Launch:       har env launch 1');
  console.error('  Verify:       har env verify 1 --full');
  console.error('  Maintain:     har env maintain');
  console.error('  MCP server:   har mcp');
  console.error('');
}
