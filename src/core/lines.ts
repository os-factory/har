import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  applyLine,
  cumulativeGateStages as cumulativeGateStagesInProgram,
  installedLineScopes,
  lineProgramHash,
  lineProgramPathRel,
  listInstalledLineIds,
  locateInstalledLine,
  readInstalledLineProgram,
  type ApplyLineOptions,
  type ApplyLineResult,
} from '../harness/lines';

import {
  getVerifyStageIds,
  hasVerificationStagesList,
  listImplicitLineIds,
  resolveVerifyLinePlan,
  VERIFY_LINE_ID,
} from '../harness/verify-line';

import { createLine, type CreateLineOptions, type CreateLineResult } from '../harness/line-create';
import { readAllLineLedgerEntries, readLineLedger } from '../harness/line-ledger';
import { promoteLine as promoteLineInRepo, type PromoteLineResult } from '../harness/line-promote';
import {
  requireLine as requireLineInRepo,
  unrequireLine as unrequireLineInRepo,
  type RequireLineResult,
  type UnrequireLineResult,
} from '../harness/line-require';
import { listBundledLineIds, listLocalLineIds } from '../harness/line-resolve';
import type { LineScope } from '../harness/line-scope';
import { readStageRegistry, stageRequiresAgentId } from '../harness/stages';
import { CiConfigSchema, type CiConfig, type LineProgram, type LineRequired, type LineStation } from '../harness/schema';
import { isCi } from '../utils/ci';
import {
  computeWorktreeSnapshot,
  getCheckoutTopLevel,
  getCurrentBranch,
  getHeadSha,
  isCheckoutRoot,
} from './change-batch';
import { publishLineGateRun, queueFactoryLines } from './ingest-publish';
import { listLineGateRuns, recordLineGateRun } from './line-gates';
import { findLineTreeResults, getLineStationResult, recordLineTreeResult } from './line-results';
import { getHarnessDir, resolveHarnessRoot } from '../harness/manifest';
import { findValidation, resolveValidationCheckoutDir } from './validations';
import { verifySessionRefs } from './session-context';
import { listSlotRegistryEntries, readSlotRegistry, resolveStageDefinitionRoot } from './slot-registry';
import { listRuns } from './runs';
import { HarUsageError } from './expected-errors';
import { multipleLinesError, toolArgumentLineHint, type LineHint } from './line-programs';
import { runStage } from './stage-run';
import { produceLineProof, type FactoryProofOutcome } from './proof';
import { findWorkUnit } from './work-units';
import { markDirty } from './sync-context';
import type { FactoryRunSessionRef, StageResult, VerificationResult } from '../harness/schema';

/**
 * Factory-line orchestration (#304).
 *
 * Core owns the logic; `cli/commands/line.ts` and `mcp/server.ts` are thin
 * adapters over these functions. Gate execution goes through the existing
 * `RunService.runStage` — there is deliberately no second stage runner.
 */

export interface LineStationStatus {
  id: string;
  title: string;
  index: number;
  /** Cumulative: every gate stage tagged at this station or an earlier one. */
  requiredStageIds: string[];
  /** Gate stages that have a passing run record. */
  passedStageIds: string[];
  /** Required stages with no run record at all. */
  neverRunStageIds: string[];
  /** Required stages that are not registered in .har/stages.json. */
  missingStageIds: string[];
  /** All required stages green. */
  green: boolean;
  work?: LineStation['work'];
}

export interface LineSlotInFlight {
  agentId: number;
  branch?: string;
  workUnitId?: string;
  workDir: string;
}

export interface LineStatus {
  lineId: string;
  title: string;
  /** `team` (committed `.har/lines/`) or `personal` (gitignored `.har/local/lines/`). */
  scope: LineScope;
  programPath: string;
  installed: boolean;
  source?: string;
  /** Team policy from `har pipeline require`: the gate must be green up to this station. */
  required?: LineRequired;
  stations: LineStationStatus[];
  /** Last station whose required stages are all green. */
  currentStationId?: string;
  /** First station that is not green — where the line is working now. */
  nextStationId?: string;
  optInEnv: string | null;
  /** Registered line stages that are (correctly) absent from the verify plan. */
  registeredStageIds: string[];
  /** Set when a line stage has leaked onto the verify plan. */
  verifyLeaks: string[];
  slotsInFlight: LineSlotInFlight[];
  handoffAutonomousShip: false;
  warnings: string[];
}

export { listInstalledLineIds };

/** Line ids installed in both scopes — each is an error to resolve. */
export function listLineScopeClashes(repoPath: string): string[] {
  return listInstalledLineIds(repoPath).filter((id) => installedLineScopes(repoPath, id).length > 1);
}

/**
 * The ratchet, as data (see harness/lines): a stage tagged `fromStation: X`
 * is required at X and every later station. An unknown station is a usage
 * error here, not a bug to report.
 */
export function cumulativeGateStages(program: LineProgram, stationId: string): LineProgram['gate']['stages'] {
  try {
    return cumulativeGateStagesInProgram(program, stationId);
  } catch (err) {
    throw new HarUsageError((err as Error).message);
  }
}

function latestRunStatusByStage(repoPath: string, stageIds: string[]): Map<string, string> {
  const statuses = new Map<string, string>();
  for (const stageId of stageIds) {
    const [latest] = listRuns(repoPath, { stageId, limit: 1 });
    if (latest) statuses.set(stageId, latest.status);
  }
  return statuses;
}

