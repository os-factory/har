import { z } from 'zod';

/**
 * How a slot got the checkout it runs in.
 *
 * - `worktree` — HAR created a session worktree for this launch and owns it.
 * - `root`     — HAR runs in the main checkout (`--no-worktree`).
 * - `external` — HAR runs inside a linked worktree that something else created
 *                (an external orchestrator, a hand-rolled `git worktree add`).
 *                HAR does **not** own it and must never remove it.
 */
export const HAR_SLOT_MODES = ['worktree', 'root', 'external'] as const;

export type HarSlotMode = (typeof HAR_SLOT_MODES)[number];

export const HAR_STAGE_KINDS = [
  'setup',
  'launch',
  'verify',
  'test',
  'inspect',
  'reset',
  'teardown',
  'custom',
] as const;

/** Absolute minimum agent slot id; per-repo max is configured in .har/stages.json and harness.env. */
export const HAR_AGENT_SLOT_MIN = 1;

/** Agent targets for scaffolded skills/commands (Claude Code, Cursor, Codex CLI). */
export const AgentSkillTargetSchema = z.enum(['claude', 'cursor', 'codex']);

export type AgentSkillTarget = z.infer<typeof AgentSkillTargetSchema>;

/** A skill/command file scaffolded outside .har/ (or globally for Codex), tracked for maintain. */
export const ScaffoldedAgentFileSchema = z.object({
  /** Repo-relative path, or '~/…' when scope is 'global'. */
  path: z.string(),
  agent: AgentSkillTargetSchema,
  skill: z.string(),
  checksum: z.string(),
  scope: z.enum(['repo', 'global']).default('repo'),
});

export type ScaffoldedAgentFile = z.infer<typeof ScaffoldedAgentFileSchema>;

/** Lightweight manifest — metadata only, not runtime behavior. */
export const HarnessManifestSchema = z.object({
  version: z.string(),
  /** Legacy field — ignored. Drift is file checksums vs bundled templates. */
  generatorVersion: z.string().optional(),
  outputDir: z.string().default('.har'),
  createdAt: z.string(),
  updatedAt: z.string(),
  stack: z
    .object({
      language: z.string().optional(),
      packageManager: z.string().optional(),
      database: z.string().optional(),
    })
    .optional(),
  adaptationSummary: z.string().optional(),
  profile: z.enum(['default', 'cli', 'ios']).optional(),
  /**
   * Harness runtime-contract version (#241) — the shape of the installed
   * `.har/` surface (thin shims + pure config = '1.0.0'). Absent on pre-1.0
   * harnesses; the migration registry (src/harness/migrations.ts) keys on it.
   * Not the CLI that wrote the harness — that is `cliVersion`.
   */
  runtimeVersion: z.string().optional(),
  /**
   * @osfactory/har version that last wrote this harness (#344).
   * Stamped by init / maintain / add-plugin / line add. Doctor compares it
   * to the running CLI and stops with an upgrade error when the CLI is older.
   */
  cliVersion: z.string().optional(),
  /** Shape this harness was migrated from ('pre-1.0'), stamped at migration (#241). */
  migratedFrom: z.string().optional(),
  migratedAt: z.string().optional(),
  /** `har env eject` (#239): the user owns the runtime scripts + .har/runtime/. */
  ejected: z.boolean().optional(),
  /** @osfactory/har version whose runtime was vendored at eject time. */
  ejectedVersion: z.string().optional(),
  fileChecksums: z.record(z.string(), z.string()).optional(),
  /**
   * Checksums of the composed bundled templates at last init/finalize —
   * baseline for the upstream-updated drift signal (#237). Keyed by installed
   * file name, same key space as fileChecksums.
   */
  templateChecksums: z.record(z.string(), z.string()).optional(),
  scaffoldedAgentFiles: z.array(ScaffoldedAgentFileSchema).optional(),
  /**
   * Agents whose "set up this agent / install HAR skills" question was
   * answered for this repository (onboarding's "Your agents" step, or `har
   * env maintain` asking about an agent installed since). An installed agent
   * in neither this list, `scaffoldedAgentFiles` nor the machine's left-out
   * agents is asked about by the next maintain.
   */
  agentsAnswered: z.array(AgentSkillTargetSchema).optional(),
});

export type HarnessManifest = z.infer<typeof HarnessManifestSchema>;

export const HarnessStageKindSchema = z.enum(HAR_STAGE_KINDS);

export type HarnessStageKind = z.infer<typeof HarnessStageKindSchema>;

export const HarnessArtifactKindSchema = z.enum([
  'file',
  'directory',
  'log',
  'report',
  'screenshot',
  'trace',
  'video',
  'url',
]);

export const HarnessArtifactSchema = z
  .object({
    id: z.string().optional(),
    path: z.string().min(1),
    kind: HarnessArtifactKindSchema.default('file'),
    description: z.string().optional(),
  })
  .passthrough();

export type HarnessArtifact = z.infer<typeof HarnessArtifactSchema>;

/**
 * How long a stage may run when neither the stage (`timeoutMs`) nor harness.env
 * (`HARNESS_STAGE_TIMEOUT_MS`) sets a limit: 30 minutes. Real verify stages run
 * for seconds to a few minutes (a full AFFiNE verify ~2 min, big Jest suites
 * several minutes), so this only ever stops a stage that hung. The packaged
 * verify runner (templates/runtime/verify-runner.mjs) carries the same value.
 */
export const DEFAULT_STAGE_TIMEOUT_MS = 30 * 60 * 1000;

/** Positive whole milliseconds — the stage time limit. */
export const StageTimeoutMsSchema = z.number().int().positive();

const HarnessStageIdSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'stage id must be stable and shell-friendly');

export const HarnessStageSchema = z
  .object({
    id: HarnessStageIdSchema,
    kind: HarnessStageKindSchema,
    description: z.string().optional(),
    script: z.string().min(1).optional(),
    command: z.string().min(1).optional(),
    cwd: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
    resultPath: z.string().optional(),
    artifacts: z.array(HarnessArtifactSchema).default([]),
    requiresAgentId: z.boolean().optional(),
    group: z.string().optional(),
    acceptsArgs: z.array(z.string()).optional(),
    /**
     * Verification tier: 'quick' stages run on every verify; 'full' stages
     * only on --full. Absent means 'full'. Only meaningful for stages listed
     * in verificationStages.
     */
    tier: z.enum(['quick', 'full']).optional(),
    /**
     * Time limit for one run of this stage, in milliseconds. Past it HAR kills
     * the stage's whole process tree and records the stage as failed with
     * reason `timeout`. Absent: HARNESS_STAGE_TIMEOUT_MS, else
     * DEFAULT_STAGE_TIMEOUT_MS.
     */
    timeoutMs: StageTimeoutMsSchema.optional(),
    /**
     * `false`: the stage reads input outside the repository's files (a
     * ticket, a server's analysis, a remote service), so an earlier pass on
     * the same tree proves nothing about now. A line gate that needs this
     * stage always runs instead of reusing an earlier pass. Absent means true.
     */
    reuse: z.boolean().optional(),
  })
  .passthrough();

export type HarnessStage = z.infer<typeof HarnessStageSchema>;

export const HarnessAgentSlotsSchema = z
  .object({
    min: z.number().int().min(HAR_AGENT_SLOT_MIN).default(HAR_AGENT_SLOT_MIN),
    max: z.number().int().min(HAR_AGENT_SLOT_MIN),
  })
  .refine((slots) => slots.max >= slots.min, {
    message: 'agentSlots.max must be >= agentSlots.min',
  });

/** Commit-gate configuration: whether unverified change batches may be committed. */
export const CommitGateConfigSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(['block', 'warn']).default('block'),
  /** 'worktrees' enforces mode only in har agent worktrees and warns elsewhere. */
  scope: z.enum(['worktrees', 'all']).default('worktrees'),
  /**
   * Who recorded the user's answer to the commit-gate question (off / warn /
   * block). Present once someone chose: `har env maintain` then never changes
   * the gate again unless a flag asks it to. Absent on a harness nobody asked.
   */
  recordedBy: z.enum(['onboard', 'maintain']).optional(),
});

export type CommitGateConfig = z.infer<typeof CommitGateConfigSchema>;

/**
 * How CI checks the required lines (BE-3860). `rerun`, the default and for now
 * the only value: CI runs them (`har env verify --full`, `har pipeline gate`) and never takes a pass
 * recorded earlier for the tree. Checking their proofs instead comes later.
 */
export const CiConfigSchema = z.object({
  lines: z.enum(['rerun']).default('rerun'),
  /**
   * `har pipeline gate` in CI with no required line to check (a repo still on
   * `verificationStages`, or nothing required): `true` fails it; `false`, the
   * default, warns and passes.
   */
  requireLines: z.boolean().default(false),
});

export type CiConfig = z.infer<typeof CiConfigSchema>;

/** User-level defaults applied when init/maintain flags are omitted. */
export const OnboardingPreferencesSchema = z.object({
  version: z.literal(1).default(1),
  cursorRule: z.enum(['auto', 'on', 'off']).default('auto'),
  agentSkills: z.union([z.literal('auto'), z.array(AgentSkillTargetSchema)]).default('auto'),
  commitGate: z
    .object({
      install: z.enum(['prompt', 'always', 'never']).default('prompt'),
      mode: z.enum(['block', 'warn']).default('block'),
      scope: z.enum(['worktrees', 'all']).default('worktrees'),
    })
    .prefault({}),
  /** Personal session-worktree setting: all repos, and per main-checkout path. */
  worktree: z
    .object({
      default: z.enum(['on', 'off']).optional(),
      repos: z.record(z.string(), z.enum(['on', 'off'])).default({}),
    })
    .prefault({}),
  updatedAt: z.string().optional(),
});

/** Effective session-worktree setting and what decided it (highest precedence first). */
export const WORKTREE_MODE_SOURCES = [
  'flag',
  'env',
  'repo-preference',
  'global-preference',
  'harness-env',
  'default',
] as const;

export const WorktreeModeSchema = z.object({
  enabled: z.boolean(),
  source: z.enum(WORKTREE_MODE_SOURCES),
});

export type WorktreeMode = z.infer<typeof WorktreeModeSchema>;

export type OnboardingPreferences = z.infer<typeof OnboardingPreferencesSchema>;

export const HarnessStageRegistrySchema = z
  .object({
    version: z.string().default('1'),
    artifactsDir: z.string().default('artifacts'),
    logsDir: z.string().default('logs'),
    agentSlots: HarnessAgentSlotsSchema.optional(),
    verificationStages: z.array(z.string()).optional(),
    stages: z.array(HarnessStageSchema).default([]),
    commitGate: CommitGateConfigSchema.optional(),
    ci: CiConfigSchema.optional(),
  })
  .passthrough();

export type HarnessStageRegistry = z.infer<typeof HarnessStageRegistrySchema>;

/**
 * Gitignored stage overlay (`.har/local/stages.json`) for personal factory
 * lines. Strict: it may hold `stages` only — never `verificationStages` or
 * any other registry setting — so it can never change the verify plan.
 */
