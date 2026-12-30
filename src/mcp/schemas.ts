import { z } from 'zod';
import { LINE_SCOPES } from '../harness/line-scope';
import {
  EnvironmentStatusSchema,
  HAR_AGENT_SLOT_MIN,
  HarnessManifestSchema,
  HarnessStageSchema,
  RunRecordSchema,
  ShellRunOutputSchema,
  SlotReadinessSchema,
  StageKindSchema,
  StageResultSchema,
  VerificationResultSchema,
  WorktreeModeSchema,
} from '../harness/schema';
import { FACTORY_PROOF_LEVELS } from '../core/proof';
import { MAX_PROOF_WAIT_MS, PROOF_STORES } from '../core/proof-verify';

export const RepoPathInputSchema = z.object({
  repo: z.string().default('.').describe('Path to the repository'),
});

const agentIdSchema = z.number().int().min(HAR_AGENT_SLOT_MIN);

export const AgentIdInputSchema = z.object({
  repo: z.string().default('.'),
  agentId: agentIdSchema,
});

export const DescribeProjectOutputSchema = z.object({
  repoPath: z.string(),
  harnessPresent: z.boolean(),
  manifest: HarnessManifestSchema.nullable(),
  scripts: z.array(z.string()),
  stages: z.array(HarnessStageSchema),
  verificationStages: z.array(z.string()),
  agentSlots: z
    .object({
      min: z.number().int(),
      max: z.number().int(),
    })
    .nullable(),
  stackHints: z.object({
    language: z.string().optional(),
    packageManager: z.string().optional(),
    database: z.string().optional(),
  }),
  harnessDrift: z
    .object({
      missing: z.array(z.string()),
      userAdapted: z.array(z.string()),
      upstreamUpdated: z.array(z.string()),
      /** Upstream changes that merge cleanly (three-way); maintain applies them. */
      merged: z.array(z.string()).optional(),
      conflict: z.array(z.string()),
      extra: z.array(z.string()),
      unchanged: z.array(z.string()),
      /** User-owned files on an ejected harness (#239) — present, never drift. */
      ownedByUser: z.array(z.string()).optional(),
    })
    .nullable(),
});

export const InitHarnessInputSchema = z.object({
  repo: z.string().default('.'),
  force: z.boolean().default(false),
  smoke: z.boolean().default(false),
  profile: z.enum(['default', 'cli', 'ios']).default('default'),
});

export const LaunchEnvironmentInputSchema = z.object({
  repo: z.string().default('.'),
  agentId: agentIdSchema,
  worktree: z
    .boolean()
    .optional()
    .describe('Omit to use the user/repo setting (reported back as worktreeMode); set only when the user asks'),
  claude: z.boolean().default(false),
  resume: z
    .boolean()
    .default(false)
    .describe(
      'Resume a failed or partial launch without creating a new worktree. Only valid for failed/starting sessions — otherwise call har_get_status, then har_complete_environment or har_teardown_environment before launching again.',
    ),
  workUnitId: z.string().min(1).max(128).optional(),
  source: z.string().min(1).max(64).optional(),
  sourceUrl: z.string().url().optional(),
  title: z.string().min(1).max(256).optional(),
  parentWorkUnitId: z.string().min(1).max(128).optional(),
  relatedLinks: z
    .array(
      z.object({
        source: z.string().min(1).max(64),
        url: z.string().url(),
        label: z.string().min(1).max(128).optional(),
      }),
    )
    .optional(),
  subagentId: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe("Set by HAR's Claude Code PreToolUse hook for a subagent's call; never set it yourself"),
});

export const AddWorkUnitLinkInputSchema = z.object({
  repo: z.string().default('.'),
  workUnitId: z.string().min(1).max(128),
  source: z.string().min(1).max(64),
  url: z.string().url(),
  label: z.string().min(1).max(128).optional(),
});