export function getLineStatus(repoPath: string, lineId: string): LineStatus {
  const resolved = path.resolve(repoPath);
  const scope = locateInstalledLine(resolved, lineId);
  const program = scope ? readInstalledLineProgram(resolved, lineId, scope) : null;
  if (!scope || !program) {
    throw new HarUsageError(
      `Pipeline not installed: ${lineId}. Install one with "har pipeline add <spec>" or scaffold with "har pipeline create <id>".`,
    );
  }

  const ledger = readLineLedger(resolved, scope);
  const entry = ledger?.lines.find((l) => l.id === lineId);
  const registry = readStageRegistry(resolved);
  const registeredIds = new Set(registry.stages.map((s) => s.id));
  // The verify plan: the verificationStages list, or the `verify` pipeline's gate.
  const verifyPlanIds = lineId === VERIFY_LINE_ID ? [] : getVerifyStageIds(resolved);

  const allGateStageIds = [...new Set(program.gate.stages.map((s) => s.id))];
  const runStatuses = latestRunStatusByStage(resolved, allGateStageIds);

  const stations: LineStationStatus[] = program.stations.map((station, index) => {
    const required = cumulativeGateStages(program, station.id);
    const requiredStageIds = [...new Set(required.map((s) => s.id))];
    const missingStageIds = requiredStageIds.filter((id) => !registeredIds.has(id));
    const passedStageIds = requiredStageIds.filter((id) => runStatuses.get(id) === 'pass');
    const neverRunStageIds = requiredStageIds.filter((id) => !runStatuses.has(id));
    return {
      id: station.id,
      title: station.title,
      index,
      requiredStageIds,
      passedStageIds,
      neverRunStageIds,
      missingStageIds,
      green: missingStageIds.length === 0 && passedStageIds.length === requiredStageIds.length,
      work: station.work,
    };
  });

  let currentStationId: string | undefined;
  for (const station of stations) {
    if (station.green) currentStationId = station.id;
    else break;
  }
  const nextStationId = stations.find((s) => !s.green)?.id;

  const lineStageIds = entry?.stageIds ?? [];
  const verifyLeaks = lineStageIds.filter((id) => verifyPlanIds.includes(id));

  const warnings: string[] = [];
  if (verifyLeaks.length > 0) {
    warnings.push(
      `Pipeline stage(s) ${verifyLeaks.join(', ')} are on the verify plan (verificationStages or the verify pipeline's gate) — ` +
        'pipeline gate stages must stay off `har env verify --full`. Remove them from there.',
    );
  }
  for (const station of stations) {
    for (const missing of station.missingStageIds) {
      warnings.push(`Gate stage "${missing}" (station ${station.id}) is not registered in .har/stages.json`);
    }
  }

  const slotsInFlight: LineSlotInFlight[] = listSlotRegistryEntries(resolved).map((slot) => ({
    agentId: slot.agentId,
    branch: slot.branch,
    workUnitId: slot.workUnitId,
    workDir: slot.workDir,
  }));

  return {
    lineId,
    title: program.title,
    scope,
    programPath: entry?.programPath ?? lineProgramPathRel(lineId, scope),
    installed: true,
    source: entry?.source,
    ...(entry?.required ? { required: entry.required } : {}),
    stations,
    currentStationId,
    nextStationId,
    optInEnv: program.gate.optInEnv,
    registeredStageIds: lineStageIds,
    verifyLeaks,
    slotsInFlight,
    handoffAutonomousShip: false,
    warnings: [...new Set(warnings)],
  };
}

/**
 * How this run checks lines when it runs in CI (`ci.lines` in stages.json,
 * BE-3860), or undefined outside CI. With `rerun`, a pass recorded earlier
 * for the tree is never taken: CI runs the lines.
 */
export function resolveCiLineCheck(definitionRoot: string, env: NodeJS.ProcessEnv = process.env): CiConfig['lines'] | undefined {
  return resolveCiConfig(definitionRoot, env)?.lines;
}

/** The `ci` block of stages.json (defaults filled in) when this run is in CI; undefined outside CI. */
function resolveCiConfig(definitionRoot: string, env: NodeJS.ProcessEnv = process.env): CiConfig | undefined {
  if (!isCi(env)) return undefined;
  try {
    return CiConfigSchema.parse(readStageRegistry(definitionRoot).ci ?? {});
  } catch {
    return CiConfigSchema.parse({});
  }
}

export interface RunLineGateOptions {
  repoPath: string;
  lineId?: string;
  station: string;
  agentId?: number;
  /** Run even when the program declares an opt-in env var that is not set. */
  force?: boolean;
  /** How to tell the caller to name a line when several are installed (default: the MCP argument). */
  lineHint?: LineHint;
  /** Run everything: no reuse of an earlier pass on the tree, or of a stage run earlier in the call. */
  rerun?: boolean;
  /**
   * Stage results already produced in this `har pipeline gate` call, by stage id
   * (`runLineGates` shares one across its lines). A stage found here is not
   * run again: its result counts for this line too, marked `reused`.
   */
  stageResults?: Map<string, LineGateStageResult>;
  /**
   * Gate runs the same command made moments ago (verify --full's `verify`
   * line): reused even when a stage says `reuse: false`.
   */
  freshGateRunIds?: string[];
  /**
   * Runs `har env verify` (RunService). The team's `verify` pipeline at a verify
   * station is run through it, so `har pipeline gate` records a verify the one way
   * `har env verify` does (staged logs, run id, trace link, proof). Required to
   * run that line; every caller passes `verifyLineRunner` from run-service.
   */
  runVerifyLine?: VerifyLineRunner;
}

/** Runs the team's `verify` pipeline as `har env verify` (RunService.runVerification), without the other required lines. */
export type VerifyLineRunner = (input: { repoPath: string; agentId: number; full: boolean }) => Promise<VerifyLineRunOutcome>;

export interface VerifyLineRunOutcome {
  /** The `verify` pipeline's gate run the verify recorded; absent when it produced no result. */
  gateRunId?: string;
  proof?: FactoryProofOutcome;
  proofNote?: FactoryProofOutcome;
  /** Why the verify produced no result (its error output). */
  error?: string;
}

export interface LineGateStageResult {
  stageId: string;
  fromStation: string;
  status: StageResult['status'] | 'skipped';
  /** The run record this stage produced; absent when it was skipped. */
  runId?: string;
  durationMs?: number;
  reason?: string;
  /** Produced by an earlier run (`runId` is that run), not by this gate run. */
  reused?: boolean;
}

export interface RunLineGateResult {
  /** Id of the `.har/line-gates/` record written for this gate run. */
  gateRunId: string;
  lineId: string;
  /** `team` or `personal`. */
  scope: LineScope;
  station: string;
  /** Cumulative set actually considered, in station order. */
  stages: LineGateStageResult[];
  pass: boolean;
  skipped: boolean;
  skipReason?: string;
  /**
   * Gate run reused instead of running anything: the line already passed this
   * station, or a later one, on the same working tree.
   */
  reusedFrom?: string;
  /**
   * Working-tree hash the result was recorded against
   * (`.har/validations/lines/<treeHash>.json`); absent outside a git checkout.
   */
  treeHash?: string;
  /** This run's Factory Commits proof (BE-3854); absent when proofs are off or nothing ran. */
  proof?: FactoryProofOutcome;
  /** The proof added to HEAD's note right away, because HEAD already has the tree. */
  proofNote?: FactoryProofOutcome;
}

const REASON_TAIL_LINES = 5;

/**
 * The checkout whose tree a gate's stages run on: the slot's worktree root (as
 * verify keys its validation record), else the root of the checkout the gate
 * ran in (a nested harness like control/ sits below it; the commit gate keys
 * there). A root without its own .har/ has no commit gate and nowhere ignored
 * to keep a result, so `repoPath` is returned and nothing is keyed for it.
 */