export const HarnessStageOverlaySchema = z
  .object({
    version: z.string().default('1'),
    stages: z.array(HarnessStageSchema).default([]),
  })
  .strict();

export type HarnessStageOverlay = z.infer<typeof HarnessStageOverlaySchema>;

/** Why a stage failed when it is not just its exit code. */
export const STAGE_FAILURE_REASONS = ['timeout'] as const;
export const StageFailureReasonSchema = z.enum(STAGE_FAILURE_REASONS);
export type StageFailureReason = z.infer<typeof StageFailureReasonSchema>;

export const HarnessVerificationStepSchema = z.object({
  name: z.string(),
  pass: z.boolean(),
  ms: z.number().optional(),
  output: z.string().optional(),
  /** Set when the step did not fail on its own exit code (e.g. it timed out). */
  reason: StageFailureReasonSchema.optional(),
});

export type HarnessVerificationStep = z.infer<typeof HarnessVerificationStepSchema>;

export const ShellRunOutputSchema = z.object({
  code: z.number(),
  stdout: z.string(),
  stderr: z.string(),
});

export type ShellRunOutput = z.infer<typeof ShellRunOutputSchema>;

export const HarnessVerificationResultSchema = z.object({
  status: z.enum(['pass', 'fail']),
  agent_id: z.number().int().min(HAR_AGENT_SLOT_MIN),
  total_ms: z.number().optional(),
  coverage: z.number().min(0).max(100).optional(),
  stages: z.array(HarnessVerificationStepSchema),
});

export type HarnessVerificationResult = z.infer<typeof HarnessVerificationResultSchema>;

export const HarnessStageRunStatusSchema = z.enum([
  'pass',
  'fail',
  'error',
  'skipped',
  'unknown',
]);

export type HarnessStageRunStatus = z.infer<typeof HarnessStageRunStatusSchema>;

export const HarnessStageLogSchema = z
  .object({
    stream: z.enum(['stdout', 'stderr', 'combined']).optional(),
    path: z.string().optional(),
    content: z.string().optional(),
  })
  .passthrough();

export const HarnessStageUrlSchema = z
  .object({
    label: z.string().optional(),
    url: z.string().url(),
  })
  .passthrough();

export const HarnessStageRunResultSchema = z
  .object({
    status: HarnessStageRunStatusSchema,
    stageId: z.string().optional(),
    kind: HarnessStageKindSchema.optional(),
    command: z.string().optional(),
    code: z.number().int().optional(),
    durationMs: z.number().nonnegative().optional(),
    startedAt: z.string().optional(),
    finishedAt: z.string().optional(),
    logs: z.array(HarnessStageLogSchema).default([]),
    artifacts: z.array(HarnessArtifactSchema).default([]),
    urls: z.array(HarnessStageUrlSchema).default([]),
    error: z.string().optional(),
    /** Set when the stage did not fail on its own exit code (e.g. it timed out). */
    reason: StageFailureReasonSchema.optional(),
    data: z.unknown().optional(),
  })
  .passthrough();

export type HarnessStageRunResult = z.infer<typeof HarnessStageRunResultSchema>;

export const StageKindSchema = HarnessStageKindSchema;
export type StageKind = HarnessStageKind;
export const StageRegistrySchema = HarnessStageRegistrySchema;
export type StageRegistry = HarnessStageRegistry;
export const StageStepResultSchema = HarnessVerificationStepSchema;
export type StageStepResult = HarnessVerificationStep;
export const VerificationResultSchema = HarnessVerificationResultSchema;
export type VerificationResult = HarnessVerificationResult;
export const StageResultSchema = HarnessStageRunResultSchema;
export type StageResult = HarnessStageRunResult;

export const RunRecordTriggerSchema = z.enum(['cli', 'mcp', 'script']);

export const WorkUnitIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:/#@-]*$/,
    'work unit id must start with an alphanumeric character and contain only stable identifier characters',
  );

export const WorkAttemptIdSchema = z.guid();

/** Secondary external link (PR, mirrored issue, alternate tracker). Append-only on the work unit. */
export const WorkUnitRelatedLinkSchema = z.object({
  source: z.string().min(1).max(64),
  url: z.string().url(),
  label: z.string().min(1).max(128).optional(),
});

export type WorkUnitRelatedLink = z.infer<typeof WorkUnitRelatedLinkSchema>;

export const WorkUnitMetadataSchema = z.object({
  workUnitId: WorkUnitIdSchema,
  source: z.string().min(1).max(64).optional(),
  sourceUrl: z.string().url().optional(),
  title: z.string().min(1).max(256).optional(),
  parentWorkUnitId: WorkUnitIdSchema.optional(),
  relatedLinks: z.array(WorkUnitRelatedLinkSchema).optional(),
});

export type WorkUnitMetadata = z.infer<typeof WorkUnitMetadataSchema>;

export const WorkUnitOutcomeSchema = z
  .object({
    decision: z.enum(['completed', 'abandoned']),
    decidedAt: z.string(),
    attemptId: WorkAttemptIdSchema.optional(),
    validationId: z.guid().optional(),
    treeHash: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
    reason: z.string().max(2000).optional(),
  })
  .superRefine((outcome, ctx) => {
    if (
      outcome.decision === 'completed' &&
      (!outcome.attemptId || !outcome.validationId || !outcome.treeHash)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'completed work must reference an attempt and exact-tree validation',
      });
    }
  });

export type WorkUnitOutcome = z.infer<typeof WorkUnitOutcomeSchema>;