export const BindWorkUnitInputSchema = z.object({
  repo: z.string().default('.'),
  agentId: agentIdSchema.optional(),
  cwd: z
    .string()
    .optional()
    .describe('Path inside the slot work dir; used to find the slot when agentId is omitted'),
  workUnitId: z.string().min(1).max(128),
  source: z.string().min(1).max(64).optional(),
  sourceUrl: z.string().url().optional(),
  title: z.string().min(1).max(256).optional(),
  parentWorkUnitId: z.string().min(1).max(128).optional(),
  relatedLinks: z
    .array(
      z.object({
        source: z.string().min(1).max(64),
        url: z.string().url(),
        label: z.string().min(1).max(128).optional(),
      }),
    )
    .optional(),
});

export const LaunchEnvironmentOutputSchema = ShellRunOutputSchema.extend({
  warnings: z
    .array(z.string())
    .optional()
    .describe('Advisory readiness warnings — never block the launch'),
  previewUrls: z.record(z.string(), z.string()).optional(),
  workDir: z
    .string()
    .optional()
    .describe('Where the session code lives — ALL file edits must go under this path'),
  worktreePath: z.string().optional(),
  worktreeMode: WorktreeModeSchema.optional().describe('Whether this launch used a session worktree, and which setting decided it'),
  branch: z.string().optional(),
  workUnitId: z.string().optional(),
  attemptId: z.guid().optional(),
  sessionNotes: z
    .array(z.object({ pluginId: z.string(), notes: z.array(z.string()) }))
    .optional()
    .describe('Instructions from installed plugins — follow them during this session'),
  blocked: z.boolean().optional(),
  occupiedSlot: z
    .object({
      agentId: z.number().int(),
      workDir: z.string().optional(),
      worktreePath: z.string().optional(),
      branch: z.string().optional(),
      dirty: z.boolean().optional(),
      sessionCreatedAt: z.string().optional(),
    })
    .optional(),
});

export const PreflightEnvironmentInputSchema = z.object({
  repo: z.string().default('.'),
  agentId: agentIdSchema,
});

export const PreflightEnvironmentOutputSchema = ShellRunOutputSchema.extend({
  readiness: SlotReadinessSchema,
  blocked: z.boolean().optional(),
});

export const CompleteEnvironmentInputSchema = z.object({
  repo: z.string().default('.'),
  agentId: agentIdSchema,
  verify: z
    .boolean()
    .optional()
    .describe(
      'Re-run full verification before teardown when the tree may have changed since the last passing --full',
    ),
  skipVerify: z
    .boolean()
    .optional()
    .describe(
      'Deprecated. Complete already skips re-verification by default. Pass verify=true to re-run; skipVerify=false still forces a re-run.',
    ),
});

export const CompleteEnvironmentOutputSchema = ShellRunOutputSchema.extend({
  branch: z.string().optional().describe('Session branch kept for the user to push / open a PR'),
  verification: VerificationResultSchema.nullable().optional(),
});

export const TeardownEnvironmentInputSchema = z.object({
  repo: z.string().default('.'),
  agentId: agentIdSchema,
  deleteBranch: z.boolean().default(false).describe('Also delete the session git branch'),
});

export const RunStageInputSchema = z.object({
  repo: z.string().default('.'),
  stageId: z.string().optional(),
  kind: StageKindSchema.optional(),
  agentId: agentIdSchema.optional(),
  args: z.array(z.string()).optional(),
});

export const RunVerificationInputSchema = z.object({
  repo: z.string().default('.'),
  agentId: agentIdSchema,
  full: z.boolean().default(false),
  /** Verification pipeline the verify runs under (needs `station`). */
  pipeline: z.string().min(1).optional(),
  /** Station of the pipeline, recorded on the factory run. */
  station: z.string().min(1).optional(),
});

/** Factory Commits proof outcome of a full verify (present only when a proof was attempted). */
export const FactoryProofOutcomeSchema = z.object({
  status: z.enum(['attested', 'skipped', 'failed']),
  message: z.string(),
  digest: z.string().optional(),
  attestationFile: z.string().optional(),
});