function gateCheckoutDir(repoPath: string, slot: ReturnType<typeof readSlotRegistry> | null): string {
  if (slot) {
    return resolveValidationCheckoutDir({
      worktreePath: slot.worktreePath,
      workDir: slot.workDir,
      harnessRoot: resolveHarnessRoot(repoPath),
    });
  }
  const topLevel = getCheckoutTopLevel(repoPath);
  return topLevel && fs.existsSync(getHarnessDir(topLevel)) ? topLevel : repoPath;
}

/**
 * The gate run in which the line passed `station`, or a later one (stations
 * are cumulative), on the checkout's current tree. Fail-open: any error means
 * no reuse, and the gate runs.
 */
function findPassOnTree(
  checkoutDir: string,
  program: LineProgram,
  lineId: string,
  station: string,
): string | undefined {
  try {
    if (!isCheckoutRoot(checkoutDir)) return undefined;
    const stationIds = program.stations.map((s) => s.id);
    const from = stationIds.indexOf(station);
    if (from < 0) return undefined;
    const results = findLineTreeResults(checkoutDir, computeWorktreeSnapshot(checkoutDir).treeHash);
    for (const id of stationIds.slice(from)) {
      const result = getLineStationResult(results, lineId, id);
      if (result?.status === 'pass') return result.gateRunId;
    }
  } catch {
    // fall through: run the gate
  }
  return undefined;
}

/** Whether the checkout's current tree has a passing validation, full when `full`. Fail-closed: no reuse. */
function validationStands(checkoutDir: string, full: boolean): boolean {
  const treeHash = treeHashOf(checkoutDir);
  const validation = treeHash ? findValidation(checkoutDir, treeHash) : undefined;
  return validation?.status === 'pass' && (!full || validation.full);
}

/** The checkout's working-tree hash, or undefined when it cannot be hashed. */
function treeHashOf(checkoutDir: string): string | undefined {
  try {
    return isCheckoutRoot(checkoutDir) ? computeWorktreeSnapshot(checkoutDir).treeHash : undefined;
  } catch {
    return undefined;
  }
}

/** Sessions that worked in the slot during the gate run, as a verify lists them. Never throws. */
function gateSessionRefs(
  harnessRoot: string,
  slot: ReturnType<typeof readSlotRegistry> | null,
  startedAt: string,
  finishedAt: string,
): FactoryRunSessionRef[] | undefined {
  if (!slot) return undefined;
  try {
    return verifySessionRefs({ harnessRoot, session: slot, runStartedAt: startedAt, runFinishedAt: finishedAt, env: process.env });
  } catch {
    return undefined;
  }
}

/**
 * Record a gate result against the tree of the checkout it ran in, so the
 * commit gate and `complete` can find it. Fail-open: a checkout that cannot
 * be hashed must never fail the gate.
 */
function recordGateTreeResult(input: {
  repoPath: string;
  checkoutDir: string;
  lineId: string;
  stationId: string;
  gate: Pick<RunLineGateResult, 'gateRunId' | 'scope' | 'pass' | 'skipped'>;
  finishedAt: string;
  attestationDigest?: string;
}): string | undefined {
  try {
    return recordLineTreeResult({
      checkoutDir: input.checkoutDir,
      harnessRoot: resolveHarnessRoot(input.repoPath),
      lineId: input.lineId,
      stationId: input.stationId,
      result: {
        status: input.gate.skipped ? 'skipped' : input.gate.pass ? 'pass' : 'fail',
        gateRunId: input.gate.gateRunId,
        scope: input.gate.scope,
        finishedAt: input.finishedAt,
        ...(input.attestationDigest ? { attestationDigest: input.attestationDigest } : {}),
      },
    })?.treeHash;
  } catch {
    return undefined;
  }
}

export interface RecordVerifyLineRunInput {
  /** The harness root (state: gate runs, slot registry). */
  repoPath: string;
  agentId: number;
  /** Where the verified definition lives (the slot work dir's own `.har/`, when it has one). */
  definitionRoot: string;
  /** The checkout whose tree was verified (the validation record's). */
  checkoutDir: string;
  lineId: string;
  station: string;
  verification: VerificationResult;
  /** The verify's run record: every stage of the gate points at it. */
  runId?: string;
  startedAt?: string;
}

/**
 * In a repo with the `verify` pipeline, a verify IS that line's gate at its station
 * (BE-3858): record it like `har pipeline gate` records a gate — a gate run under
 * `.har/line-gates/` and the line's result for the tree — so the commit gate,
 * `complete` and a later `har pipeline gate` (which reuses the pass) see it.
 * Returns the gate run id; never throws.
 */
export async function recordVerifyLineRun(input: RecordVerifyLineRunInput): Promise<string | undefined> {
  try {
    const program = readInstalledLineProgram(input.definitionRoot, input.lineId, 'team');
    if (!program) return undefined;
    const fromStation = new Map<string, string>();
    for (const stage of program.gate.stages) if (!fromStation.has(stage.id)) fromStation.set(stage.id, stage.fromStation);
    const slot = readSlotRegistry(input.repoPath, input.agentId);
    const checkout = slot?.workDir ?? input.checkoutDir;
    const gateRunId = crypto.randomUUID();
    const pass = input.verification.status === 'pass';
    const finishedAt = new Date().toISOString();
    const record = recordLineGateRun({
      gateRunId,
      lineId: input.lineId,
      stationId: input.station,
      scope: 'team',
      repoPath: input.repoPath,
      agentId: input.agentId,
      branch: slot?.branch ?? getCurrentBranch(checkout),
      headSha: getHeadSha(checkout),
      workUnitId: slot?.workUnitId,
      attemptId: slot?.attemptId,
      stages: input.verification.stages.map((step) => ({
        stageId: step.name,
        fromStation: fromStation.get(step.name) ?? input.station,
        status: step.pass ? 'pass' : 'fail',
        ...(input.runId ? { runId: input.runId } : {}),
        ...(typeof step.ms === 'number' ? { durationMs: step.ms } : {}),
        ...(!step.pass && step.output?.trim()
          ? { reason: step.output.trim().split('\n').slice(-REASON_TAIL_LINES).join('\n') }
          : {}),
      })),
      pass,
      skipped: false,
      startedAt: input.startedAt ?? finishedAt,
      finishedAt,
    });
    recordGateTreeResult({
      repoPath: input.repoPath,
      checkoutDir: input.checkoutDir,
      lineId: input.lineId,
      stationId: input.station,
      gate: { gateRunId, scope: 'team', pass, skipped: false },
      finishedAt,
    });
    await publishLineGateRun(record);
    return gateRunId;
  } catch {
    return undefined;
  }
}

/**
 * When a gate run of `lineId` at `station` is a verify: the team's `verify` pipeline
 * (while it is what verify runs, not a `verificationStages` list) at the station
 * `har env verify` runs up to, in a slot. `full` at the station `--full` runs.
 */
