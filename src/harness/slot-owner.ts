import * as path from 'path';
import { checkoutRoot, mainWorktreePath } from '../utils/git-checkout';
import { findSessionWorktreeOwner, resolveCheckoutHarnessRoot } from './manifest';

/**
 * The checkout that launched the HAR worktree slot containing `p` — the one
 * whose `.har/slots/` registers it (see `findSessionWorktreeOwner`) — at the
 * same relative path; `undefined` when `p` is not inside a registered slot.
 */
export function findLaunchingCheckout(p: string): string | undefined {
  const resolved = path.resolve(p);
  const owner = findSessionWorktreeOwner(resolveCheckoutHarnessRoot(resolved));
  const top = checkoutRoot(resolved);
  if (!owner || !top) return undefined;
  return path.join(owner.checkout, path.relative(top, resolved));
}

/**
 * The checkout whose harness state serves `p`: the launching checkout inside a
 * HAR slot ({@link findLaunchingCheckout}), else the main working tree for a
 * linked worktree, else `p` itself.
 */
export function owningCheckout(p: string): string {
  return findLaunchingCheckout(p) ?? mainWorktreePath(p);
}
