import { cumulativeGateStages, listInstalledLineIds, readInstalledLineProgram } from './lines';
import { getVerificationStageIds, readCommittedStageRegistry } from './stages';
import type { HarnessStageRegistry, LineProgram } from './schema';

/**
 * The `verify` line (BE-3857, BE-3858): in a repo without `verificationStages`,
 * `har env verify` runs this team line's gate — up to `quick` by default, up
 * to `full` with `--full`. Repos that still list `verificationStages` keep
 * running that list, unchanged.
 */
export const VERIFY_LINE_ID = 'verify';
export const VERIFY_QUICK_STATION = 'quick';
export const VERIFY_FULL_STATION = 'full';

export interface VerifyLinePlan {
  lineId: string;
  /** Station verify runs up to. */
  station: string;
  /** Registered stage ids the station's cumulative gate requires, in gate order. */
  stageIds: string[];
}

/** The team `verify` line's program, when it is installed and readable. */
export function readVerifyLineProgram(repoPath: string): LineProgram | null {
  try {
    return readInstalledLineProgram(repoPath, VERIFY_LINE_ID, 'team');
  } catch {
    return null;
  }
}

/**
 * The station a verify runs up to: `quick`/`full` when the line has them,
 * else its first (quick) or last (full) station.
 */
export function verifyLineStation(program: LineProgram, full: boolean): string {
  const ids = program.stations.map((s) => s.id);
  const named = full ? VERIFY_FULL_STATION : VERIFY_QUICK_STATION;
  if (ids.includes(named)) return named;
  return full ? ids[ids.length - 1] : ids[0];
}

/** Whether the registry still carries the legacy `verificationStages` list (even an empty one). */
export function hasVerificationStagesList(registry: HarnessStageRegistry): boolean {
  return Array.isArray(registry.verificationStages);
}

/**
 * What `har env verify [--full]` runs from the `verify` line, or undefined when
 * verify runs `verificationStages` instead (the repo lists them, or has no
 * `verify` line). `repoPath` is the definition root whose `.har/` is verified.
 */
export function resolveVerifyLinePlan(repoPath: string, options: { full: boolean }): VerifyLinePlan | undefined {
  const program = readVerifyLineProgram(repoPath);
  if (!program) return undefined;
  try {
    if (hasVerificationStagesList(readCommittedStageRegistry(repoPath))) return undefined;
  } catch {
    // No readable stages.json: verify reports that on its own.
    return undefined;
  }
  const station = verifyLineStation(program, options.full);
  const stageIds = [...new Set(cumulativeGateStages(program, station).map((stage) => stage.id))];
  return { lineId: program.id, station, stageIds };
}

/**
 * The registry as the verify engine and proofs see it: with `verificationStages`
 * filled from the `verify` line's full station when the repo has the line
 * instead of the list. A registry that lists `verificationStages` is returned
 * as is.
 */
export function withVerifyLinePlan(registry: HarnessStageRegistry, repoPath: string): HarnessStageRegistry {
  if (hasVerificationStagesList(registry)) return registry;
  const plan = resolveVerifyLinePlan(repoPath, { full: true });
  return plan ? { ...registry, verificationStages: plan.stageIds } : registry;
}

/** The stage ids full verify runs: the `verify` line's full station, else `verificationStages`. */
export function getVerifyStageIds(repoPath: string): string[] {
  const plan = resolveVerifyLinePlan(repoPath, { full: true });
  return plan ? plan.stageIds : getVerificationStageIds(repoPath);
}

/**
 * The lines a command picks from when `--line` is omitted: every installed
 * line except `verify`, which every onboarded repo has — so "the only line"
 * still means the repo's own line. `verify` counts only when it is the sole line.
 */
export function listImplicitLineIds(repoPath: string): string[] {
  const ids = listInstalledLineIds(repoPath);
  const own = ids.filter((id) => id !== VERIFY_LINE_ID);
  return own.length > 0 ? own : ids;
}