function verifyRunOf(
  definitionRoot: string,
  lineId: string,
  scope: LineScope,
  station: string,
  agentId: number | undefined,
): { full: boolean; agentId: number } | undefined {
  if (lineId !== VERIFY_LINE_ID || scope !== 'team' || agentId === undefined) return undefined;
  if (resolveVerifyLinePlan(definitionRoot, { full: true })?.station === station) return { full: true, agentId };
  if (resolveVerifyLinePlan(definitionRoot, { full: false })?.station === station) return { full: false, agentId };
  return undefined;
}

/**
 * Why a gate stage failed, so a caller need not open the run record: the
 * `output` field of the stage's JSON result (the stage script contract), else
 * the end of its stderr, where scripts print errors.
 */
function failureReason(result: StageResult): string | undefined {
  if (result.reason === 'timeout' && result.error) return result.error;
  const reported = (result as { output?: unknown }).output;
  const pick = (stream: string) =>
    result.logs.filter((log) => log.stream === stream && log.content?.trim()).pop()?.content;
  const text =
    (typeof reported === 'string' && reported.trim() ? reported : undefined) ??
    pick('stderr') ??
    pick('stdout') ??
    pick('combined');
  if (!text) return result.code !== undefined ? `exit code ${result.code}` : undefined;
  return text.trim().split('\n').slice(-REASON_TAIL_LINES).join('\n');
}

function resolveLineId(repoPath: string, station: string, lineHint: LineHint, lineId?: string): string {
  if (lineId) return lineId;
  const ids = listImplicitLineIds(repoPath);
  if (ids.length === 0) {
    throw new HarUsageError('No verification pipeline installed. Run "har pipeline create <id>" or "har pipeline add <spec>".');
  }
  if (ids.length > 1) {
    throw multipleLinesError(repoPath, ids, station, lineHint);
  }
  return ids[0];
}

/**
 * Run the cumulative gate for one station.
 *
 * Runs the tagged stages through `RunService.runStage` — the same executor and
 * the same `.har/runs/` records as any other stage, and never adds them to the
 * verify plan. The team's `verify` line at one of verify's stations is the
 * exception: it is a verify, so it runs through `har env verify`
 * (`options.runVerifyLine`).
 */
