import * as fs from 'fs';
import * as path from 'path';
import { resolveRecordCheckout } from '../harness/manifest';
import { readAllLineLedgerEntries } from '../harness/line-ledger';
import { readInstalledLineProgram } from '../harness/lines';
import {
  LineTreeResults,
  LineTreeResultsSchema,
  type LineTreeStationResult,
} from '../harness/schema';
import { computeWorktreeSnapshot, isCheckoutRoot } from './change-batch';
import { ensureValidationsIgnored, findValidation, VALIDATIONS_DIR } from './validations';
import { resolveVerifyLinePlan, VERIFY_FULL_STATION, VERIFY_LINE_ID } from '../harness/verify-line';
import { markDirty } from './sync-context';

/**
 * Line results per tree — `.har/validations/lines/<treeHash>.json`.
 *
 * Each `har pipeline gate` run records its line and station result against the
 * working-tree hash of the checkout it ran in, the same key a verify's
 * validation record uses. The commit gate and `complete` read it to ask
 * whether the required lines passed on exactly this tree. Lives under
 * `validations/`, so it is gitignored with the validation records and never
 * perturbs the tree hash it keys.
 */
export const LINE_RESULTS_DIR = 'lines';

function getLineResultsDir(checkoutDir: string): string {
  return path.join(resolveRecordCheckout(checkoutDir), '.har', VALIDATIONS_DIR, LINE_RESULTS_DIR);
}

function lineResultsPath(checkoutDir: string, treeHash: string): string {
  return path.join(getLineResultsDir(checkoutDir), `${treeHash}.json`);
}

function writeResults(checkoutDir: string, results: LineTreeResults): void {
  const file = lineResultsPath(checkoutDir, results.treeHash);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
}

