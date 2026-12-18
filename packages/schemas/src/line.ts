import { z } from 'zod';
import { HarnessStageKindSchema, HarnessStageRunStatusSchema, HarnessStageSchema } from './schema';

/**
 * Verification pipeline schemas (#302 Phase 2 / #304).
 *
 * A *line* is a program: an ordered set of stations plus a cumulative gate.
 * It is installed like a plugin (path → git → bundled → npm) but its apply
 * path may NEVER touch `verificationStages` — line gate stages are opt-in and
 * are run by `har pipeline gate`, never by `har env verify --full`.
 */

/** Program contract version — see .claude/skills/factory-line/LINE.schema.md. */
export const LINE_CONTRACT_VERSION = 1;

/** Discriminator that separates a line bundle from a verification plugin. */
export const LINE_BUNDLE_KIND = 'line';

/** Manifest file names a line bundle may use, in resolution order. */
export const LINE_MANIFEST_FILES = ['line.manifest.json', 'template.manifest.json'] as const;

export const LineIdSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'Pipeline id must be a lowercase slug (letters, digits, ._-)');

export const StationIdSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'Station id must be stable and shell-friendly');

export const LineSkillSchema = z.object({
  id: z.string().min(1),
  role: z.enum(['orchestrator', 'station']).default('station'),
  /** Install hint only — HAR never vendors third-party skill packs. */
  install: z.string().min(1).optional(),
});

export const LineMcpSchema = z.object({
  name: z.string().min(1),
  why: z.string().min(1).optional(),
  required: z.boolean().default(false),
});

export const LineWorkSchema = z.object({
  /** `github`, `linear`, `none`, or a free string. */
  source: z.string().min(1).default('none'),
  ids: z.array(z.string().min(1)).default([]),
  url: z.string().min(1).optional(),
  optional: z.boolean().default(false),
});

export const LineWaveCellSchema = z.object({
  workId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
});

export const LineStationSchema = z.object({
  id: StationIdSchema,
  title: z.string().min(1),
  description: z.string().min(1).optional(),
  work: LineWorkSchema.optional(),
  /** Each inner array is one wave; cells inside a wave run in parallel slots. */
  waves: z.array(z.array(LineWaveCellSchema)).optional(),
  skills: z.array(z.string().min(1)).optional(),
  mcp: z.array(z.string().min(1)).optional(),
});

export const LineGateStageSchema = z.object({
  id: z.string().min(1),
  /** Required from this station onward — this is the ratchet tag. */
  fromStation: StationIdSchema,
  tier: z.enum(['quick', 'full']).default('full'),
});

export const LineGateSchema = z.object({
  /** Must be true: a verification pipeline never drops an earlier station's stages. */
  cumulative: z.literal(true),
  /** When set, the gate is skipped unless this env var is "1". */
  optInEnv: z.string().min(1).nullable().default(null),
  stages: z.array(LineGateStageSchema).default([]),
});

export const LineExtraStageSchema = z.object({
  id: z.string().min(1),
  kind: HarnessStageKindSchema.default('test'),
  tier: z.enum(['quick', 'full']).default('full'),
  description: z.string().min(1).optional(),
});

export const LineHandoffSchema = z.object({
  /** Must be false: agents hand off, they do not merge or release. */
  autonomousShip: z.literal(false),
  waitFor: z.string().min(1).optional(),
});

export const LineTravelerSchema = z.object({
  kind: z.string().min(1),
  ref: z.string().min(1).optional(),
  note: z.string().min(1).optional(),
});

/** The program itself — `.har/lines/<id>/line.json`. */
export const LineProgramSchema = z
  .object({
    contractVersion: z.literal(LINE_CONTRACT_VERSION),
    id: LineIdSchema,
    title: z.string().min(1),
    description: z.string().min(1).optional(),
    skills: z.array(LineSkillSchema).default([]),
    mcp: z.array(LineMcpSchema).default([]),
    plugins: z.array(z.string().min(1)).default([]),
    stations: z.array(LineStationSchema).min(1),
    gate: LineGateSchema,
    extraStages: z.array(LineExtraStageSchema).default([]),
    handoff: LineHandoffSchema,
    traveler: LineTravelerSchema.optional(),
    prototypeNotes: z.array(z.string().min(1)).default([]),
  })
  .superRefine((data, ctx) => {
    const stationIds = new Set(data.stations.map((s) => s.id));
    if (stationIds.size !== data.stations.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'station ids must be unique' });
    }
    for (const stage of data.gate.stages) {
      if (!stationIds.has(stage.fromStation)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `gate.stages[].fromStation "${stage.fromStation}" is not a station id`,
        });
      }
    }
  });

export type LineProgram = z.infer<typeof LineProgramSchema>;
export type LineStation = z.infer<typeof LineStationSchema>;
export type LineGateStage = z.infer<typeof LineGateStageSchema>;

const LineManifestFileSchema = z.object({
  src: z.string().min(1),
  dest: z.string().min(1),
  executable: z.boolean().optional(),
});

/**
 * Manifest for an installable line bundle — `line.manifest.json`.
 *
 * `verificationStages` is rejected outright rather than allowed-if-empty: the
 * whole point of a separate bundle kind is that apply cannot widen verify.
 */