/** Durable intent and explicit business outcome. Execution state is derived from evidence. */
export const WorkUnitRecordSchema = WorkUnitMetadataSchema.extend({
  version: z.number().int().default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  outcome: WorkUnitOutcomeSchema.optional(),
  /** Outcomes cleared by a later `launch --work-id` on the same unit (#352), oldest first. */
  previousOutcomes: z.array(WorkUnitOutcomeSchema).optional(),
  /** A session-source unit only: the units linked under it, in link order (its title names them). */
  childWorkUnitIds: z.array(WorkUnitIdSchema).optional(),
}).passthrough();

export type WorkUnitRecord = z.infer<typeof WorkUnitRecordSchema>;

/**
 * `source` of a work unit HAR generates for an agent session that orchestrates
 * slots (ADR 0004 section 2a). Its id is `session-` + the first 16 hex chars of
 * sha256(`<agentTool>:<sessionId>`).
 */
export const WORK_UNIT_SOURCE_SESSION = 'session';

/** Whether usage of the launching agent session can be recorded, as seen at launch. */
export const ATTEMPT_TELEMETRY_STATES = ['enabled', 'disabled', 'unknown'] as const;
export const AttemptTelemetrySchema = z.enum(ATTEMPT_TELEMETRY_STATES);
export type AttemptTelemetry = z.infer<typeof AttemptTelemetrySchema>;

/** The agent session that ran a launch. */
export const AttemptLaunchedBySchema = z.object({
  agentTool: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  sessionId: z.string().min(1).max(256),
});
export type AttemptLaunchedBy = z.infer<typeof AttemptLaunchedBySchema>;

/** Immutable identity for one launch/session attempt of a work unit. */
export const WorkAttemptRecordSchema = z
  .object({
    version: z.number().int().default(1),
    attemptId: WorkAttemptIdSchema,
    workUnitId: WorkUnitIdSchema,
    /** `null` for an automatic attempt (an orchestrating agent session), which has no slot. */
    agentId: z.number().int().min(HAR_AGENT_SLOT_MIN).nullable(),
    sessionKey: z.string().min(1).optional(),
    workDir: z.string().optional(),
    worktreePath: z.string().optional(),
    branch: z.string().optional(),
    baseCommit: z.string().optional(),
    createdAt: z.string(),
    /**
     * Set when the work was bound to an already-running slot (`har env
     * work-bind`) instead of at launch. `createdAt` is then the start of the
     * window the attempt owns: the slot's launch for a first binding, the bind
     * time when it replaces another attempt.
     */
    boundAt: z.string().optional(),
    /** Attempt this one replaced on the same slot occupancy (rebinding to another unit). */
    previousAttemptId: WorkAttemptIdSchema.optional(),
    /**
     * Occupancy key the slot carried before this binding (#316) — the branch key
     * of an unbound launch, or the replaced attempt's key — so evidence recorded
     * under it can be traced to this attempt.
     */
    previousOccupancyKey: z.string().optional(),
    /** The agent session that ran the launch; `null` when none was detected. Absent on older records. */
    launchedBy: AttemptLaunchedBySchema.nullable().optional(),
    /**
     * Whether that session's usage can be recorded: `enabled` when otel-hook is
     * registered for its agent tool (and HAR telemetry is on), `disabled` when
     * not, `unknown` when no session was detected.
     */
    telemetry: AttemptTelemetrySchema.optional(),
    /**
     * When the attempt ended (teardown, complete, or rebinding the slot to
     * another work unit). Written after the attempt's session segments are
     * closed (ADR 0004 section 2); a segment of an ended attempt counts as
     * closed for every reader.
     */
    endedAt: z.string().optional(),
  })
  .passthrough();

export type WorkAttemptRecord = z.infer<typeof WorkAttemptRecordSchema>;

/**
 * Factory-line context a stage ran under — set only when `har pipeline gate` runs
 * it, so a gate's stage runs can be told apart from runs of the same stage
 * outside the line. `gateRunId` joins the run to its `LineGateRun` record.
 */
export const RunLineContextSchema = z.object({
  lineId: z.string().min(1),
  stationId: z.string().min(1),
  gateRunId: z.guid(),
});

export type RunLineContext = z.infer<typeof RunLineContextSchema>;

export const RunRecordSchema = z
  .object({
    runId: z.guid(),
    repoPath: z.string(),
    stageId: z.string(),
    kind: HarnessStageKindSchema.optional(),
    agentId: z.number().int().optional(),
    status: HarnessStageRunStatusSchema,
    startedAt: z.string(),
    finishedAt: z.string().optional(),
    durationMs: z.number().nonnegative().optional(),
    result: HarnessStageRunResultSchema.optional(),
    trigger: RunRecordTriggerSchema.default('cli'),
    relativePath: z.string().optional(),
    command: z.string().optional(),
    workDir: z.string().optional(),
    harnessRoot: z.string().optional(),
    workUnitId: WorkUnitIdSchema.optional(),
    attemptId: WorkAttemptIdSchema.optional(),
    line: RunLineContextSchema.optional(),
  })
  .passthrough();

export type RunRecord = z.infer<typeof RunRecordSchema>;

/**
 * One slot session, persisted at .har/slots/agent-<id>.json by launch.sh.
 * Source of truth for where a slot's code lives — worktree paths carry a
 * random per-session suffix and cannot be derived from the agent id alone.
 */
