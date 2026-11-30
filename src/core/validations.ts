import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  FactoryRunSessionRef,
  FactoryRunStageResult,
  ValidationRecord,
  ValidationRecordSchema,
} from '../harness/schema';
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

function getValidationsDir(checkoutDir: string): string {
  return path.join(checkoutDir, '.har', VALIDATIONS_DIR);
}

/**
 * File stem of a validation record: `<tree>.agent-<id>` for a slot's verify,
 * `<tree>` for one without a slot (and for records written before 2.0.0-next.11).
 * Slots verifying the same tree share the harness-root mirror directory, so the
 * stem must carry the slot or the last verify overwrites the others (#190).
 */
export function validationFileStem(treeHash: string, agentId: number | undefined): string {
  return agentId === undefined ? treeHash : `${treeHash}.agent-${agentId}`;
}

const VALIDATION_FILE_RE = /^([0-9a-f]+)(?:\.agent-\d+)?\.json$/;

function validationPath(checkoutDir: string, treeHash: string, agentId: number | undefined): string {
  return path.join(getValidationsDir(checkoutDir), `${validationFileStem(treeHash, agentId)}.json`);
}

function readRecordFile(file: string): ValidationRecord | undefined {
  if (!fs.existsSync(file)) return undefined;
  try {
    return ValidationRecordSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

function writeRecord(checkoutDir: string, record: ValidationRecord): void {
  const dir = getValidationsDir(checkoutDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    validationPath(checkoutDir, record.treeHash, record.agentId),
    `${JSON.stringify(record, null, 2)}\n`,
  );
  if (record.agentId === undefined) return;
  // A legacy `<tree>.json` of this same record now lives under the slot's name.
  const legacy = validationPath(checkoutDir, record.treeHash, undefined);
  if (readRecordFile(legacy)?.validationId === record.validationId) {
    fs.rmSync(legacy, { force: true });
  }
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
}

/**
 * Snapshot the checkout's working tree and persist a validation record keyed
 * by its tree hash. Written to the checkout (where the pre-commit hook looks)
 * and mirrored to the harness root (central copy for Mission Control sync).
 */
export function recordValidation(input: RecordValidationInput): ValidationRecord {
  if (!isCheckoutRoot(input.checkoutDir)) {
    throw new Error(`Not the root of a git checkout: ${input.checkoutDir}`);
  }

  ensureValidationsIgnored(input.checkoutDir);
  ensureValidationsIgnored(input.harnessRoot);
  const snapshot = computeWorktreeSnapshot(input.checkoutDir);
  const now = new Date().toISOString();
  const existing = findSlotValidation(input.checkoutDir, snapshot.treeHash, input.agentId);

  const record: ValidationRecord = ValidationRecordSchema.parse({
    validationId: existing?.validationId ?? crypto.randomUUID(),
    treeHash: snapshot.treeHash,
    headSha: snapshot.headSha,
    branch: snapshot.branch,
    workDir: path.resolve(input.checkoutDir),
    harnessRoot: path.resolve(input.harnessRoot),
    agentId: input.agentId,
    status: input.status,
    full: input.full,
    runId: input.runId,
    changedFiles: snapshot.changedFiles,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    commitSha: existing?.commitSha,
    committedAt: existing?.committedAt,
    // Session refs accumulate across verifies of the same tree (ADR 0004 §4).
    ...(existing?.sessions ? { sessions: existing.sessions } : {}),
  });

  writeRecord(input.checkoutDir, record);
  if (path.resolve(input.harnessRoot) !== path.resolve(input.checkoutDir)) {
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
  agentId: number | undefined,
): ValidationRecord | undefined {
  const record = findSlotValidation(checkoutDir, treeHash, agentId);
  if (!record) return undefined;
  const updated: ValidationRecord = ValidationRecordSchema.parse({
    ...record,
    attestationDigest,
    updatedAt: new Date().toISOString(),
  });
  writeRecord(checkoutDir, updated);
  if (path.resolve(harnessRoot) !== path.resolve(checkoutDir)) {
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
  agentId: number | undefined,
  update: FactoryRunUpdate,
): ValidationRecord | undefined {
  const record = findSlotValidation(checkoutDir, treeHash, agentId);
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
  if (path.resolve(harnessRoot) !== path.resolve(checkoutDir)) {
    writeRecord(harnessRoot, updated);
  }
  return updated;
}

/**
 * The record one slot (or, with `agentId` undefined, a slot-less verify) keeps
 * for `treeHash`. A legacy `<tree>.json` counts as the slot's own only when it
 * names that slot.
 */
export function findSlotValidation(
  checkoutDir: string,
  treeHash: string,
  agentId: number | undefined,
): ValidationRecord | undefined {
  const own = readRecordFile(validationPath(checkoutDir, treeHash, agentId));
  if (own || agentId === undefined) return own;
  const legacy = readRecordFile(validationPath(checkoutDir, treeHash, undefined));
  return legacy?.agentId === agentId ? legacy : undefined;
}

/** Every record for `treeHash` in this checkout, one per slot, newest first. */
export function listTreeValidations(checkoutDir: string, treeHash: string): ValidationRecord[] {
  const dir = getValidationsDir(checkoutDir);
  if (!fs.existsSync(dir)) return [];
  const records: ValidationRecord[] = [];
  for (const entry of fs.readdirSync(dir)) {
    if (VALIDATION_FILE_RE.exec(entry)?.[1] !== treeHash) continue;
    const record = readRecordFile(path.join(dir, entry));
    if (record && record.treeHash === treeHash) records.push(record);
  }
  return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function isPassingFull(record: ValidationRecord): boolean {
  return record.status === 'pass' && record.full;
}

/**
 * The validation that speaks for `treeHash` whichever slot ran it: the newest
 * passing full one, else the newest. A pass for a tree satisfies the commit
 * gate for that tree, so another slot's later fail of it must not hide it.
 */
export function findValidation(
  checkoutDir: string,
  treeHash: string,
): ValidationRecord | undefined {
  const records = listTreeValidations(checkoutDir, treeHash);
  return records.find(isPassingFull) ?? records[0];
}

/**
 * Last passing full validation whose tree hash matches the current worktree.
 * Used by `complete` to reuse verify-before-done proof instead of re-running:
 * the slot's own record first, then any slot's pass of the same tree.
 */
export function findPassingFullValidation(input: {
  checkoutDir: string;
  harnessRoot?: string;
  agentId?: number;
}): ValidationRecord | undefined {
  if (!isCheckoutRoot(input.checkoutDir)) return undefined;
  const { treeHash } = computeWorktreeSnapshot(input.checkoutDir);
  const roots = [input.checkoutDir, input.harnessRoot].filter((root): root is string => Boolean(root));
  if (input.agentId !== undefined) {
    for (const root of roots) {
      const own = findSlotValidation(root, treeHash, input.agentId);
      if (own && isPassingFull(own)) return own;
    }
  }
  for (const root of roots) {
    const record = listTreeValidations(root, treeHash).find(isPassingFull);
    if (record) return record;
  }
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
  if (!record) return undefined;

  const updated: ValidationRecord = {
    ...record,
    commitSha,
    committedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  writeRecord(checkoutDir, updated);
  const harnessRoot =
    record.harnessRoot &&
    path.resolve(record.harnessRoot) !== path.resolve(checkoutDir) &&
    fs.existsSync(path.join(record.harnessRoot, '.har'))
      ? record.harnessRoot
      : checkoutDir;
  if (path.resolve(harnessRoot) !== path.resolve(checkoutDir)) {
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
  recordCommitBinding({ harnessRoot: checkoutDir, ...bindingInput });
  if (path.resolve(harnessRoot) !== path.resolve(checkoutDir)) {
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