export const LineManifestSchema = z
  .object({
    kind: z.literal(LINE_BUNDLE_KIND),
    id: LineIdSchema,
    title: z.string().min(1).optional(),
    /** Bundle-relative path to the program JSON. */
    program: z.string().min(1).default('line.json'),
    files: z.array(LineManifestFileSchema).default([]),
    /** Stages to REGISTER in .har/stages.json — never added to verificationStages. */
    stages: z.array(HarnessStageSchema).default([]),
    nextSteps: z.array(z.string().min(1)).default([]),
    docsPath: z.string().min(1).optional(),
  })
  .passthrough()
  .superRefine((data, ctx) => {
    const raw = data as Record<string, unknown>;
    if (raw.verificationStages !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Pipeline manifests must not declare verificationStages — pipeline gate stages are opt-in and run via `har pipeline gate`.',
      });
    }
  });

export type LineManifest = z.infer<typeof LineManifestSchema>;

/**
 * Repo policy (team ledger only): this line's gate must be green up to
 * `station` for a change to be done. Lives in `.har/lines.json`, not the line
 * program, because the program is a shared bundle and the policy is the repo's.
 */
export const LineRequiredSchema = z.object({
  station: z.string().min(1),
});

export type LineRequired = z.infer<typeof LineRequiredSchema>;

export const LineLedgerEntrySchema = z.object({
  id: LineIdSchema,
  source: z.enum(['bundled', 'local', 'path', 'npm', 'git']),
  spec: z.string().min(1),
  version: z.string().optional(),
  /** Stages this line registered (registered only — not on verify). */
  stageIds: z.array(z.string().min(1)).default([]),
  programPath: z.string().min(1),
  installedAt: z.string(),
  /** Set by `har pipeline require`; team lines only (doctor fails on a personal one). */
  required: LineRequiredSchema.optional(),
});

export type LineLedgerEntry = z.infer<typeof LineLedgerEntrySchema>;

export const LineLedgerSchema = z.object({
  version: z.literal('1'),
  lines: z.array(LineLedgerEntrySchema).default([]),
});

export type LineLedger = z.infer<typeof LineLedgerSchema>;

/** One stage of a gate run, pointing at the ordinary run record it produced. */
export const LineGateRunStageSchema = z.object({
  stageId: z.string().min(1),
  fromStation: StationIdSchema,
  status: HarnessStageRunStatusSchema,
  /** Absent when the stage was skipped and never ran. */
  runId: z.guid().optional(),
  durationMs: z.number().nonnegative().optional(),
  reason: z.string().min(1).optional(),
  /**
   * The result was not produced by this gate run: an earlier line in the same
   * `har pipeline gate` call ran the stage (`runId` is that run), or the whole gate
   * reuses an earlier pass on the same tree (see `reusedFrom`).
   */
  reused: z.boolean().optional(),
});

/**
 * One `har pipeline gate <station>` invocation — `.har/line-gates/<date>/<file>.json`.
 *
 * The gate's verdict over its stage runs, the way a validation record is the
 * verdict over `verify --full`. It is written even when the gate is skipped
 * (opt-in env unset), because a skip produces no run records at all.
 */
export const LineGateRunSchema = z
  .object({
    gateRunId: z.guid(),
    lineId: LineIdSchema,
    stationId: StationIdSchema,
    /** Where the line was installed. Personal gate runs stay local and are never synced. */
    scope: z.enum(['team', 'personal']).optional(),
    repoPath: z.string(),
    harnessRoot: z.string().optional(),
    agentId: z.number().int().optional(),
    branch: z.string().optional(),
    headSha: z.string().optional(),
    workUnitId: z.string().optional(),
    attemptId: z.string().optional(),
    stages: z.array(LineGateRunStageSchema).default([]),
    pass: z.boolean(),
    skipped: z.boolean(),
    skipReason: z.string().min(1).optional(),
    /**
     * The gate run this one reuses: the line already passed this station (or a
     * later one) on the same working tree, so nothing ran. Its stages are that
     * run's, marked `reused`.
     */
    reusedFrom: z.guid().optional(),
    startedAt: z.string(),
    finishedAt: z.string(),
    relativePath: z.string().optional(),
  })
  .passthrough();

export type LineGateRun = z.infer<typeof LineGateRunSchema>;
export type LineGateRunStage = z.infer<typeof LineGateRunStageSchema>;

/**
 * A line's latest result at one station on one tree. `skipped` (opt-in env
 * unset) never counts as passed: the gate did not run.
 */
export const LineTreeStationResultSchema = z.object({
  status: z.enum(['pass', 'fail', 'skipped']),
  /** The `.har/line-gates/` record that produced this result. */
  gateRunId: z.guid(),
  scope: z.enum(['team', 'personal']),
  finishedAt: z.string(),
  /**
   * Digest of the Factory Commits proof this gate run produced
   * (`.har/validations/<tree>.<line>@<station>.attestation.json`), when proofs
   * are on and the attestation was written.
   */
  attestationDigest: z.string().optional(),
});

export type LineTreeStationResult = z.infer<typeof LineTreeStationResultSchema>;

/**
 * Every line result for one tree — `.har/validations/lines/<treeHash>.json`.
 *
 * The line counterpart of a validation record: keyed by the same working-tree
 * hash, so the commit gate and `complete` can ask "did the required lines pass
 * on exactly this tree?". Kept apart from the validation record, which is one
 * verify's factory run.
 */
export const LineTreeResultsSchema = z
  .object({
    treeHash: z.string().regex(/^[0-9a-f]{40,64}$/),
    headSha: z.string().optional(),
    branch: z.string().optional(),
    lines: z.record(
      LineIdSchema,
      z.object({ stations: z.record(StationIdSchema, LineTreeStationResultSchema) }),
    ),
    updatedAt: z.string(),
  })
  .passthrough();

export type LineTreeResults = z.infer<typeof LineTreeResultsSchema>;