export const SlotRegistryEntrySchema = z
  .object({
    version: z.number().int().default(1),
    agentId: z.number().int().min(HAR_AGENT_SLOT_MIN),
    projectName: z.string(),
    mode: z.enum(HAR_SLOT_MODES),
    /** Where edits/builds happen: worktree + monorepo prefix, or the repo root. */
    workDir: z.string(),
    /**
     * Git checkout root of the worktree the session runs in.
     * Absent in root mode; in external mode this is the externally-owned
     * checkout, which teardown must not remove.
     */
    worktreePath: z.string().optional(),
    /** Session branch: <base-branch>-<sha4>-har-agent-<id>-<rand4>. */
    branch: z.string().optional(),
    /** Branch the session was launched from (e.g. main). */
    baseBranch: z.string().optional(),
    /** HEAD sha at launch time. */
    baseCommit: z.string().optional(),
    /** Random per-session chars; a short base-commit tag in root/external mode. */
    suffix: z.string().optional(),
    createdAt: z.string(),
    ports: z.record(z.string(), z.number()).optional(),
    previewUrls: z.record(z.string(), z.string()).optional(),
    workUnitId: WorkUnitIdSchema.optional(),
    attemptId: WorkAttemptIdSchema.optional(),
    status: z.enum(['starting', 'active', 'failed', 'completed']).default('active'),
    lastError: z.string().optional(),
  })
  .passthrough();

export type SlotRegistryEntry = z.infer<typeof SlotRegistryEntrySchema>;

/** Structured slot status for Mission Control and `har env status --json`. */
export const AgentSlotHarnessUsageSchema = z.enum([
  'mcp',
  'cli',
  'script',
  'none',
  'bypass_warning',
]);

export type AgentSlotHarnessUsage = z.infer<typeof AgentSlotHarnessUsageSchema>;

