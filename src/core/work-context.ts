import * as fs from 'fs';
import * as path from 'path';
import {
  WORK_CONTEXT_FILE_NAME,
  WORK_CONTEXT_MAX_BYTES,
  WORK_CONTEXT_VERSION,
  WorkContextSchema,
  parseWorkContext,
  pickWorkContextAttributes,
  type WorkContext,
  type WorkContextScope,
} from '../harness/schema';
import { checkoutGitDirs } from '../utils/git-checkout';
import { SEGMENT_ATTR, repositoryUrlOf, slotSegmentAttributes } from './session-context';

/**
 * Work context files (ADR 0004 section 2a): HAR declares the work in a
 * checkout inside its git directory, where any emitter can find it from the
 * path it works in, without mapping paths, branches or repository URLs to
 * work units.
 *
 * - A slot's worktree: `<git dir>/work-context.json`, scope `worktree`, with
 *   the attributes of the slot's session-context segments minus the branch.
 *   Written at launch, work-bind and rebind; removed when the occupancy ends
 *   (teardown, complete).
 * - The repository: `<common git dir>/work-context.json`, scope `repository`,
 *   with the repository URL only. Written by commands that resolve the
 *   repository anyway (launch, init, verify) when absent or different, never
 *   over a worktree-scoped file.
 *
 * Only a linked worktree gets a worktree context. A slot running in the main
 * checkout (`--no-worktree`) shares its git dir with every worktree of the
 * repository (it is the common dir), so a worktree context there would be
 * read as the fallback of every other checkout, and a stale one would outlive
 * the slot in the repository's own git dir. Such a slot is attributed through
 * session context alone.
 *
 * Every function here fails open: it returns what happened instead of
 * throwing, and the caller decides whether that is worth a notice.
 */

export type WorkContextOutcome =
  | { status: 'written' | 'unchanged' | 'removed'; file: string }
  | { status: 'skipped'; reason: string; file?: string }
  | { status: 'failed'; reason: string; file?: string };

export function workContextFile(gitDir: string): string {
  return path.join(gitDir, WORK_CONTEXT_FILE_NAME);
}

