import { z } from 'zod';
import { INGEST_V2_COMMIT_GATE_SKIP_VIA } from './ingest-v2';

/**
 * A commit made past the commit gate (BE-3893) —
 * `.har/gate-skips/YYYY-MM-DD/<commitSha>.json` under the harness root.
 *
 * Written by the post-commit hook for every `HAR_SKIP_GATE=1` commit and for
 * every commit whose pre-commit gate never ran (`git commit --no-verify`),
 * while the gate is on. Kerno gets it as a `CommitGateSkip` record.
 */
export const CommitGateSkipSchema = z
  .object({
    commitSha: z.string().min(1),
    tree: z.string().min(1),
    via: z.enum(INGEST_V2_COMMIT_GATE_SKIP_VIA),
    /** `HAR_SKIP_GATE_REASON`; absent when none was given. */
    reason: z.string().min(1).optional(),
    branch: z.string().optional(),
    authorName: z.string().optional(),
    authorEmail: z.string().optional(),
    committedAt: z.string(),
    recordedAt: z.string(),
    repoPath: z.string(),
    harnessRoot: z.string(),
    agentId: z.number().int().optional(),
    workUnitId: z.string().optional(),
    attemptId: z.string().optional(),
    relativePath: z.string().optional(),
  })
  .passthrough();

export type CommitGateSkip = z.infer<typeof CommitGateSkipSchema>;