export async function runLineGate(options: RunLineGateOptions): Promise<RunLineGateResult> {
  const repoPath = path.resolve(options.repoPath);
  // With --agent, the line program and the stages it gates come from the slot
  // work dir's own harness when it has one (#611), as for verify; the gate
  // record and run records still land in the main checkout.
  const definitionRoot = resolveStageDefinitionRoot(repoPath, options.agentId);
  const lineId = resolveLineId(definitionRoot, options.station, options.lineHint ?? toolArgumentLineHint, options.lineId);
  const scope = locateInstalledLine(definitionRoot, lineId);
  const program = scope ? readInstalledLineProgram(definitionRoot, lineId, scope) : null;
  if (!scope || !program) {
    throw new HarUsageError(`Pipeline not installed: ${lineId}`);
  }

  const required = cumulativeGateStages(program, options.station);
  // The team's `verify` pipeline at one of verify's stations is a verify, whichever
  // command runs it: recorded like `har env verify` (validation, factory run,
  // `har-verify-full` proof at full), not as a line run with its own proof.
  const asVerify = verifyRunOf(definitionRoot, lineId, scope, options.station, options.agentId);
  const gateRunId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const lineContext = { lineId, stationId: options.station, gateRunId };

  // Recorded under .har/line-gates/, then sent to every receiver that takes line gate runs
  // (a team line's only; bounded and fail-open, like a verify's factory run).
  const persist = async (result: Omit<RunLineGateResult, 'gateRunId'>): Promise<RunLineGateResult> => {
    const slot =
      options.agentId !== undefined ? readSlotRegistry(repoPath, options.agentId) : null;
    const checkout = slot?.workDir ?? repoPath;
    const finishedAt = new Date().toISOString();
    const record = recordLineGateRun({
      gateRunId,
      lineId,
      stationId: options.station,
      scope,
      repoPath,
      agentId: options.agentId,
      branch: slot?.branch ?? getCurrentBranch(checkout),
      headSha: getHeadSha(checkout),
      workUnitId: slot?.workUnitId,
      attemptId: slot?.attemptId,
      stages: result.stages,
      pass: result.pass,
      skipped: result.skipped,
      skipReason: result.skipReason,
      reusedFrom: result.reusedFrom,
      startedAt,
      finishedAt,
    });
    const checkoutDir = gateCheckoutDir(repoPath, slot);
    const harnessRoot = resolveHarnessRoot(repoPath);
    // A reused pass keeps the proof of the run it reuses (same tree, same station).
    const reusedDigest = result.reusedFrom
      ? (() => {
          const earlier = getLineStationResult(
            findLineTreeResults(checkoutDir, treeHashOf(checkoutDir) ?? ''),
            lineId,
            options.station,
          );
          return earlier?.gateRunId === result.reusedFrom ? earlier.attestationDigest : undefined;
        })()
      : undefined;
    const treeHash = recordGateTreeResult({
      repoPath,
      checkoutDir,
      lineId,
      stationId: options.station,
      gate: { gateRunId, scope, pass: result.pass, skipped: result.skipped },
      finishedAt,
      ...(reusedDigest ? { attestationDigest: reusedDigest } : {}),
    });
    // Factory Commits proof of a run that ran something (BE-3854); off by default, never throws.
    const ran = treeHash && !result.skipped && !result.reusedFrom ? treeHash : undefined;
    // A run of the verify line is a verify (recorded by runVerifyLine), never a
    // line run with its own proof; only a reused pass of it gets here.
    if (asVerify) {
      await publishLineGateRun(record);
      return { gateRunId, ...result, ...(treeHash ? { treeHash } : {}) };
    }
    const kindById = new Map(registry.stages.map((stage) => [stage.id, stage.kind]));
    const policyDigest = ran ? lineProgramHash(program) : undefined;
    const proof =
      ran
        ? produceLineProof({
            harnessRoot,
            checkoutDir,
            treeHash: ran,
            gateRunId,
            lineId,
            stationId: options.station,
            required: required.map((stage) => stage.id),
            stages: result.stages,
            kindById,
            policyDigest,
            run: { startedAt, finishedAt },
            workUnit: slot?.workUnitId
              ? {
                  id: slot.workUnitId,
                  source: findWorkUnit(harnessRoot, slot.workUnitId)?.source,
                  attemptId: slot.attemptId,
                }
              : undefined,
          })
        : {};
    // Also sent as its own factory run, with its line and station (BE-3855).
    await publishLineGateRun(
      record,
      {},
      ran
        ? {
            harnessRoot,
            checkoutDir,
            treeHash: ran,
            required: required.map((stage) => stage.id),
            kindById,
            policyDigest,
            attestationDigest: proof.outcome?.status === 'attested' ? proof.outcome.digest : undefined,
            workDir: slot?.workDir,
            sessions: gateSessionRefs(harnessRoot, slot, startedAt, finishedAt),
          }
        : undefined,
    );
    return {
      gateRunId,
      ...result,
      ...(treeHash ? { treeHash } : {}),
      ...(proof.outcome ? { proof: proof.outcome } : {}),
      ...(proof.note ? { proofNote: proof.note } : {}),
    };
  };

  const registry = readStageRegistry(definitionRoot);
  const registeredIds = new Set(registry.stages.map((s) => s.id));
  // A stage that reads input outside the files (`reuse: false`) makes an
  // earlier pass on the same tree stale: such a line always runs.
  const readsOutsideTree = required.some(
    (stage) => registry.stages.find((s) => s.id === stage.id)?.reuse === false,
  );

  // Already passed here (or further) on this exact tree: run nothing. Only a
  // whole line is reused across calls, never a single stage — a stage can
  // depend on ignored output (dist/) an earlier stage left, which the tree
  // hash does not see. In CI (ci.lines "rerun") and for a stage that reads
  // outside the tree, only a run this same command just made counts
  // (freshGateRunIds: verify --full's `verify` pipeline), so nothing runs twice.
  const ciRerun = resolveCiLineCheck(definitionRoot) === 'rerun';
  if (!options.rerun) {
    const slot = options.agentId !== undefined ? readSlotRegistry(repoPath, options.agentId) : null;
    const reusedFrom = findPassOnTree(gateCheckoutDir(repoPath, slot), program, lineId, options.station);
    const earlier = reusedFrom
      ? listLineGateRuns(repoPath, { lineId }).find((run) => run.gateRunId === reusedFrom)
      : undefined;
    // The earlier run must have passed every stage this gate needs now: a
    // personal line's program (in ignored .har/local/) can gain a stage
    // without changing the tree. No record of it: run.
    const passedStages = new Set(earlier?.stages.filter((s) => s.status === 'pass').map((s) => s.stageId));
    const fresh = reusedFrom !== null && reusedFrom !== undefined && (options.freshGateRunIds ?? []).includes(reusedFrom);
    // A verify line's pass is reused only while the tree's validation still says
    // so: a quick verify after it replaced that record, and reusing would leave
    // the commit gate blocked with nothing recorded.
    const verifyStands =
      !asVerify || fresh || validationStands(gateCheckoutDir(repoPath, slot), asVerify.full);
    if (
      earlier &&
      required.every((stage) => passedStages.has(stage.id)) &&
      (fresh || (!ciRerun && !readsOutsideTree)) &&
      verifyStands
    ) {
      return await persist({
        lineId,
        scope,
        station: options.station,
        stages: earlier.stages.map((stage) => ({ ...stage, reused: true })),
        pass: true,
        skipped: false,
        reusedFrom,
      });
    }
  }

  if (program.gate.optInEnv && !options.force && process.env[program.gate.optInEnv] !== '1') {
    return await persist({
      lineId,
      scope,
      station: options.station,
      stages: required.map((stage) => ({
        stageId: stage.id,
        fromStation: stage.fromStation,
        status: 'skipped' as const,
        reason: `${program.gate.optInEnv} is not "1"`,
      })),
      pass: true,
      skipped: true,
      skipReason: `Gate is opt-in: set ${program.gate.optInEnv}=1 (or pass --force) to run it.`,
    });
  }

  // Stages that need a slot fail deep inside the runner with a bare "invalid
  // agent slot id"; say which stages and what to pass instead.
  if (options.agentId === undefined) {
    const needSlot = required
      .filter((stage) => registry.stages.find((s) => s.id === stage.id)?.requiresAgentId)
      .map((stage) => stage.id);
    if (needSlot.length > 0) {
      throw new HarUsageError(
        `Gate stage(s) ${needSlot.join(', ')} run in an agent slot — pass --agent <id> ` +
          `(har pipeline gate ${options.station} --pipeline ${lineId} --agent 1).`,
      );
    }
  }

  // The verify line at a verify station runs as `har env verify` does: one way
  // to record a verify (its gate run, validation, proof, factory run, trace).
  if (asVerify) {
    if (!options.runVerifyLine) {
      throw new Error(`Running the "${lineId}" line at "${options.station}" is a verify: runLineGate needs runVerifyLine.`);
    }
    const verified = await options.runVerifyLine({ repoPath, agentId: asVerify.agentId, full: asVerify.full });
    const run = verified.gateRunId
      ? listLineGateRuns(repoPath, { lineId }).find((record) => record.gateRunId === verified.gateRunId)
      : undefined;
    if (!run) {
      throw new Error(verified.error?.trim() || 'The verify produced no result.');
    }
    for (const stage of run.stages) options.stageResults?.set(stage.stageId, stage);
    const slot = readSlotRegistry(repoPath, asVerify.agentId);
    const treeHash = treeHashOf(gateCheckoutDir(repoPath, slot));
    return {
      gateRunId: run.gateRunId,
      lineId,
      scope,
      station: options.station,
      stages: run.stages,
      pass: run.pass,
      skipped: false,
      ...(treeHash ? { treeHash } : {}),
      ...(verified.proof ? { proof: verified.proof } : {}),
      ...(verified.proofNote ? { proofNote: verified.proofNote } : {}),
    };
  }

  const results: LineGateStageResult[] = [];
  let pass = true;

  for (const stage of required) {
    if (!registeredIds.has(stage.id)) {
      results.push({
        stageId: stage.id,
        fromStation: stage.fromStation,
        status: 'skipped',
        reason: 'stage is not registered in .har/stages.json',
      });
      pass = false;
      continue;
    }

    // Already run earlier in this call (a stage several lines share): count its result.
    const earlier = options.stageResults?.get(stage.id);
    if (earlier) {
      results.push({ ...earlier, fromStation: stage.fromStation, reused: true });
      if (earlier.status !== 'pass') pass = false;
      continue;
    }

    let result: StageResult;
    try {
      result = await runStage({
        repoPath,
        stageId: stage.id,
        agentId: options.agentId,
        trigger: 'cli',
        line: lineContext,
      });
    } catch (err) {
      // The run record is already finished as `error`; keep the gate record too.
      results.push({ stageId: stage.id, fromStation: stage.fromStation, status: 'error' });
      await persist({ lineId, scope, station: options.station, stages: results, pass: false, skipped: false });
      throw err;
    }
    const runId = (result.data as { runId?: unknown } | undefined)?.runId;
    const ran: LineGateStageResult = {
      stageId: stage.id,
      fromStation: stage.fromStation,
      status: result.status,
      ...(typeof runId === 'string' ? { runId } : {}),
      durationMs: result.durationMs,
      ...(result.status !== 'pass' ? { reason: failureReason(result) } : {}),
    };
    results.push(ran);
    options.stageResults?.set(stage.id, ran);
    if (result.status !== 'pass') {
      pass = false;
    }
  }

  return await persist({ lineId, scope, station: options.station, stages: results, pass, skipped: false });
}

