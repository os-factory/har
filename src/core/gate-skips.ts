import * as fs from 'fs';
import * as path from 'path';
import { getHarnessDir } from '../harness/manifest';
import { CommitGateSkip, CommitGateSkipSchema } from '../harness/schema';
import { run } from '../utils/shell';
import { ensureHarnessSubdirIgnored } from './gitignore';
import { markDirty } from './sync-context';

/**
 * Commits made past the commit gate (BE-3893) —
 * `.har/gate-skips/YYYY-MM-DD/<commitSha>.json`.
 *
 * Stored like line gate runs: under the harness root (the main checkout for
 * HAR worktree slots), never in the session worktree, so a backfill reads them
 * from the same place it reads `.har/runs/`.
 */
export const GATE_SKIPS_DIR = 'gate-skips';

/**
 * The pre-commit worker's mark that the gate let the commit being made through:
 * `<git-dir>/har-gate-ran` (per worktree), `{ at, skipped }`. Written only when
 * the check passes (a blocked commit clears it); `skipped` says the gate would
 * have warned or blocked and `HAR_SKIP_GATE=1` took the commit past it. The
 * post-commit hook takes it; a commit without one, while the pre-commit hook is
 * wired, was made with `git commit --no-verify`.
 */
export const GATE_RAN_MARKER = 'har-gate-ran';

/**
 * A mark older than this belongs to an earlier commit attempt that never
 * finished (aborted at the message, or a later pre-commit hook such as
 * lint-staged failed), not to this commit. Short, so a `--no-verify` retry
 * after such an attempt is still caught unless it follows within minutes.
 */
export const GATE_RAN_MARKER_MAX_AGE_MS = 10 * 60_000;

export interface GateRanMark {
  /** The pre-commit gate let this commit through. */
  ran: boolean;
  /** …because `HAR_SKIP_GATE=1` took it past a warning or a block. */
  skipped: boolean;
}

function getGateSkipsDir(harnessRoot: string): string {
  return path.join(getHarnessDir(harnessRoot), GATE_SKIPS_DIR);
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export type RecordGateSkipInput = Pick<
  CommitGateSkip,
  | 'commitSha'
  | 'tree'
  | 'via'
  | 'reason'
  | 'branch'
  | 'authorName'
  | 'authorEmail'
  | 'committedAt'
  | 'recordedAt'
  | 'repoPath'
  | 'harnessRoot'
  | 'agentId'
  | 'workUnitId'
  | 'attemptId'
>;

/** Write (or overwrite) the record of a commit made past the gate. */
export function recordGateSkip(input: RecordGateSkipInput): CommitGateSkip {
  const gatesDir = getGateSkipsDir(input.harnessRoot);
  ensureHarnessSubdirIgnored(input.harnessRoot, GATE_SKIPS_DIR);
  const at = new Date(input.committedAt);
  const day = Number.isNaN(at.getTime()) ? new Date() : at;
  const relativePath = path.join(
    `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`,
    `${input.commitSha}.json`,
  );
  const record = CommitGateSkipSchema.parse({ ...input, relativePath });
  const filePath = path.join(gatesDir, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`);
  markDirty(record.repoPath);
  return record;
}

function collectFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(full));
    else if (entry.name.endsWith('.json')) files.push(full);
  }
  return files;
}

/** Commits made past the gate in a harness, newest first. Unreadable files are skipped. */
export function listGateSkips(harnessRoot: string): CommitGateSkip[] {
  const records: CommitGateSkip[] = [];
  for (const file of collectFiles(getGateSkipsDir(harnessRoot))) {
    try {
      const parsed = CommitGateSkipSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (parsed.success) records.push(parsed.data);
    } catch {
      continue;
    }
  }
  return records.sort((a, b) => b.committedAt.localeCompare(a.committedAt));
}

function gateRanMarkerPath(checkout: string): string | undefined {
  const result = run(`git rev-parse --git-path ${GATE_RAN_MARKER}`, { cwd: checkout });
  return result.code === 0 && result.stdout.trim() ? path.resolve(checkout, result.stdout.trim()) : undefined;
}

/** Pre-commit worker, on a passing check: mark that the gate let this commit through. Never throws. */
export function markGateRan(checkout: string, options: { skipped?: boolean; now?: Date } = {}): void {
  try {
    const file = gateRanMarkerPath(checkout);
    const at = (options.now ?? new Date()).toISOString();
    if (file) fs.writeFileSync(file, `${JSON.stringify({ at, skipped: options.skipped === true })}\n`);
  } catch {
    // a missing mark only risks a false --no-verify record, never a failed commit
  }
}

/** Pre-commit worker, on a blocked commit: drop any earlier mark, so a `--no-verify` retry is caught. Never throws. */
export function clearGateRanMarker(checkout: string): void {
  try {
    const file = gateRanMarkerPath(checkout);
    if (file) fs.rmSync(file, { force: true });
  } catch {
    // best effort
  }
}

/**
 * Post-commit: what the pre-commit gate said about this commit, removing the
 * mark either way so the next commit starts without one. Never throws.
 */
export function takeGateRanMarker(checkout: string, now: Date = new Date()): GateRanMark {
  const none: GateRanMark = { ran: false, skipped: false };
  try {
    const file = gateRanMarkerPath(checkout);
    if (!file || !fs.existsSync(file)) return none;
    const raw = fs.readFileSync(file, 'utf8');
    fs.rmSync(file, { force: true });
    const parsed = JSON.parse(raw) as { at?: unknown; skipped?: unknown };
    const at = typeof parsed.at === 'string' ? Date.parse(parsed.at) : NaN;
    if (Number.isNaN(at) || now.getTime() - at > GATE_RAN_MARKER_MAX_AGE_MS) return none;
    return { ran: true, skipped: parsed.skipped === true };
  } catch {
    return none;
  }
}