/** A work context file as a reader sees it: undefined when absent, too large or invalid. */
export function readWorkContextFile(file: string): WorkContext | undefined {
  try {
    if (fs.statSync(file).size > WORK_CONTEXT_MAX_BYTES) return undefined;
    return parseWorkContext(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** The `scope` a file claims, even when the rest of it is not readable as a work context. */
function claimedScope(file: string): unknown {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as { scope?: unknown }).scope : undefined;
  } catch {
    return undefined;
  }
}

/** Atomic write (temp file in the same directory + rename), mode 0644. Throws on an invalid context. */
export function writeWorkContextFile(file: string, context: WorkContext): void {
  const parsed = WorkContextSchema.parse(context);
  const text = `${JSON.stringify(parsed, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > WORK_CONTEXT_MAX_BYTES) {
    throw new Error(`work context exceeds ${WORK_CONTEXT_MAX_BYTES} bytes`);
  }
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, text, { mode: 0o644 });
    fs.chmodSync(temp, 0o644);
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

function sameAttributes(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Write `attributes` at `file` unless the same scope and attributes are already there. */
function writeIfChanged(
  file: string,
  scope: WorkContextScope,
  attributes: Record<string, string>,
  now: string | undefined,
): WorkContextOutcome {
  const current = readWorkContextFile(file);
  if (current && current.scope === scope && sameAttributes(current.attributes, attributes)) {
    return { status: 'unchanged', file };
  }
  writeWorkContextFile(file, {
    version: WORK_CONTEXT_VERSION,
    scope,
    writtenAt: new Date(now ?? Date.now()).toISOString(),
    attributes,
  });
  return { status: 'written', file };
}

interface SlotWorkContextSource {
  agentId: number;
  attemptId?: string;
  workUnitId?: string;
  branch?: string;
  workDir?: string;
  worktreePath?: string;
}

/**
 * The git dir a slot's worktree context goes in: the slot worktree's own,
 * or undefined when the slot does not run in a linked worktree.
 */
export function slotWorkContextGitDir(session: SlotWorkContextSource): string | undefined {
  const dir = session.worktreePath ?? session.workDir;
  if (!dir) return undefined;
  const dirs = checkoutGitDirs(dir);
  return dirs?.linked ? dirs.gitDir : undefined;
}

/**
 * Declare a slot's occupancy in its worktree (`launch`, `work-bind`, rebind):
 * the attributes its session-context segments carry, minus the branch. A slot
 * without a work unit gets its slot id and repository URL only.
 */
export function writeSlotWorkContext(options: {
  harnessRoot: string;
  session: SlotWorkContextSource;
  now?: string;
}): WorkContextOutcome {
  let file: string | undefined;
  try {
    const dir = options.session.worktreePath ?? options.session.workDir;
    const dirs = dir ? checkoutGitDirs(dir) : undefined;
    if (!dirs) return { status: 'skipped', reason: 'the slot work dir is not a git checkout' };
    if (!dirs.linked) {
      return { status: 'skipped', reason: 'the slot does not run in a linked worktree' };
    }
    file = workContextFile(dirs.gitDir);
    const attributes = pickWorkContextAttributes('worktree', slotSegmentAttributes(options.session, options.harnessRoot));
    return writeIfChanged(file, 'worktree', attributes, options.now);
  } catch (err) {
    return { status: 'failed', reason: message(err), file };
  }
}

/**
 * The occupancy ended (`teardown`, `complete`): remove the slot's worktree
 * context. `gitDir` is resolved before the worktree is removed; a file that
 * does not belong to this occupancy (another attempt, another slot) is left
 * alone.
 */
export function removeSlotWorkContext(options: {
  session: SlotWorkContextSource;
  gitDir: string | undefined;
}): WorkContextOutcome {
  if (!options.gitDir) return { status: 'skipped', reason: 'the slot does not run in a linked worktree' };
  const file = workContextFile(options.gitDir);
  try {
    if (!fs.existsSync(file)) return { status: 'skipped', reason: 'no work context', file };
    const current = readWorkContextFile(file);
    if (!current || current.scope !== 'worktree') {
      return { status: 'skipped', reason: 'not a worktree context written by this slot', file };
    }
    const attemptId = current.attributes[SEGMENT_ATTR.attemptId];
    const belongs = options.session.attemptId
      ? attemptId === options.session.attemptId
      : !attemptId && current.attributes[SEGMENT_ATTR.slotId] === String(options.session.agentId);
    if (!belongs) return { status: 'skipped', reason: 'the work context belongs to another occupancy', file };
    fs.rmSync(file, { force: true });
    return { status: 'removed', file };
  } catch (err) {
    return { status: 'failed', reason: message(err), file };
  }
}

/**
 * Declare the repository of a checkout in its common git dir, when absent or
 * different. Never replaces a worktree-scoped file (a main checkout's git dir
 * is the common dir).
 */
export function ensureRepositoryWorkContext(dir: string, options: { now?: string } = {}): WorkContextOutcome {
  let file: string | undefined;
  try {
    const dirs = checkoutGitDirs(dir);
    if (!dirs) return { status: 'skipped', reason: 'not a git checkout' };
    file = workContextFile(dirs.commonDir);
    const repositoryUrl = repositoryUrlOf(dir);
    if (!repositoryUrl) return { status: 'skipped', reason: 'no repository URL (no origin remote)', file };
    if (claimedScope(file) === 'worktree') {
      return { status: 'skipped', reason: 'a worktree context is in place', file };
    }
    const attributes = pickWorkContextAttributes('repository', { [SEGMENT_ATTR.repositoryUrl]: repositoryUrl });
    return writeIfChanged(file, 'repository', attributes, options.now);
  } catch (err) {
    return { status: 'failed', reason: message(err), file };
  }
}