/** Which lines `runLineGates` runs: the required ones, the named ones, or every team line. */
export type LineGateSelection = 'required' | 'named' | 'all';

export interface LineGateTarget {
  lineId: string;
  station: string;
  /** Team policy from `har pipeline require` — the commit gate checks these. */
  required: boolean;
}

export interface RunLineGatesOptions {
  repoPath: string;
  /** Lines to run; with none and no `all`, every required team line runs. */
  lineIds?: string[];
  /** Every team line, each to its last station. */
  all?: boolean;
  /** Station to run up to; only with exactly one named line (default: its last). */
  station?: string;
  agentId?: number;
  /** Run lines whose opt-in env var is not set. */
  force?: boolean;
  /** Run everything: no reuse of an earlier pass on the tree, or of a stage shared by several lines. */
  rerun?: boolean;
  /** See RunLineGateOptions.freshGateRunIds. */
  freshGateRunIds?: string[];
  /**
   * The `har pipeline gate` command (CLI, MCP): in CI, checking the required lines
   * when none is required fails instead of passing with nothing run. Internal
   * callers (verify --full, complete) check required lines as an extra and
   * leave it off.
   */
  requireLinesInCi?: boolean;
  /** See RunLineGateOptions.runVerifyLine. */
  runVerifyLine?: VerifyLineRunner;
}

/** A line that could not run at all (unknown line or station, a stage that needs --agent, …). */
export interface LineGateError {
  lineId: string;
  station: string;
  error: string;
}

export interface RunLineGatesResult {
  selection: LineGateSelection;
  targets: LineGateTarget[];
  /** One result per line that ran (or was skipped by its opt-in env var), in target order. */
  lines: RunLineGateResult[];
  errors: LineGateError[];
  /**
   * Every line that ran passed and none failed to run. A skipped line fails
   * the result only when it is required: a gate that did not run proves nothing.
   */
  pass: boolean;
  /** Set when there was nothing to run. */
  message?: string;
  /** The message is a warning: CI checked no required line, and `ci.requireLines` is off. */
  warning?: boolean;
  /** In CI: how lines are checked (`ci.lines`); `rerun` runs them all. */
  ciLines?: CiConfig['lines'];
}

function lastStationId(program: LineProgram): string {
  const last = program.stations[program.stations.length - 1];
  if (!last) throw new Error(`Pipeline "${program.id}" has no stations.`);
  return last.id;
}

/**
 * Lines a `runLineGates` call runs, in a stable order. Required and all-lines
 * selections only look at team lines: personal lines run only when named and
 * never count towards the gate.
 */
export function resolveLineGateTargets(
  definitionRoot: string,
  options: Pick<RunLineGatesOptions, 'lineIds' | 'all' | 'station'>,
): { selection: LineGateSelection; targets: LineGateTarget[] } {
  const named = [...new Set(options.lineIds ?? [])];
  if (options.all && named.length > 0) {
    throw new Error('Pass either --all or --pipeline, not both.');
  }
  if (options.station && named.length !== 1) {
    throw new Error('A station can only be given with exactly one --pipeline.');
  }
  const teamEntries = readAllLineLedgerEntries(definitionRoot).filter((entry) => entry.scope === 'team');
  const requiredStation = new Map(
    teamEntries.filter((entry) => entry.required).map((entry) => [entry.id, entry.required!.station]),
  );
  const programOf = (lineId: string): LineProgram => {
    const program = readInstalledLineProgram(definitionRoot, lineId);
    if (!program) throw new Error(`Pipeline not installed: ${lineId}`);
    return program;
  };

  if (named.length > 0) {
    return {
      selection: 'named',
      targets: named.map((lineId) => ({
        lineId,
        station: options.station ?? lastStationId(programOf(lineId)),
        required: requiredStation.has(lineId),
      })),
    };
  }
  if (options.all) {
    return {
      selection: 'all',
      targets: [...new Set(teamEntries.map((entry) => entry.id))].sort().map((lineId) => ({
        lineId,
        station: lastStationId(programOf(lineId)),
        required: requiredStation.has(lineId),
      })),
    };
  }
  return {
    selection: 'required',
    targets: [...requiredStation.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([lineId, station]) => ({ lineId, station, required: true })),
  };
}

/**
 * Run several lines' gates in one call: the required lines (default), the
 * named ones, or every team line. Every line runs even when an earlier one
 * fails, so one call reports everything to fix; each line still stops at its
 * first failing station. Each line goes through `runLineGate`, so it gets its
 * own gate record and per-tree result.
 */
export async function runLineGates(options: RunLineGatesOptions): Promise<RunLineGatesResult> {
  const repoPath = path.resolve(options.repoPath);
  const definitionRoot = resolveStageDefinitionRoot(repoPath, options.agentId);
  const { selection, targets } = resolveLineGateTargets(definitionRoot, options);
  const ciLines = resolveCiLineCheck(definitionRoot);

  if (targets.length === 0) {
    // CI checking the required lines checked nothing: a repo with none (still
    // on verificationStages, or nothing required) passes having run no stage.
    // A warning, unless `ci.requireLines` makes it a failure (opt-in, so a CI
    // step that passes today keeps passing).
    const ci = resolveCiConfig(definitionRoot);
    if (options.requireLinesInCi && ci && selection === 'required') {
      const onList = hasVerificationStagesList(readStageRegistry(definitionRoot));
      const fix = onList
        ? 'This repository still lists verificationStages: run "har env maintain" to move them to the required verify pipeline, and commit .har/.'
        : 'Mark the pipelines CI must pass with "har pipeline require <id>", or name them with --pipeline <id>.';
      return {
        selection,
        targets,
        lines: [],
        errors: [],
        pass: !ci.requireLines,
        message: ci.requireLines
          ? `CI (ci.requireLines): no required pipelines to check. ${fix}`
          : `CI: no required pipelines to check, so nothing ran. ${fix} Set "ci": { "requireLines": true } in .har/stages.json to fail here instead.`,
        ...(ci.requireLines ? {} : { warning: true }),
        ciLines: ci.lines,
      };
    }
    return {
      selection,
      targets,
      lines: [],
      errors: [],
      pass: true,
      message:
        selection === 'required'
          ? 'No required pipelines: nothing to run. Mark one with "har pipeline require <id>", or run pipelines with --pipeline <id> or --all.'
          : 'No team pipelines installed: nothing to run.',
      ...(ciLines ? { ciLines } : {}),
    };
  }

  const lines: RunLineGateResult[] = [];
  const errors: LineGateError[] = [];
  // A stage several lines share runs once per call (unless --rerun).
  const stageResults = options.rerun ? undefined : new Map<string, LineGateStageResult>();
  for (const target of targets) {
    try {
      lines.push(
        await runLineGate({
          repoPath,
          lineId: target.lineId,
          station: target.station,
          agentId: options.agentId,
          force: options.force,
          rerun: options.rerun,
          stageResults,
          freshGateRunIds: options.freshGateRunIds,
          runVerifyLine: options.runVerifyLine,
        }),
      );
    } catch (err) {
      errors.push({ lineId: target.lineId, station: target.station, error: (err as Error).message });
    }
  }

  const requiredIds = new Set(targets.filter((t) => t.required || selection === 'required').map((t) => t.lineId));
  const pass =
    errors.length === 0 &&
    lines.every((line) => (line.skipped ? !requiredIds.has(line.lineId) : line.pass));
  return { selection, targets, lines, errors, pass, ...(ciLines ? { ciLines } : {}) };
}

