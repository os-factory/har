import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  FactoryRunSessionRef,
  FactoryRunStageResult,
  ValidationRecord,
  ValidationRecordSchema,
} from '../harness/schema';
import { resolveRecordCheckout } from '../harness/manifest';
import { computeWorktreeSnapshot, isCheckoutRoot } from './change-batch';
import { recordCommitBinding } from './commit-bindings';
import { mergeSessionRefs } from './session-context';
import { ensureHarnessSubdirIgnored } from './gitignore';
import { markDirty } from './sync-context';

export const VALIDATIONS_DIR = 'validations';

/**
 * Pick the git checkout root to snapshot for a validation record.
 * Nested harnesses (e.g. `control/`) often set workDir to a subdirectory;
 * prefer the linked worktree root when present.
 */
export function resolveValidationCheckoutDir(input: {
  worktreePath?: string;
  workDir?: string;
  harnessRoot: string;
}): string {
  const candidates = [input.worktreePath, input.workDir, input.harnessRoot].filter(
    (value): value is string => Boolean(value),
  );
  return candidates.find(isCheckoutRoot) ?? candidates[0] ?? input.harnessRoot;
}

/** Records live in the checkout's own `.har/` — or, for a slot of an uncommitted harness, the launching checkout's. */
function getValidationsDir(checkoutDir: string): string {
  return path.join(resolveRecordCheckout(checkoutDir), '.har', VALIDATIONS_DIR);
}

/** Whether `harnessRoot` needs its own copy of a record kept for `checkoutDir`. */
function needsMirror(harnessRoot: string, checkoutDir: string): boolean {
  return path.resolve(harnessRoot) !== path.resolve(resolveRecordCheckout(checkoutDir));
}

function validationPath(checkoutDir: string, treeHash: string): string {
  return path.join(getValidationsDir(checkoutDir), `${treeHash}.json`);
}