export const RunVerificationOutputSchema = ShellRunOutputSchema.extend({
  verification: VerificationResultSchema.nullable(),
  proof: FactoryProofOutcomeSchema.optional(),
  /** Note added to HEAD when HEAD already had the verified tree (re-verify after a rebase). */
  proofNote: FactoryProofOutcomeSchema.optional(),
  /** One line when the proof names no work unit: the slot is not bound to one (#581). */
  proofHint: z.string().optional(),
  /** One line when verify updated an outdated HAR commit-gate hook, or found a tracked one to update (BE-3893). */
  hooksRefreshed: z.string().optional(),
  /** HEAD was already pushed: its proof was published right away (#720). */
  proofPublish: FactoryProofOutcomeSchema.optional(),
  /** Set in a repo with the `verify` pipeline: the line and station this verify ran (`verify@quick` / `verify@full`). */
  line: z.string().optional(),
  /** `full: true` with the `verify` pipeline: the other required lines, run like `har pipeline gate`. */
  requiredLines: z
    .object({
      pass: z.boolean(),
      lines: z.array(
        z.object({
          lineId: z.string(),
          station: z.string(),
          pass: z.boolean(),
          skipped: z.boolean(),
          reusedFrom: z.string().optional(),
          failed: z.array(z.string()),
        }),
      ),
      errors: z.array(z.object({ lineId: z.string(), station: z.string(), error: z.string() })),
    })
    .optional(),
  /**
   * After a pass: installed verification pipelines with how to run each one against
   * this slot — an optional next step. With the `verify` pipeline, only the
   * optional lines that are not green yet.
   */
  lines: z
    .array(
      z.object({
        lineId: z.string(),
        title: z.string(),
        stationIds: z.array(z.string()),
        nextStationId: z.string().optional(),
        allGreen: z.boolean(),
        runAll: z.object({ station: z.string(), force: z.boolean(), command: z.string() }),
      }),
    )
    .optional(),
});

export const GetLogsInputSchema = z.object({
  repo: z.string().default('.'),
  agentId: agentIdSchema,
  service: z.string().optional(),
});

export const ListArtifactsInputSchema = z.object({
  repo: z.string().default('.'),
  stageId: z.string().optional(),
});

export const ArtifactEntrySchema = z.object({
  path: z.string(),
  relativePath: z.string(),
  sizeBytes: z.number(),
  modifiedAt: z.string(),
});

export const ListArtifactsOutputSchema = z.object({
  artifacts: z.array(ArtifactEntrySchema),
});

export const EnvironmentRunOutputSchema = ShellRunOutputSchema;

/** Structured status is the source; text views render on top of it. */
export const GetStatusOutputSchema = EnvironmentStatusSchema;

export const MaintainHarnessInputSchema = z.object({
  repo: z.string().default('.'),
  finalize: z
    .boolean()
    .default(false)
    .describe('Record the completed manual adaptation in .har/manifest.json'),
  summary: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe('Adaptation summary stored in the manifest (finalize only)'),
  verifyLine: z
    .boolean()
    .default(false)
    .describe('Create the verify pipeline, required at full, when the repo has neither it nor a verificationStages list'),
});

export const AddPluginInputSchema = z.object({
  repo: z.string().default('.'),
  plugin: z
    .string()
    .min(1)
    .describe('Bundled plugin id, local path (./plugin), npm package (@org/pkg), or git URL'),
  force: z.boolean().default(false).describe('Overwrite existing plugin files and stage entry'),
  withCi: z
    .boolean()
    .default(false)
    .describe('Also copy optional CI workflow files (skipped by default)'),
});

export const ListRunsInputSchema = z.object({
  repo: z.string().default('.'),
  stageId: z.string().optional(),
  limit: z.number().int().positive().default(50),
});

export const ListRunsOutputSchema = z.object({
  runs: z.array(RunRecordSchema),
});