/** Scaffold a project-owned line at `.har/lines/<id>/`. */
export function createLineBundle(
  repoPath: string,
  options: CreateLineOptions,
): CreateLineResult {
  const result = createLine(repoPath, options);
  markDirty(repoPath);
  if (result.scope === 'team') queueFactoryLines(repoPath);
  return result;
}

/** Install a line bundle (path → git → bundled id → npm). */
export function addLine(
  repoPath: string,
  spec: string,
  options: ApplyLineOptions = {},
): ApplyLineResult {
  const result = applyLine(repoPath, spec, options);
  markDirty(repoPath);
  // The team's full line list changed (installed, or reinstalled with --force): Kerno gets it.
  if (result.scope === 'team') queueFactoryLines(repoPath);
  return result;
}

/**
 * Share a personal line with the team: move it from `.har/local/` into the
 * committed `.har/lines/`, `.har/stages.json` and `.har/lines.json`. One way
 * only — there is no demote.
 */
export function promoteLine(repoPath: string, lineId: string): PromoteLineResult {
  const result = promoteLineInRepo(repoPath, lineId);
  queueFactoryLines(repoPath);
  return result;
}

export type { PromoteLineResult };

/**
 * Mark a team line as required up to `station` (default: its last station).
 * The policy is committed in `.har/lines.json`; CI checks it, nothing runs here.
 */
export function requireLine(repoPath: string, lineId: string, station?: string): RequireLineResult {
  const result = requireLineInRepo(repoPath, lineId, station);
  queueFactoryLines(repoPath);
  return result;
}

/** Drop a team line's required policy (no-op when it was not required). */
export function unrequireLine(repoPath: string, lineId: string): UnrequireLineResult {
  const result = unrequireLineInRepo(repoPath, lineId);
  if (result.previousStation !== undefined) queueFactoryLines(repoPath);
  return result;
}

export type { RequireLineResult, UnrequireLineResult };

/** How to run every station of a line at once: its last station's cumulative gate. */
export interface LineRunAll {
  station: string;
  /** True when the program declares an opt-in env var; running it on purpose bypasses that. */
  force: boolean;
  command: string;
}

/**
 * Slot to name in a gate command: the slot that was just verified, a
 * `<slot>` placeholder when a gate stage runs in a slot, or none.
 */
type GateSlot = number | '<slot>' | undefined;

function gateSlot(
  registry: ReturnType<typeof readStageRegistry>,
  program: LineProgram,
  agentId?: number,
): GateSlot {
  if (agentId !== undefined) return agentId;
  const needsSlot = program.gate.stages.some((gateStage) => {
    const stage = registry.stages.find((s) => s.id === gateStage.id);
    return stage !== undefined && stageRequiresAgentId(stage);
  });
  return needsSlot ? '<slot>' : undefined;
}

function gateCommand(lineId: string, station: string, slot: GateSlot, force: boolean): string {
  const agent = slot === undefined ? '' : ` --agent ${slot}`;
  return `har pipeline gate ${station} --pipeline ${lineId}${agent}${force ? ' --force' : ''}`;
}

function lineRunAll(lineId: string, program: LineProgram, slot: GateSlot): LineRunAll | undefined {
  const last = program.stations[program.stations.length - 1];
  if (!last) return undefined;
  const force = program.gate.optInEnv !== null;
  return { station: last.id, force, command: gateCommand(lineId, last.id, slot, force) };
}

/** One installed line in `har pipeline list` / `har_pipeline_list`. */
export interface LineListEntry {
  lineId: string;
  title: string;
  /** `team` or `personal`; absent only for an unreadable line found in neither ledger. */
  scope?: LineScope;
  description?: string;
  /** Team policy from `har pipeline require`: the gate must be green up to this station. */
  required?: LineRequired;
  stationIds: string[];
  /** First station that is not green; undefined when every station is green. */
  nextStationId?: string;
  allGreen: boolean;
  optInEnv: string | null;
  runAll?: LineRunAll;
  /** Set when the line's program cannot be read; nothing else about it is known. */
  unreadable?: string;
}

/** A line this repo could install but has not. */
export interface AvailableLine {
  lineId: string;
  source: 'bundled' | 'local';
  /** For a `local` line: the home it was authored in (install it with that scope). */
  scope?: LineScope;
}

export interface LineList {
  installed: LineListEntry[];
  available: AvailableLine[];
}

export interface ListLinesOptions {
  /** Run commands target this slot. */
  agentId?: number;
  /** Only lines in this scope (bundled lines stay available: they install in either). */
  scope?: LineScope;
}

/**
 * Installed lines with what an agent needs to decide whether to run one, plus
 * lines available to install. Never throws on a broken line: it is listed as
 * `unreadable` so one bad file cannot hide the others. With `agentId`, run
 * commands target that slot.
 */