export function findLineTreeResults(checkoutDir: string, treeHash: string): LineTreeResults | undefined {
  const file = lineResultsPath(checkoutDir, treeHash);
  if (!fs.existsSync(file)) return undefined;
  try {
    return LineTreeResultsSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

/** A line's recorded result at one station of a tree, if any. */
export function getLineStationResult(
  results: LineTreeResults | undefined,
  lineId: string,
  stationId: string,
): LineTreeStationResult | undefined {
  return results?.lines[lineId]?.stations[stationId];
}

/** Where a required line stands on a tree. */
export type RequiredLineState =
  /** Passed at its required station or a later one (stations are cumulative). */
  | 'passed'
  /** Ran at its required station (or later) and failed. */
  | 'failed'
  /** Skipped there because its opt-in env var was unset: it did not run. */
  | 'skipped'
  /** Passed only at an earlier station than the required one. */
  | 'earlier-station'
  | 'not-run'
  /** Its program cannot be read, or the required station is not one of its stations. */
  | 'unknown-station';

export interface RequiredLineStatus {
  lineId: string;
  requiredStation: string;
  state: RequiredLineState;
  /** Station whose result decided the state, when there was one. */
  station?: string;
  gateRunId?: string;
}

export interface RequiredLinesCheck {
  lines: RequiredLineStatus[];
  /** True when every required line passed (vacuously true with none). */
  satisfied: boolean;
}

/**
 * Whether every required team line (`har pipeline require`, read from
 * `definitionRoot`) passed on `treeHash`, from the line results recorded for
 * the tree in `recordCheckout`. A pass at a later station than the required
 * one counts: a station's gate includes every earlier station's stages.
 */
export function checkRequiredLines(
  definitionRoot: string,
  recordCheckout: string,
  treeHash: string,
): RequiredLinesCheck {
  const required = readAllLineLedgerEntries(definitionRoot)
    .filter((entry) => entry.scope === 'team' && entry.required)
    .sort((a, b) => a.id.localeCompare(b.id));
  if (required.length === 0) return { lines: [], satisfied: true };

  const results = findLineTreeResults(recordCheckout, treeHash);
  const lines = required.map((entry): RequiredLineStatus => {
    const requiredStation = entry.required!.station;
    const base = { lineId: entry.id, requiredStation };
    let stationIds: string[];
    try {
      stationIds = readInstalledLineProgram(definitionRoot, entry.id, 'team')?.stations.map((s) => s.id) ?? [];
    } catch {
      stationIds = [];
    }
    const requiredIndex = stationIds.indexOf(requiredStation);
    if (requiredIndex < 0) return { ...base, state: 'unknown-station' };

    type Recorded = { station: string; result: LineTreeStationResult };
    const recorded = (ids: string[]): Recorded[] =>
      ids
        .map((station) => ({ station, result: getLineStationResult(results, entry.id, station) }))
        .filter((r): r is Recorded => r.result !== undefined);
    const decide = (state: RequiredLineState, r: Recorded): RequiredLineStatus => ({
      ...base,
      state,
      station: r.station,
      gateRunId: r.result.gateRunId,
    });
    const atOrAfter = recorded(stationIds.slice(requiredIndex));
    const pass = atOrAfter.find((r) => r.result.status === 'pass');
    if (pass) return decide('passed', pass);
    // Moving to the verify line (BE-3859): a tree that passed a full verify before the
    // repo moved to the verify line has a validation record but no line
    // result. The line runs what the list ran, so that full pass stands for
    // the line passing up to `full` — never for a station after it. Only while
    // the line is the verify plan: next to a verificationStages list, verify
    // runs the list, so its full pass says nothing about the line's stages.
    // Read from `definitionRoot`'s working files, as verify reads them: a slot's
    // own `.har/` when its branch has one, else the launching checkout's.
    const fullIndex = stationIds.indexOf(VERIFY_FULL_STATION);
    if (
      entry.id === VERIFY_LINE_ID &&
      atOrAfter.length === 0 &&
      fullIndex >= requiredIndex &&
      resolveVerifyLinePlan(definitionRoot, { full: true }) !== undefined
    ) {
      const validation = findValidation(recordCheckout, treeHash);
      if (validation?.status === 'pass' && validation.full) {
        return { ...base, state: 'passed', station: VERIFY_FULL_STATION };
      }
    }
    const fail = atOrAfter.find((r) => r.result.status === 'fail');
    if (fail) return decide('failed', fail);
    const skipped = atOrAfter.find((r) => r.result.status === 'skipped');
    if (skipped) return decide('skipped', skipped);
    const earlier = recorded(stationIds.slice(0, requiredIndex)).find((r) => r.result.status === 'pass');
    if (earlier) return decide('earlier-station', earlier);
    return { ...base, state: 'not-run' };
  });
  return { lines, satisfied: lines.every((line) => line.state === 'passed') };
}

const UNMET: Record<Exclude<RequiredLineState, 'passed'>, (line: RequiredLineStatus) => string> = {
  failed: (l) => `FAILED at ${l.station}${l.gateRunId ? ` (gate run ${l.gateRunId.slice(0, 8)})` : ''}`,
  skipped: (l) => `skipped at ${l.station}: its opt-in env var was not set (run it with --force)`,
  'earlier-station': (l) => `only passed up to ${l.station}`,
  'not-run': () => 'not run on this exact tree',
  'unknown-station': () => 'the required station is not one of its stations (fix .har/lines.json)',
};

/** One line per required line that has not passed, for the commit gate and `complete`. */
export function describeUnmetRequiredLines(check: RequiredLinesCheck): string[] {
  return check.lines
    .filter((line) => line.state !== 'passed')
    .map(
      (line) =>
        `${line.lineId} (required at ${line.requiredStation}): ${UNMET[line.state as Exclude<RequiredLineState, 'passed'>](line)}`,
    );
}

export interface RecordLineTreeResultInput {
  /** Checkout the gate ran in (the slot worktree, or the main checkout). */
  checkoutDir: string;
  /** Main checkout: gets a mirror copy when the record lives elsewhere. */
  harnessRoot: string;
  lineId: string;
  stationId: string;
  result: LineTreeStationResult;
}

/**
 * Snapshot the checkout's working tree and record the line's result at the
 * station for that tree. Other lines and stations already recorded for the
 * tree are kept. Returns undefined when `checkoutDir` is not a git checkout
 * root (nothing to key the result by).
 */
export function recordLineTreeResult(input: RecordLineTreeResultInput): LineTreeResults | undefined {
  if (!isCheckoutRoot(input.checkoutDir)) return undefined;

  ensureValidationsIgnored(input.checkoutDir);
  ensureValidationsIgnored(input.harnessRoot);
  const snapshot = computeWorktreeSnapshot(input.checkoutDir);
  const existing = findLineTreeResults(input.checkoutDir, snapshot.treeHash);
  const lines = { ...(existing?.lines ?? {}) };
  lines[input.lineId] = {
    stations: { ...(lines[input.lineId]?.stations ?? {}), [input.stationId]: input.result },
  };

  const results = LineTreeResultsSchema.parse({
    treeHash: snapshot.treeHash,
    headSha: snapshot.headSha,
    branch: snapshot.branch,
    lines,
    updatedAt: new Date().toISOString(),
  });

  writeResults(input.checkoutDir, results);
  if (path.resolve(input.harnessRoot) !== path.resolve(resolveRecordCheckout(input.checkoutDir))) {
    writeResults(input.harnessRoot, results);
  }
  markDirty(input.checkoutDir);
  return results;
}

export interface SetLineStationAttestationInput {
  checkoutDir: string;
  harnessRoot: string;
  treeHash: string;
  lineId: string;
  stationId: string;
  /** Only the result this gate run recorded gets the digest. */
  gateRunId: string;
  attestationDigest: string;
}

/**
 * Store the digest of a line run's Factory Commits proof on the result it
 * recorded for the tree (BE-3854), in the checkout's record and its mirror.
 * Does nothing when a later run replaced that result. Never throws.
 */
export function setLineStationAttestationDigest(input: SetLineStationAttestationInput): void {
  try {
    const existing = findLineTreeResults(input.checkoutDir, input.treeHash);
    const current = existing?.lines[input.lineId]?.stations[input.stationId];
    if (!existing || !current || current.gateRunId !== input.gateRunId) return;
    const results = LineTreeResultsSchema.parse({
      ...existing,
      lines: {
        ...existing.lines,
        [input.lineId]: {
          stations: {
            ...existing.lines[input.lineId].stations,
            [input.stationId]: { ...current, attestationDigest: input.attestationDigest },
          },
        },
      },
    });
    writeResults(input.checkoutDir, results);
    if (path.resolve(input.harnessRoot) !== path.resolve(resolveRecordCheckout(input.checkoutDir))) {
      writeResults(input.harnessRoot, results);
    }
  } catch {
    // the proof file is still there; only the commit note will miss it
  }
}