function writeRecord(checkoutDir: string, record: ValidationRecord): void {
  const dir = getValidationsDir(checkoutDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    validationPath(checkoutDir, record.treeHash),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

/**
 * Make sure validation records never perturb the tree hash they key: append
 * `validations/` to the checkout's .har/.gitignore if missing (older repos
 * were scaffolded before this feature existed).
 */
export function ensureValidationsIgnored(checkoutDir: string): void {
  ensureHarnessSubdirIgnored(checkoutDir, VALIDATIONS_DIR);
}

export interface RecordValidationInput {
  checkoutDir: string;
  harnessRoot: string;
  status: 'pass' | 'fail';
  full: boolean;
  runId?: string;
  agentId?: number;
  /** The slot's attempt, when the verify ran in a slot that has one. */
  attemptId?: string;
}

/**
 * Snapshot the checkout's working tree and persist a validation record keyed
 * by its tree hash. Written to the checkout (where the pre-commit hook looks)
 * and mirrored to the harness root (central copy for Mission Control sync).
 *
 * Every call is a new factory run: `validationId` is minted fresh even when the
 * tree was verified before, so an earlier verify of the same tree (a failure
 * followed by a pass, say) stays its own run, with its own stage-log directory,
 * trace and records at the receivers. The record keyed by the tree points at
 * the latest run, which is what the commit gate, the commit binding and the
 * proof read.
 */
export function recordValidation(input: RecordValidationInput): ValidationRecord {
  if (!isCheckoutRoot(input.checkoutDir)) {
    throw new Error(`Not the root of a git checkout: ${input.checkoutDir}`);
  }

  ensureValidationsIgnored(input.checkoutDir);
  ensureValidationsIgnored(input.harnessRoot);
  const snapshot = computeWorktreeSnapshot(input.checkoutDir);
  const now = new Date().toISOString();
  const existing = findValidation(input.checkoutDir, snapshot.treeHash);

  const record: ValidationRecord = ValidationRecordSchema.parse({
    // One factory run per verify (never reused for the same tree).
    validationId: crypto.randomUUID(),
    treeHash: snapshot.treeHash,
    headSha: snapshot.headSha,
    branch: snapshot.branch,
    workDir: path.resolve(input.checkoutDir),
    harnessRoot: path.resolve(input.harnessRoot),
    agentId: input.agentId,
    attemptId: input.attemptId,
    status: input.status,
    full: input.full,
    runId: input.runId,
    changedFiles: snapshot.changedFiles,
    createdAt: now,
    updatedAt: now,
    commitSha: existing?.commitSha,
    committedAt: existing?.committedAt,
    // Session refs accumulate across verifies of the same tree (ADR 0004 §4):
    // the latest run lists every session that worked on this tree.
    ...(existing?.sessions ? { sessions: existing.sessions } : {}),
  });

  writeRecord(input.checkoutDir, record);
  if (needsMirror(input.harnessRoot, input.checkoutDir)) {
    writeRecord(input.harnessRoot, record);
  }
  markDirty(input.checkoutDir);
  return record;
}

/**
 * Record the Factory Commits attestation digest on an existing validation
 * (checkout copy and harness-root mirror). Returns the updated record.
 */
export function setValidationAttestationDigest(
  checkoutDir: string,
  harnessRoot: string,
  treeHash: string,
  attestationDigest: string,
): ValidationRecord | undefined {
  const record = findValidation(checkoutDir, treeHash);
  if (!record) return undefined;
  const updated: ValidationRecord = ValidationRecordSchema.parse({
    ...record,
    attestationDigest,
    updatedAt: new Date().toISOString(),
  });
  writeRecord(checkoutDir, updated);
  if (needsMirror(harnessRoot, checkoutDir)) {
    writeRecord(harnessRoot, updated);
  }
  return updated;
}

export interface FactoryRunUpdate {
  /** Session refs of this verify; merged into the stored list, never replacing it. */
  sessions?: FactoryRunSessionRef[];
  factoryLine?: string | null;
  station?: string | null;
  startedAt?: string;
  finishedAt?: string;
  /** Stage results of this verify; replace the previous verify's. */
  stageResults?: FactoryRunStageResult[];
}

/**
 * Add what a verify learned about the factory run (session refs, line and
 * station, run window, stage evidence) to the validation record of its tree,
 * in the checkout copy and the harness-root mirror.
 */
export function updateValidationFactoryRun(
  checkoutDir: string,
  harnessRoot: string,
  treeHash: string,
  update: FactoryRunUpdate,
): ValidationRecord | undefined {
  const record = findValidation(checkoutDir, treeHash);
  if (!record) return undefined;
  const updated: ValidationRecord = ValidationRecordSchema.parse({
    ...record,
    ...(update.sessions ? { sessions: mergeSessionRefs(record.sessions, update.sessions) } : {}),
    ...('factoryLine' in update ? { factoryLine: update.factoryLine ?? null } : {}),
    ...('station' in update ? { station: update.station ?? null } : {}),
    ...(update.startedAt ? { startedAt: update.startedAt } : {}),
    ...(update.finishedAt ? { finishedAt: update.finishedAt } : {}),
    ...(update.stageResults ? { stageResults: update.stageResults } : {}),
    updatedAt: new Date().toISOString(),
  });
  writeRecord(checkoutDir, updated);
  if (needsMirror(harnessRoot, checkoutDir)) {
    writeRecord(harnessRoot, updated);
  }
  return updated;
}

export function findValidation(
  checkoutDir: string,
  treeHash: string,
): ValidationRecord | undefined {
  const file = validationPath(checkoutDir, treeHash);
  if (!fs.existsSync(file)) return undefined;
  try {
    return ValidationRecordSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

/**
 * Last passing full validation whose tree hash matches the current worktree.
 * Used by `complete` to reuse verify-before-done proof instead of re-running.
 */
export function findPassingFullValidation(input: {
  checkoutDir: string;
  harnessRoot?: string;
}): ValidationRecord | undefined {
  if (!isCheckoutRoot(input.checkoutDir)) return undefined;
  const { treeHash } = computeWorktreeSnapshot(input.checkoutDir);
  const record =
    findValidation(input.checkoutDir, treeHash) ??
    (input.harnessRoot ? findValidation(input.harnessRoot, treeHash) : undefined);
  if (record?.status === 'pass' && record.full) return record;
  return undefined;
}

export interface AttachCommitMeta {
  parents?: string[];
  refs?: string[];
  message?: string;
}

/**
 * Associate a commit with the validation for its tree. Updates the checkout
 * copy and mirrors to the harness root recorded on the validation itself.
 * Also writes a durable commit binding so a later rebase or cherry-pick can
 * share the same content snapshot without overwriting the first association.
 */
export function attachCommit(
  checkoutDir: string,
  treeHash: string,
  commitSha: string,
  meta?: AttachCommitMeta,
): ValidationRecord | undefined {
  const record = findValidation(checkoutDir, treeHash);
  // A commit is only bound to a passing run: after a failing re-verify of the same tree,
  // a message-only amend would otherwise name the failed run (#605).
  if (!record || record.status !== 'pass') return undefined;

  const updated: ValidationRecord = {
    ...record,
    commitSha,
    committedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  writeRecord(checkoutDir, updated);
  const recordCheckout = resolveRecordCheckout(checkoutDir);
  const harnessRoot =
    record.harnessRoot &&
    needsMirror(record.harnessRoot, checkoutDir) &&
    fs.existsSync(path.join(record.harnessRoot, '.har'))
      ? record.harnessRoot
      : recordCheckout;
  if (needsMirror(harnessRoot, checkoutDir)) {
    writeRecord(harnessRoot, updated);
  }

  const bindingInput = {
    validationId: record.validationId,
    treeHash,
    commitSha,
    parents: meta?.parents,
    refs: meta?.refs,
    message: meta?.message,
    runId: record.runId,
  };
  recordCommitBinding({ harnessRoot: recordCheckout, ...bindingInput });
  if (needsMirror(harnessRoot, checkoutDir)) {
    recordCommitBinding({ harnessRoot, ...bindingInput });
  }
  return updated;
}

export function listValidations(harnessRoot: string): ValidationRecord[] {
  const dir = getValidationsDir(harnessRoot);
  if (!fs.existsSync(dir)) return [];

  const records: ValidationRecord[] = [];
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue;
    try {
      records.push(ValidationRecordSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8'))));
    } catch {
      // skip unreadable/invalid records
    }
  }
  return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