export function listLines(repoPath: string, options: ListLinesOptions = {}): LineList {
  const resolved = path.resolve(repoPath);
  const registry = readStageRegistry(resolved);
  const ledgerEntries = readAllLineLedgerEntries(resolved);
  const ledgerIds = new Set(ledgerEntries.map((l) => l.id));
  const ledgerScope = (lineId: string): LineScope | undefined =>
    ledgerEntries.find((l) => l.id === lineId)?.scope;
  const unreadable = (lineId: string, reason: string): LineListEntry => ({
    ...unreadableEntry(lineId, reason),
    ...(ledgerScope(lineId) ? { scope: ledgerScope(lineId) } : {}),
  });
  const personalLocalIds = new Set(listLocalLineIds(resolved, 'personal'));
  const localIds = [...listLocalLineIds(resolved, 'team'), ...personalLocalIds];
  const installed: LineListEntry[] = [];
  const available: AvailableLine[] = [];

  for (const lineId of [...new Set([...ledgerIds, ...localIds])].sort()) {
    let program: LineProgram | null;
    try {
      program = readInstalledLineProgram(resolved, lineId);
    } catch (err: unknown) {
      installed.push(unreadable(lineId, `cannot read line.json: ${(err as Error).message}`));
      continue;
    }
    if (!program) {
      if (ledgerIds.has(lineId)) {
        installed.push(unreadable(lineId, 'line.json is missing or invalid'));
      } else {
        available.push({
          lineId,
          source: 'local',
          scope: personalLocalIds.has(lineId) ? 'personal' : 'team',
        });
      }
      continue;
    }
    let nextStationId: string | undefined;
    let required: LineRequired | undefined;
    try {
      ({ nextStationId, required } = getLineStatus(resolved, lineId));
    } catch (err: unknown) {
      installed.push(unreadable(lineId, (err as Error).message));
      continue;
    }
    installed.push({
      lineId,
      title: program.title,
      // The program read above already ruled out a scope clash.
      scope: locateInstalledLine(resolved, lineId) ?? 'team',
      description: program.description,
      ...(required ? { required } : {}),
      stationIds: program.stations.map((s) => s.id),
      nextStationId,
      allGreen: nextStationId === undefined,
      optInEnv: program.gate.optInEnv,
      runAll: lineRunAll(lineId, program, gateSlot(registry, program, options.agentId)),
    });
  }

  const known = new Set([...installed, ...available].map((l) => l.lineId));
  for (const lineId of listBundledLineIds()) {
    if (!known.has(lineId)) available.push({ lineId, source: 'bundled' });
  }
  if (!options.scope) return { installed, available };
  // An unreadable line in neither ledger has no known scope: keep it visible.
  return {
    installed: installed.filter((l) => l.scope === options.scope || (l.unreadable && !l.scope)),
    available: available.filter((l) => l.source === 'bundled' || l.scope === options.scope),
  };
}

function unreadableEntry(lineId: string, reason: string): LineListEntry {
  return {
    lineId,
    title: lineId,
    stationIds: [],
    allGreen: false,
    optInEnv: null,
    unreadable: reason,
  };
}

export interface LineDescriptionStation {
  id: string;
  title: string;
  description?: string;
  /** Cumulative gate stages required at this station. */
  gateStageIds: string[];
  green: boolean;
  work?: LineStation['work'];
}

export interface LineDescriptionGateStage {
  id: string;
  fromStation: string;
  description?: string;
  registered: boolean;
  /** Status of the latest run record, if the stage ever ran. */
  lastRunStatus?: string;
}

/** `har pipeline describe` / `har_pipeline_describe`: what a line checks and how to run it. */
export interface LineDescription {
  lineId: string;
  title: string;
  /** `team` (committed `.har/lines/`) or `personal` (gitignored `.har/local/lines/`). */
  scope: LineScope;
  description?: string;
  programPath: string;
  source?: string;
  /** Team policy from `har pipeline require`: the gate must be green up to this station. */
  required?: LineRequired;
  optInEnv: string | null;
  stations: LineDescriptionStation[];
  gateStages: LineDescriptionGateStage[];
  nextStationId?: string;
  allGreen: boolean;
  runAll?: LineRunAll;
  /** Per-station command template; replace <station> with a station id. */
  runStationCommand: string;
  /** Line stages registered in .har/stages.json (and kept off the verify plan). */
  registeredStageIds: string[];
  /** Line stages that leaked onto verificationStages — doctor fails on these. */
  verifyLeaks: string[];
  slotsInFlight: LineSlotInFlight[];
  warnings: string[];
}

/** An installed line whose program cannot be read. */
export interface UnreadableLine {
  lineId: string;
  unreadable: string;
}

export function describeLine(repoPath: string, lineId: string): LineDescription {
  const resolved = path.resolve(repoPath);
  const status = getLineStatus(resolved, lineId);
  // getLineStatus has already proven the program exists and parses.
  const program = readInstalledLineProgram(resolved, lineId) as LineProgram;
  const registry = readStageRegistry(resolved);
  const registered = new Map(registry.stages.map((s) => [s.id, s]));
  const extraDescriptions = new Map(
    program.extraStages.map((s) => [s.id, s.description] as const),
  );
  const gateStageIds = [...new Set(program.gate.stages.map((s) => s.id))];
  const runStatuses = latestRunStatusByStage(resolved, gateStageIds);
  const stationStatus = new Map(status.stations.map((s) => [s.id, s]));

  const force = program.gate.optInEnv !== null;
  const slot = gateSlot(registry, program);
  return {
    lineId,
    title: program.title,
    scope: status.scope,
    description: program.description,
    programPath: status.programPath,
    source: status.source,
    ...(status.required ? { required: status.required } : {}),
    optInEnv: program.gate.optInEnv,
    stations: program.stations.map((station) => ({
      id: station.id,
      title: station.title,
      description: station.description,
      gateStageIds: stationStatus.get(station.id)?.requiredStageIds ?? [],
      green: stationStatus.get(station.id)?.green ?? false,
      work: station.work,
    })),
    gateStages: program.gate.stages.map((stage) => ({
      id: stage.id,
      fromStation: stage.fromStation,
      description: registered.get(stage.id)?.description ?? extraDescriptions.get(stage.id),
      registered: registered.has(stage.id),
      lastRunStatus: runStatuses.get(stage.id),
    })),
    nextStationId: status.nextStationId,
    allGreen: status.nextStationId === undefined,
    runAll: lineRunAll(lineId, program, slot),
    runStationCommand: gateCommand(lineId, '<station>', slot, force),
    registeredStageIds: status.registeredStageIds,
    verifyLeaks: status.verifyLeaks,
    slotsInFlight: status.slotsInFlight,
    warnings: status.warnings,
  };
}

/**
 * Every installed line, described. A line that cannot be read is returned as
 * `unreadable` instead of failing the others.
 */
export function describeLines(repoPath: string): Array<LineDescription | UnreadableLine> {
  return listLines(repoPath).installed.map((entry) => {
    if (entry.unreadable) return { lineId: entry.lineId, unreadable: entry.unreadable };
    try {
      return describeLine(repoPath, entry.lineId);
    } catch (err: unknown) {
      return { lineId: entry.lineId, unreadable: (err as Error).message };
    }
  });
}
