import * as path from 'path';
import { findSessionWorktreeOwner, resolveCheckoutHarnessRoot } from '../harness/manifest';

/**
 * Subcommands that act on the checkout's own `.har/` files rather than on slot
 * state, so the main-checkout redirect does not apply to them.
 */
const CHECKOUT_SUBCOMMANDS = new Set([
  'init',
  'maintain',
  'add-plugin',
  'add-stage',
  'eject',
  'adopt',
  'doctor',
  'create',
  'add',
  'promote',
  'require',
  'unrequire',
  'list',
]);

let noted = false;

/**
 * One stderr line when `--repo` (default: cwd) is inside a HAR slot worktree,
 * whose runs and slot state live in the main checkout (#558). Silent everywhere
 * else, and never on stdout so `--json` output stays parseable.
 */
export function noteSessionWorktreeRedirect(argv: { repo?: unknown; _?: unknown[] }): void {
  if (noted) return;
  const subcommand = Array.isArray(argv._) ? String(argv._[1] ?? '') : '';
  if (CHECKOUT_SUBCOMMANDS.has(subcommand)) return;
  const repo = typeof argv.repo === 'string' ? argv.repo : '.';
  const checkoutRoot = resolveCheckoutHarnessRoot(path.resolve(repo));
  const owner = findSessionWorktreeOwner(checkoutRoot);
  if (!owner) return;
  noted = true;
  process.stderr.write(
    `Note: this is slot ${owner.agentId}'s worktree — runs and slot state are recorded in the checkout that launched it (${owner.harnessRoot}).\n`,
  );
}
