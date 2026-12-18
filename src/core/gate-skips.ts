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
 * The pre-commit worker's mark that the gate ran for the commit being made:
 * `<git-dir>/har-gate-ran` (per worktree). The post-commit hook takes it; a
 * commit without one, while the pre-commit hook is wired, was made with
 * `git commit --no-verify`.
 */
export const GATE_RAN_MARKER = 'har-gate-ran';

/**
 * A mark older than this belongs to an earlier commit attempt that never
 * finished (aborted at the message, a failing later hook), not to this commit.
 */
export const GATE_RAN_MARKER_MAX_AGE_MS = 60 * 60_000;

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

/** Pre-commit worker: mark that the gate ran for the commit being made. Never throws. */
export function markGateRan(checkout: string, now: Date = new Date()): void {
  try {
    const file = gateRanMarkerPath(checkout);
    if (file) fs.writeFileSync(file, `${now.toISOString()}\n`);
  } catch {
    // a missing mark only risks a false --no-verify record, never a failed commit
  }
}

/**
 * Post-commit: whether the gate ran for this commit, removing the mark either
 * way so the next commit starts without one. Never throws.
 */
export function takeGateRanMarker(checkout: string, now: Date = new Date()): boolean {
  try {
    const file = gateRanMarkerPath(checkout);
    if (!file || !fs.existsSync(file)) return false;
    const at = Date.parse(fs.readFileSync(file, 'utf8').trim());
    fs.rmSync(file, { force: true });
    return !Number.isNaN(at) && now.getTime() - at <= GATE_RAN_MARKER_MAX_AGE_MS;
  } catch {
    return false;
  }
}