export const GetRunInputSchema = z.object({
  repo: z.string().default('.'),
  runId: z.guid(),
});

export const GetRunOutputSchema = z.object({
  run: RunRecordSchema,
});

const FactoryProofRevSchema = z
  .string()
  .min(1)
  .refine((rev) => !rev.startsWith('-'), 'revision must not start with "-"');

export const ProofShowInputSchema = z.object({
  repo: z.string().default('.'),
  rev: FactoryProofRevSchema.optional().describe('Commit to show (default HEAD)'),
});

export const ProofVerifyInputSchema = z.object({
  repo: z.string().default('.'),
  rev: FactoryProofRevSchema.optional().describe('Commit or range A..B (default HEAD)'),
  minLevel: z.enum(FACTORY_PROOF_LEVELS).optional(),
  allowedSigners: z.string().optional().describe('ssh allowed_signers file (relative to repo) for L2'),
  acceptCarried: z.boolean().optional().describe('Accept proofs carried across a patch-identical rebase (git-factory 0.3.0+)'),
  covers: z
    .string()
    .min(1)
    .optional()
    .describe("<policy>[:<stage>]: also require the commit's own proof to attest a passing run of its exact tree under that policy, with that stage passed"),
  waitSeconds: z
    .number()
    .min(0)
    .max(MAX_PROOF_WAIT_MS / 1000)
    .optional()
    .describe("When the proof is not there yet, keep fetching the remote's notes and checking for up to this many seconds"),
  remote: z
    .string()
    .min(1)
    .refine((remote) => !remote.startsWith('-'), 'remote must not start with "-"')
    .optional()
    .describe("Remote waitSeconds fetches notes from (default: the branch's upstream remote, else origin)"),
  store: z.enum(PROOF_STORES).optional().describe('Proof stores to read: the factory notes, Kerno, or all (default: the notes, then Kerno when this repository is connected or HAR_PORTAL_TOKEN is set)'),
});

export const ProofCarryInputSchema = z.object({
  repo: z.string().default('.'),
  original: FactoryProofRevSchema.describe('Commit that holds the passing proof'),
  rebased: FactoryProofRevSchema.optional().describe('Rebased commit (default HEAD)'),
  base: FactoryProofRevSchema.describe('Branch or commit the rebased commit is based on'),
  oldBase: FactoryProofRevSchema.optional().describe('Branch or commit the original was based on (default: base)'),
});

export const ProofPublishInputSchema = z.object({
  repo: z.string().default('.'),
  revs: z.array(FactoryProofRevSchema).optional().describe('Commits whose proofs to publish (default HEAD)'),
  remote: z
    .string()
    .min(1)
    .refine((remote) => !remote.startsWith('-'), 'remote must not start with "-"')
    .optional()
    .describe("Remote for the notes (default: the current branch's push remote, else origin)"),
  timeoutSeconds: z.number().positive().max(120).optional().describe('Time limit (default 8, or HAR_PROOF_PUBLISH_TIMEOUT)'),
});

/** git-factory's exit code and its parsed `--json` output, passed through. */
export const ProofQueryOutputSchema = z.object({
  code: z.number().int(),
  available: z.boolean(),
  result: z.unknown(),
  stderr: z.string(),
  /** show/verify of one commit: what each proof in its note is for (a line and station, or the verify). */
  proofs: z
    .array(
      z.object({
        digest: z.string(),
        policyId: z.string().optional(),
        lineId: z.string().optional(),
        stationId: z.string().optional(),
        verdict: z.string().optional(),
        runId: z.string().optional(),
      }),
    )
    .optional(),
});

export const ControlUpInputSchema = z.object({
  repo: z.string().default('.').describe('Working directory for repo discovery during sync'),
  detach: z.boolean().default(true).describe('Run Docker Compose in detached mode'),
});