/** One actionable launch blocker from preflight / readiness inspection. */
export const PreflightBlockerSchema = z.object({
  code: z.string(),
  message: z.string(),
  remediation: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export type PreflightBlocker = z.infer<typeof PreflightBlockerSchema>;

/** Readiness verdict for a slot — observability in status, hard gate before launch. */
export const SlotReadinessSchema = z.object({
  canLaunch: z.boolean(),
  verdict: z.enum(['ready', 'blocked']),
  blockers: z.array(PreflightBlockerSchema),
  remediations: z.array(z.string()),
  ports: z.record(z.string(), z.number()).optional(),
  allocatedPorts: z.boolean().optional(),
  /** A warning already states why this port was chosen — suppresses the generic note. */
  portChoiceExplained: z.boolean().optional(),
  /** Non-blocking notices (e.g. har control up holds the default port but an alternate was picked). */
  warnings: z.array(z.string()).optional(),
});

export type SlotReadiness = z.infer<typeof SlotReadinessSchema>;

export const AgentSlotStatusSchema = z.object({
  agentId: z.number().int().min(HAR_AGENT_SLOT_MIN),
  active: z.boolean(),
  workDir: z.string().optional(),
  worktreePath: z.string().optional(),
  branch: z.string().optional(),
  previewUrls: z.record(z.string(), z.string()).optional(),
  harnessUsage: AgentSlotHarnessUsageSchema,
  lastRunId: z.guid().optional(),
  lastRunAt: z.string().optional(),
  lastVerifyStatus: HarnessStageRunStatusSchema.optional(),
  lastBuildPass: z.boolean().optional(),
  /** The stage run in progress on the slot; `step`/`done`/`total` once a verify is running stages. */
  running: z
    .object({
      stageId: z.string(),
      startedAt: z.string(),
      step: z.string().optional(),
      done: z.number().int().optional(),
      total: z.number().int().optional(),
    })
    .optional(),
  mode: z.enum(HAR_SLOT_MODES).optional(),
  suffix: z.string().optional(),
  baseBranch: z.string().optional(),
  baseCommit: z.string().optional(),
  sessionCreatedAt: z.string().optional(),
  /** Derived from first captured user prompt (OTEL hooks); not set at launch. */
  purpose: z.string().optional(),
  workUnitId: WorkUnitIdSchema.optional(),
  attemptId: WorkAttemptIdSchema.optional(),
  sessionStatus: z.enum(['starting', 'active', 'failed', 'completed']).optional(),
  lastError: z.string().optional(),
  /** Set when a failed/starting session can be resumed with --resume instead of a fresh launch. */
  resumeHint: z.string().optional(),
  /** Worktree checked out to no branch (legacy failure mode; should not happen with sessions). */
  detachedHead: z.boolean().optional(),
  /** Worktree has uncommitted changes. */
  dirty: z.boolean().optional(),
  /** Session commits on top of baseCommit. */
  ahead: z.number().int().optional(),
  /** Main checkout has commits the session base doesn't (worktree serves stale code). */
  behind: z.number().int().optional(),
  stale: z.boolean().optional(),
  /** Persisted host ports from the slot registry (when dynamically allocated). */
  ports: z.record(z.string(), z.number()).optional(),
  /** PM2 namespace mismatch — foreign or legacy processes for this slot id. */
  pm2Issue: z.enum(['foreign_pm2', 'registry_missing', 'project_mismatch']).optional(),
  /** Launch readiness slice — same core as `har env preflight`. */
  readiness: SlotReadinessSchema.optional(),
});

export type AgentSlotStatus = z.infer<typeof AgentSlotStatusSchema>;

export const EnvironmentStatusSchema = z.object({
  repoPath: z.string(),
  harnessRoot: z.string(),
  gitRemote: z.string().optional(),
  profile: z.enum(['default', 'cli', 'ios']).optional(),
  /** What a new launch would do; a running slot reports its own `mode`. */
  worktreeMode: WorktreeModeSchema.optional(),
  slots: z.array(AgentSlotStatusSchema),
  generatedAt: z.string(),
});

export type EnvironmentStatus = z.infer<typeof EnvironmentStatusSchema>;

export const RegisterRepoInputSchema = z.object({
  path: z.string().min(1),
  gitRemote: z.string().optional(),
  manifest: HarnessManifestSchema.optional(),
  stagesRegistry: HarnessStageRegistrySchema.optional(),
  /** Clear a prior unregister blocklist entry and re-register. */
  force: z.boolean().optional(),
});

export type RegisterRepoInput = z.infer<typeof RegisterRepoInputSchema>;

export const UnregisterRepoInputSchema = z.object({
  /** When true, attempt to remove session worktrees on disk (host paths). */
  deleteWorktrees: z.boolean().optional().default(false),
});

export type UnregisterRepoInput = z.infer<typeof UnregisterRepoInputSchema>;

export const UnregisterWorktreeResultSchema = z.object({
  path: z.string(),
  agentId: z.number().optional(),
  deleted: z.boolean(),
  error: z.string().optional(),
});

export type UnregisterWorktreeResult = z.infer<typeof UnregisterWorktreeResultSchema>;

export const UnregisterRepoResultSchema = z.object({
  ok: z.literal(true),
  id: z.string(),
  path: z.string(),
  deleteWorktrees: z.boolean(),
  worktrees: z.array(UnregisterWorktreeResultSchema),
});

export type UnregisterRepoResult = z.infer<typeof UnregisterRepoResultSchema>;

/** Wipe all Mission Control data. Requires confirm === "RESET". */
export const ResetMissionControlInputSchema = z.object({
  confirm: z.literal('RESET'),
  /**
   * When true, delete `.har/{runs,validations,state,slots}` under each registered
   * repository path (best-effort; Docker often cannot see host paths).
   */
  scrubLocalHarness: z.boolean().optional().default(true),
});

export type ResetMissionControlInput = z.infer<typeof ResetMissionControlInputSchema>;

export const HarnessScrubResultSchema = z.object({
  path: z.string(),
  directory: z.string(),
  deleted: z.boolean(),
  error: z.string().optional(),
});

export type HarnessScrubResult = z.infer<typeof HarnessScrubResultSchema>;

export const ResetMissionControlResultSchema = z.object({
  ok: z.literal(true),
  repositoriesDeleted: z.number().int().nonnegative(),
  unregisteredCleared: z.number().int().nonnegative(),
  scrubLocalHarness: z.boolean(),
  scrubbed: z.array(HarnessScrubResultSchema),
  repoPaths: z.array(z.string()),
});

export type ResetMissionControlResult = z.infer<typeof ResetMissionControlResultSchema>;

/** Bulk-delete session worktrees recorded in Mission Control. */
export const DeleteWorktreesInputSchema = z.object({
  worktrees: z
    .array(
      z.object({
        repoId: z.string().min(1),
        slotId: z.number().int().positive(),
      }),
    )
    .min(1),
  /**
   * When true (default), also drop Mission Control slot rows when the path is
   * already missing on disk (stale dashboard entries).
   */
  clearMissing: z.boolean().optional().default(true),
});

export type DeleteWorktreesInput = z.infer<typeof DeleteWorktreesInputSchema>;

export const DeleteWorktreeResultSchema = z.object({
  repoId: z.string(),
  slotId: z.number(),
  path: z.string(),
  deleted: z.boolean(),
  clearedFromDashboard: z.boolean(),
  error: z.string().optional(),
});

export type DeleteWorktreeResult = z.infer<typeof DeleteWorktreeResultSchema>;

export const DeleteWorktreesResultSchema = z.object({
  ok: z.literal(true),
  results: z.array(DeleteWorktreeResultSchema),
});

export type DeleteWorktreesResult = z.infer<typeof DeleteWorktreesResultSchema>;

export const SyncRunsInputSchema = z.object({
  runs: z.array(RunRecordSchema),
});

export type SyncRunsInput = z.infer<typeof SyncRunsInputSchema>;

export const SyncSlotsInputSchema = z.object({
  slots: z.array(AgentSlotStatusSchema),
  generatedAt: z.string(),
});

export type SyncSlotsInput = z.infer<typeof SyncSlotsInputSchema>;

export const SyncWorkUnitsInputSchema = z.object({
  workUnits: z.array(WorkUnitRecordSchema),
  attempts: z.array(WorkAttemptRecordSchema),
});

export type SyncWorkUnitsInput = z.infer<typeof SyncWorkUnitsInputSchema>;

/** Git name-status letters (rename/copy carry oldPath). */
export const ChangedFileStatusSchema = z.enum(['A', 'M', 'D', 'R', 'C', 'T', 'U']);

export type ChangedFileStatus = z.infer<typeof ChangedFileStatusSchema>;

export const ChangedFileSchema = z.object({
  path: z.string(),
  status: ChangedFileStatusSchema,
  oldPath: z.string().optional(),
});

export type ChangedFile = z.infer<typeof ChangedFileSchema>;

/**
 * One validation per change batch, keyed by the git tree hash of the exact
 * code state a verification ran against.
 */
/**
 * An agent session that worked on a factory run (ADR 0004 section 4): its
 * segments for the run's attempt overlap the run window (attempt start to the
 * run's finish). `to` is `null` while the segment was still open at verify.
 */
export const FactoryRunSessionRefSchema = z.object({
  agentTool: z.string().min(1),
  sessionId: z.string().min(1),
  from: z.string(),
  to: z.string().nullable(),
  /** True for the session that ran a verify of this tree. */
  ranVerify: z.boolean(),
});

export type FactoryRunSessionRef = z.infer<typeof FactoryRunSessionRefSchema>;

/** A file of stage evidence (ADR 0005 section 4), named relative to `.har/<artifactsDir>/`. */
export const StageEvidenceFileSchema = z.object({
  name: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().nonnegative(),
  mediaType: z.string().min(1),
});

export type StageEvidenceFile = z.infer<typeof StageEvidenceFileSchema>;

/**
 * One stage of a factory run, as the ingest v2 `StageResult` record carries it.
 * `artifacts` lists the stage log first (when one was kept), then the files the
 * stage wrote under `.har/<artifactsDir>/`.
 */
export const FactoryRunStageResultSchema = z.object({
  stageId: z.string().min(1),
  status: z.enum(['passed', 'failed', 'error', 'skipped']),
  addedBy: z.enum(['policy', 'agent']),
  kind: z.string().optional(),
  durationMs: z.number().int().nonnegative().nullable(),
  /** sha256 of the stage log as kept (the last 1 MiB), `null` when no log was kept. */
  logDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  artifacts: z.array(StageEvidenceFileSchema).default([]),
});

export type FactoryRunStageResult = z.infer<typeof FactoryRunStageResultSchema>;

/**
 * The validation record of a tree: the latest verify of that tree. Its
 * `validationId` is that verify's factory run id, minted for every verify, so
 * an earlier verify of the same tree stays its own factory run.
 */
export const ValidationRecordSchema = z
  .object({
    validationId: z.guid(),
    treeHash: z.string().regex(/^[0-9a-f]{40,64}$/),
    headSha: z.string().optional(),
    branch: z.string().optional(),
    workDir: z.string(),
    harnessRoot: z.string(),
    agentId: z.number().int().optional(),
    /**
     * The slot's attempt when the verify ran in a slot that has one (with or
     * without a work unit). Absent outside a slot and in older records.
     */
    attemptId: z.string().min(1).optional(),
    status: z.enum(['pass', 'fail']),
    full: z.boolean().default(false),
    runId: z.guid().optional(),
    changedFiles: z.array(ChangedFileSchema).default([]),
    createdAt: z.string(),
    updatedAt: z.string(),
    commitSha: z.string().optional(),
    committedAt: z.string().optional(),
    /**
     * Statement digest (`sha256:<hex>`) of the Factory Commits attestation
     * `git factory attest` produced for this validation, when the repo opted in
     * (HAR_FACTORY_PROOF). The entry itself sits next to the record as
     * `<treeHash>.attestation.json`.
     */
    attestationDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
    /**
     * Agent sessions that worked on this factory run (ADR 0004 section 4).
     * Carried over, never replaced, when the same tree is verified again, so
     * the latest run of a tree lists the sessions of its earlier runs too.
     */
    sessions: z.array(FactoryRunSessionRefSchema).optional(),
    /** Verification pipeline and station the verify ran under (`har env verify --pipeline --station`); null otherwise. */
    factoryLine: z.string().nullable().optional(),
    station: z.string().nullable().optional(),
    /** Start and finish of the latest verify of this tree (the run window ends at `finishedAt`). */
    startedAt: z.string().optional(),
    finishedAt: z.string().optional(),
    /** Per-stage results and evidence digests of the latest verify of this tree (ADR 0005 section 4). */
    stageResults: z.array(FactoryRunStageResultSchema).optional(),
  })
  .passthrough();

export type ValidationRecord = z.infer<typeof ValidationRecordSchema>;

export const SyncValidationsInputSchema = z.object({
  validations: z.array(ValidationRecordSchema),
});

export type SyncValidationsInput = z.infer<typeof SyncValidationsInputSchema>;

/** Many-to-many proof link: one exact-tree validation may prove multiple work attempts. */
export const ValidationBindingRecordSchema = z.object({
  bindingId: z.guid(),
  workUnitId: WorkUnitIdSchema,
  attemptId: WorkAttemptIdSchema,
  validationId: z.guid(),
  treeHash: z.string().regex(/^[0-9a-f]{40,64}$/),
  createdAt: z.string(),
});

export type ValidationBindingRecord = z.infer<typeof ValidationBindingRecordSchema>;

export const SyncValidationBindingsInputSchema = z.object({
  bindings: z.array(ValidationBindingRecordSchema),
});

export type SyncValidationBindingsInput = z.infer<typeof SyncValidationBindingsInputSchema>;

/**
 * Many-to-many proof link: one exact-tree validation may appear at multiple
 * history locations (rebase, cherry-pick, a second commit with the same tree).
 */
export const ValidationCommitBindingSchema = z.object({
  bindingId: z.guid(),
  validationId: z.guid(),
  treeHash: z.string().regex(/^[0-9a-f]{40,64}$/),
  commitSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  parents: z.array(z.string().regex(/^[0-9a-f]{40,64}$/)).default([]),
  refs: z.array(z.string()).default([]),
  message: z.string().optional(),
  runId: z.guid().optional(),
  createdAt: z.string(),
});

export type ValidationCommitBinding = z.infer<typeof ValidationCommitBindingSchema>;

export const SyncValidationCommitBindingsInputSchema = z.object({
  bindings: z.array(ValidationCommitBindingSchema),
});

export type SyncValidationCommitBindingsInput = z.infer<
  typeof SyncValidationCommitBindingsInputSchema
>;

export const AgentToolSchema = z.enum(['claude_code', 'codex', 'cursor']);
export type AgentTool = z.infer<typeof AgentToolSchema>;

export const UsageSourceSchema = z.enum(['otel', 'harvest']);
export type UsageSource = z.infer<typeof UsageSourceSchema>;

/** Durable origin of an immutable agent trajectory fact. */
export const AgentTrajectorySourceSchema = z.enum(['otel', 'harvest', 'har']);
export type AgentTrajectorySource = z.infer<typeof AgentTrajectorySourceSchema>;

/** How much of the original content is present in payload. */
export const AgentTrajectoryContentDisclosureSchema = z.enum([
  'full',
  'redacted',
  'masked',
  'truncated',
  'withheld',
  'metadata_only',
]);
export type AgentTrajectoryContentDisclosure = z.infer<
  typeof AgentTrajectoryContentDisclosureSchema
>;

/**
 * Version 1 of the canonical, append-only agent trajectory fact.
 *
 * `sourceEventId` identifies the producer event while `contentKey` identifies
 * one content fact within it. Multiple facts may therefore share an event id
 * and sequence without overwriting each other.
 *
 * Ordering is deterministic: `sequence`, then occurrence `timestamp`, then
 * `source`, `sourceEventId`, `contentKey`, and the storage row id. Duplicate
 * OTLP/harvest delivery is idempotent on `(source, sourceEventId, contentKey)`.
 * Late or out-of-order facts keep their producer sequence; clients merge by
 * that order rather than ingestion time. Partial content is represented by
 * `contentDisclosure` (`truncated` / `redacted` / `withheld` / `metadata_only`)
 * instead of guessed bodies.
 */
export const AgentTrajectoryRecordV1Schema = z
  .object({
    version: z.literal(1),
    source: AgentTrajectorySourceSchema,
    sourceEventId: z.string().min(1),
    contentKey: z.string().min(1),
    sessionKey: z.string().min(1),
    /** Slot the record happened in, or 0 (`MAIN_CHECKOUT_AGENT_ID`) for the main checkout (ADR 0003). */
    agentId: z.number().int().nonnegative(),
    agentTool: AgentToolSchema,
    eventType: z.string().min(1),
    sequence: z.number().int().nonnegative(),
    timestamp: z.string(),
    payload: z.record(z.string(), z.unknown()),
    contentKind: z.string().min(1),
    contentDisclosure: AgentTrajectoryContentDisclosureSchema,
    contentLabel: z.string().optional(),
    traceId: z.string().optional(),
    spanId: z.string().optional(),
    parentSpanId: z.string().optional(),
    generationId: z.string().optional(),
    toolCallId: z.string().optional(),
    correlationId: z.string().optional(),
    workUnitId: WorkUnitIdSchema.optional(),
    attemptId: WorkAttemptIdSchema.optional(),
    /** One occupancy of a slot (#316) — records are scoped to it, not to slot id. */
    occupancyKey: z.string().min(1).optional(),
  })
  .passthrough();

export const AgentTrajectoryRecordSchema = AgentTrajectoryRecordV1Schema;
export type AgentTrajectoryRecordV1 = z.infer<typeof AgentTrajectoryRecordV1Schema>;
export type AgentTrajectoryRecord = AgentTrajectoryRecordV1;

/** Generation of the usage-harvest algorithm; a newer one supersedes an older. */
export const USAGE_HARVEST_VERSION = 2;

/** Harvested before the algorithm was versioned, so the totals read high. */
export const PRE_DEDUPE_HARVEST_VERSION = 0;

/** Per-session agent token/cost aggregates for Mission Control. */
export const AgentSessionUsageSchema = z.object({
  sessionKey: z.string().min(1),
  /**
   * The provider's session id (Claude `session.id`, Codex conversation id) on
   * a row Mission Control attributed (ADR 0003). har-portal replaces all of a
   * provider session's rows with those one sync carries.
   */
  providerSessionId: z.string().min(1).optional(),
  agentId: z.number().int().min(HAR_AGENT_SLOT_MIN),
  agentTool: AgentToolSchema,
  userEmail: z.string().email().optional(),
  workDir: z.string().optional(),
  branch: z.string().optional(),
  suffix: z.string().optional(),
  workUnitId: WorkUnitIdSchema.optional(),
  attemptId: WorkAttemptIdSchema.optional(),
  /** One occupancy of a slot (#316) — usage is scoped to it, not to slot id. */
  occupancyKey: z.string().min(1).optional(),
  tokensInput: z.number().nonnegative().default(0),
  tokensOutput: z.number().nonnegative().default(0),
  tokensCacheRead: z.number().nonnegative().default(0),
  tokensCacheCreation: z.number().nonnegative().default(0),
  tokensTotal: z.number().nonnegative().default(0),
  costUsd: z.number().nonnegative().nullable().optional(),
  modelBreakdown: z.record(z.string(), z.unknown()).optional(),
  sources: z.array(UsageSourceSchema).default([]),
  harvestVersion: z.number().int().nonnegative().default(PRE_DEDUPE_HARVEST_VERSION),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
});

export type AgentSessionUsage = z.infer<typeof AgentSessionUsageSchema>;

export const SyncUsageInputSchema = z.object({
  usage: z.array(AgentSessionUsageSchema),
});

export type SyncUsageInput = z.infer<typeof SyncUsageInputSchema>;

/** Per-session agent log/event rows for Mission Control timelines. */
export const AgentSessionEventSchema = z.object({
  sessionKey: z.string().min(1),
  agentId: z.number().int().min(HAR_AGENT_SLOT_MIN),
  agentTool: AgentToolSchema,
  eventName: z.string().min(1),
  sequence: z.number().int().nonnegative().default(0),
  timestamp: z.string(),
  workUnitId: WorkUnitIdSchema.optional(),
  attemptId: WorkAttemptIdSchema.optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  promptText: z.string().nullable().optional(),
  responseText: z.string().nullable().optional(),
  rawTruncated: z.string().nullable().optional(),
  source: z.enum(['otel', 'harvest']).default('otel'),
});

export type AgentSessionEvent = z.infer<typeof AgentSessionEventSchema>;

export const SyncSessionEventsInputSchema = z.object({
  events: z.array(AgentSessionEventSchema),
});

export type SyncSessionEventsInput = z.infer<typeof SyncSessionEventsInputSchema>;
