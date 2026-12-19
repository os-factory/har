import type { RunLineGatesResult } from './lines';
import type { ShellResult } from '../utils/shell';
import type { FactoryProofOutcome } from './proof';
import type {
  EnvironmentStatus,
  RunLineContext,
  RunRecordTriggerSchema,
  SlotReadiness,
  StageKind,
  StageResult,
  ValidationRecord,
  VerificationResult,
  WorkUnitRelatedLink,
  WorktreeMode,
} from '../harness/schema';
import type { VerificationSpanExportResult, VerificationTraceDelivery } from './verification-spans';
import { z } from 'zod';

export type ShellRunResult = ShellResult;

/** Future: RemoteExecutor implements StageExecutor against HAR Cloud API */
export type ExecutionTarget = 'local' | 'cloud';

export interface ExecutionContext {
  repoPath: string;
  capture?: boolean;
  agentId?: number;
  trigger?: z.infer<typeof RunRecordTriggerSchema>;
  workUnitId?: string;
  attemptId?: string;
  line?: RunLineContext;
}

export interface LaunchFlags {
  worktree?: boolean;
  claude?: boolean;
  /** Resume a failed or partial launch without creating a new worktree. */
  resume?: boolean;
  workUnitId?: string;
  attemptId?: string;
}

export interface StageRunOptions {
  repoPath: string;
  stageId?: string;
  kind?: StageKind;
  agentId?: number;
  args?: string[];
  capture?: boolean;
  launchFlags?: LaunchFlags;
  workUnitId?: string;
  attemptId?: string;
  /**
   * Verify only: directory the stage runner writes stage logs and its evidence
   * index to (`HAR_STAGE_LOG_DIR`, ADR 0005 section 4).
   */
  stageLogDir?: string;
  /** Tags the run record with the factory-line gate that ran it. */
  line?: RunLineContext;
}

export interface LaunchOptions {
  repoPath: string;
  agentId: number;
  worktree?: boolean;
  claude?: boolean;
  resume?: boolean;
  capture?: boolean;
  workUnitId?: string;
  source?: string;
  sourceUrl?: string;
  title?: string;
  parentWorkUnitId?: string;
  relatedLinks?: WorkUnitRelatedLink[];
  trigger?: ExecutionContext['trigger'];
  /**
   * The Claude Code subagent running the launch (its `agent_id`), as HAR's
   * PreToolUse hook passes it (ADR 0004 section 2b). Absent: the session's.
   */
  subagentId?: string;
}

export interface PreflightOptions {
  repoPath: string;
  agentId: number;
}

export interface PreflightResult {
  code: number;
  stdout: string;
  stderr: string;
  readiness: SlotReadiness;
  blocked?: boolean;
}

export interface EnvironmentRunResult {
  code: number;
  stdout: string;
  stderr: string;
  previewUrls?: Record<string, string>;
  /** Where the session's code lives — all agent edits must go under this path. */
  workDir?: string;
  worktreePath?: string;
  /** Whether this launch used a session worktree, and which setting decided it. */
  worktreeMode?: WorktreeMode;
  branch?: string;
  workUnitId?: string;
  attemptId?: string;
  /** Installed plugins' instructions for this session (plugin manifest `sessionNotes`). */
  sessionNotes?: Array<{ pluginId: string; notes: string[] }>;
  /** Launch refused because the slot is occupied — teardown/complete it first, then launch. */
  blocked?: boolean;
  /** Advisory readiness warnings — surfaces render them; they never block. */
  warnings?: string[];
  /**
   * Launch banner lines that are not warnings (managed tool versions, telemetry
   * setup), one entry per line. Surfaces print them as they are; `stderr` holds
   * the same lines for callers that read text.
   */
  banner?: string[];
  occupiedSlot?: {
    agentId: number;
    workDir?: string;
    worktreePath?: string;
    branch?: string;
    dirty?: boolean;
    sessionCreatedAt?: string;
  };
}

/** Status is a pure read: one structured source, text rendered on top, no run records. */
export interface EnvironmentStatusRunResult extends EnvironmentRunResult {
  status: EnvironmentStatus;
}

export interface VerificationRunResult extends EnvironmentRunResult {
  verification: VerificationResult | null;
  validation?: ValidationRecord;
  /** Factory Commits proof outcome; absent when proofs are off (HAR_FACTORY_PROOF unset or off). */
  proof?: FactoryProofOutcome;
  /** Factory note added to HEAD by this verify, when HEAD already had the verified tree (e.g. after a rebase). */
  proofNote?: FactoryProofOutcome;
  /** One line when this verify wrote a proof that names no work unit (the slot is not bound to one, #581). */
  proofHint?: string;
  /** One line when this verify updated an outdated HAR commit-gate hook, or found one it may not change (BE-3893). */
  hooksRefreshed?: string;
  /**
   * A passing full verify's proof published right away (#720): sent to Kerno, pushed or not,
   * and with HEAD already on its upstream its note too, since no later push runs the pre-push
   * hook. Absent when nothing was sent.
   */
  proofPublish?: FactoryProofOutcome;
  /** Set only when verification spans were sent to at least one trace destination. */
  spanExport?: VerificationSpanExportResult;
  /** How the verification trace left the CLI (Mission Control or direct), and what was spooled for retry. */
  traceDelivery?: VerificationTraceDelivery;
  /**
   * Set when the repo has the `verify` line instead of `verificationStages`:
   * the line and station this verify ran, and the gate run it was recorded as.
   */
  verifyLine?: { lineId: string; station: string; gateRunId?: string };
  /**
   * `--full` in a repo with the `verify` line, after the line passed: the other
   * required lines, run like `har line gate` (the `verify` line itself is reused).
   */
  requiredLines?: RunLineGatesResult;
}

export interface LogsOptions {
  repoPath: string;
  agentId: number;
  service?: string;
  lines?: number;
}

export interface ArtifactEntry {
  path: string;
  relativePath: string;
  sizeBytes: number;
  modifiedAt: string;
}

export interface StageExecutor {
  runStage(ctx: ExecutionContext, options: StageRunOptions): Promise<StageResult>;
  listArtifacts(ctx: ExecutionContext, filter?: { stageId?: string }): ArtifactEntry[];
}
