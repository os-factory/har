import * as fs from 'fs';
import * as path from 'path';
import { checkoutRoot, listWorkingTrees, mainWorktreePath } from '../utils/git-checkout';
import { DEFAULT_HAR_DIR } from './manifest';
import { SlotRegistryEntrySchema } from './schema';

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Slot work dirs never move, so a found owner stays valid for the process. */
const ownerCache = new Map<string, string>();

function registersSlot(checkout: string, slotRoot: string): boolean {
  const slotsDir = path.join(checkout, DEFAULT_HAR_DIR, 'slots');
  let files: string[];
  try {
    files = fs.readdirSync(slotsDir).filter((f) => /^agent-\d+\.json$/.test(f));
  } catch {
    return false;
  }
  for (const file of files) {
    try {
      const parsed = SlotRegistryEntrySchema.safeParse(
        JSON.parse(fs.readFileSync(path.join(slotsDir, file), 'utf8')),
      );
      if (!parsed.success || parsed.data.mode === 'root') continue;
      for (const dir of [parsed.data.worktreePath, parsed.data.workDir]) {
        if (dir && realpathOrSelf(dir) === slotRoot) return true;
      }
    } catch {
      // unreadable entry: not this one
    }
  }
  return false;
}

/**
 * The checkout that launched the HAR worktree slot containing `p` — the one
 * whose `.har/slots/` registers it — at the same relative path; `undefined`
 * when `p` is not inside a registered slot.
 *
 * This is usually the repository's main working tree, but not when HAR runs
 * from a linked worktree of the user's own (`git worktree add ../feature`):
 * that worktree holds the registry, run records and `.har/local/`, so mapping
 * a slot to the main working tree would read another checkout's state.
 */
export function findLaunchingCheckout(p: string): string | undefined {
  const resolved = path.resolve(p);
  const top = checkoutRoot(resolved);
  if (!top) return undefined;
  try {
    // A main working tree (`.git` is a directory) is never a slot.
    if (fs.statSync(path.join(top, '.git')).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const slotRoot = realpathOrSelf(top);
  const rel = path.relative(top, resolved);

  let owner = ownerCache.get(slotRoot);
  if (!owner) {
    owner = listWorkingTrees(slotRoot).find(
      (tree) => tree !== slotRoot && registersSlot(tree, slotRoot),
    );
    if (!owner) return undefined;
    ownerCache.set(slotRoot, owner);
  }
  return path.join(owner, rel);
}

/**
 * The checkout whose harness state serves `p`: the launching checkout inside a
 * HAR slot ({@link findLaunchingCheckout}), else the main working tree for a
 * linked worktree, else `p` itself.
 */
export function owningCheckout(p: string): string {
  return findLaunchingCheckout(p) ?? mainWorktreePath(p);
}
