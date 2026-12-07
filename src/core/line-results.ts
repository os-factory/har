import * as fs from 'fs';
import * as path from 'path';
import { resolveRecordCheckout } from '../harness/manifest';
import {
  LineTreeResults,
  LineTreeResultsSchema,
  type LineTreeStationResult,
} from '../harness/schema';
import { computeWorktreeSnapshot, isCheckoutRoot } from './change-batch';
import { ensureValidationsIgnored, VALIDATIONS_DIR } from './validations';
import { markDirty } from './sync-context';

/**
 * Line results per tree — `.har/validations/lines/<treeHash>.json`.
 *
 * Each `har line gate` run records its line and station result against the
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