export const ControlUpOutputSchema = z.object({
  apiUrl: z.string(),
  synced: z.number().int(),
  failed: z.number().int(),
  apiReady: z.boolean(),
  /** OTLP/HTTP base URL (`<apiUrl>/api/otel`). */
  otlpHttpUrl: z.string().optional(),
  /** OTLP/gRPC endpoint, absent when the port is not published. */
  otlpGrpcUrl: z.string().optional(),
  /** Mission Control is removed in HAR 3.0: tell the user. */
  notice: z.string().optional(),
});

export { StageResultSchema };

/** Verification pipelines (#304) — same core as `har pipeline …`, mirrored on MCP. */
export const CreateLineInputSchema = z.object({
  repo: z.string().default('.'),
  id: z.string().min(1).describe('Pipeline id (lowercase slug, e.g. onboarding-line)'),
  title: z.string().min(1).optional().describe('Human-readable pipeline title'),
  description: z.string().min(1).max(2000).optional(),
  stations: z.array(z.string().min(1)).optional().describe('Station ids in order (default: S1, S2)'),
  gateStage: z
    .boolean()
    .default(true)
    .describe('Scaffold one registered-but-off-verify gate stage'),
  optInEnv: z
    .string()
    .min(1)
    .optional()
    .describe('Env var that must be "1" for the gate to run (e.g. HAR_FIXTURE_E2E)'),
  force: z.boolean().default(false),  personal: z
    .boolean()
    .default(false)
    .describe('Scaffold under the gitignored .har/local/lines/ (yours only, not the team or CI)'),
});

export const AddLineInputSchema = z.object({
  repo: z.string().default('.'),
  pipeline: z
    .string()
    .min(1)
    .describe('Pipeline id, local path (./line), npm package (@org/pkg), or git URL (github:org/repo)'),
  force: z.boolean().default(false).describe('Overwrite existing pipeline files and stage entries'),  personal: z
    .boolean()
    .default(false)
    .describe('Install under the gitignored .har/local/ (yours only, not the team or CI)'),
});

export const LinePromoteInputSchema = z.object({
  repo: z.string().default('.'),
  pipeline: z.string().min(1).describe('Personal pipeline id to share with the team'),
});

export const LineRequireInputSchema = z.object({
  repo: z.string().default('.'),
  pipeline: z.string().min(1).describe('Team pipeline id to mark as required'),
  station: z
    .string()
    .min(1)
    .optional()
    .describe("Required up to this station (default: the pipeline's last station)"),
});

export const LineUnrequireInputSchema = z.object({
  repo: z.string().default('.'),
  pipeline: z.string().min(1).describe('Team pipeline id whose required policy to drop'),
});

export const LineListInputSchema = z.object({
  repo: z.string().default('.'),
  scope: z
    .enum(LINE_SCOPES)
    .optional()
    .describe('Only team (committed) or personal (gitignored) pipelines'),
});

export const LineDescribeInputSchema = z.object({
  repo: z.string().default('.'),
  pipeline: z.string().min(1).optional().describe('Installed pipeline id (default: every installed pipeline)'),
});

export const RunLineGateInputSchema = z.object({
  repo: z.string().default('.'),
  station: z
    .string()
    .min(1)
    .optional()
    .describe("Station to run up to; with `pipeline` (or one entry in `pipelines`); default: the pipeline's last station"),
  pipeline: z.string().min(1).optional().describe('One pipeline to run'),
  pipelines: z.array(z.string().min(1)).optional().describe('Pipelines to run; default (no pipeline, pipelines or all): every required pipeline'),
  all: z.boolean().default(false).describe('Run every team pipeline to its last station'),
  agentId: z.number().int().optional().describe('Agent slot to run the stages in'),
  force: z
    .boolean()
    .default(false)
    .describe('Run even when the program declares an opt-in env var that is not set'),
  rerun: z
    .boolean()
    .default(false)
    .describe('Run everything: do not reuse a pass already recorded on this tree, nor share a stage between pipelines'),
});
