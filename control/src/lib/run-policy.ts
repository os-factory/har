/**
 * What kind of run a factory run is, from its policy id (ADR 0005). Pure, so
 * client components and server code share it.
 */

/** Policy ids of verification pipeline runs (`line:<line>/<station>`, BE-3855). */
export const LINE_POLICY_PREFIX = 'line:';

/** The policy HAR sends for a quick verify (no `--full`); older HAR sent `har-verify-full` for it too. */
export const VERIFY_QUICK_POLICY_ID = 'har-verify-quick';

/** Whether a factory run is a verification pipeline's run rather than a verify. */
export function isLineRunPolicy(policyId: string | null | undefined): boolean {
  return typeof policyId === 'string' && policyId.startsWith(LINE_POLICY_PREFIX);
}

/** Whether a factory run is a full verify: neither a verification pipeline's run nor a quick verify. */
export function isFullVerifyPolicy(policyId: string | null | undefined): boolean {
  return !isLineRunPolicy(policyId) && policyId !== VERIFY_QUICK_POLICY_ID;
}
