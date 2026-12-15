import { readCommittedStageRegistry, writeStageRegistry } from '../harness/stages';
import { setHarnessEnvValue } from '../harness/env';
import { getHooksStatus, removeUnusedProofPieces, resolveCheckoutRoot } from './hooks';
import {
  FACTORY_PROOF_ENV_KEY,
  FACTORY_PROOF_PUSH_ENV_KEY,
  readFactoryProofPush,
  resolveFactoryProofMode,
  resolveFactoryProofModeRoot,
  type FactoryProofMode,
} from './proof';

/**
 * The per-repository answers `har onboard` and `har env maintain` ask for and
 * record, so a later run never asks or overrides them again:
 *
 * - the commit gate (`commitGate` in `.har/stages.json`, with `recordedBy`);
 * - proofs (`HAR_FACTORY_PROOF` in `.har/harness.env`);
 * - whether factory notes are pushed with the repository when a branch is
 *   pushed (`HAR_FACTORY_PROOF_PUSH` in `.har/harness.env`).
 *
 * Telemetry consent and crash reports are per machine: see
 * `agent-hook-consent.ts` and `error-reporting-config.ts`.
 */

export const COMMIT_GATE_CHOICES = ['off', 'warn', 'block'] as const;
export type CommitGateChoice = (typeof COMMIT_GATE_CHOICES)[number];

/** Which flow recorded an answer. */
export type FeatureFlow = 'onboard' | 'maintain';

export interface CommitGateState {
  /** `off` when the gate is disabled in stages.json, else its mode. */
  choice: CommitGateChoice;
  scope: 'worktrees' | 'all';
  /** git runs HAR's pre-commit hook in this checkout. */
  hooksInstalled: boolean;
  /** HAR's post-commit hook (commit bindings, factory notes) is installed. */
  postCommitInstalled: boolean;
  /**
   * Someone chose: `recordedBy` is set, or the gate was turned off by hand
   * (an explicit `enabled: false` is a decision maintain must keep).
   */
  recorded: boolean;
  recordedBy?: FeatureFlow;
  /** `.har/stages.json` has a `commitGate` block (a 1.x harness often does, without the hooks). */
  configured: boolean;
}

export function isCommitGateChoice(value: unknown): value is CommitGateChoice {
  return typeof value === 'string' && (COMMIT_GATE_CHOICES as readonly string[]).includes(value);
}

export function readCommitGateState(repoPath: string): CommitGateState {
  let gate: ReturnType<typeof readCommittedStageRegistry>['commitGate'];
  try {
    gate = readCommittedStageRegistry(repoPath).commitGate;
  } catch {
    gate = undefined;
  }
  let hooksInstalled = false;
  let postCommitInstalled = false;
  try {
    const status = getHooksStatus(repoPath);
    hooksInstalled = status.preCommitInstalled;
    postCommitInstalled = status.postCommitInstalled;
  } catch {
    // not a git checkout: nothing installed
  }
  const enabled = gate ? gate.enabled !== false : true;
  return {
    choice: enabled ? (gate?.mode ?? 'block') : 'off',
    scope: gate?.scope ?? 'worktrees',
    hooksInstalled,
    postCommitInstalled,
    recorded: Boolean(gate?.recordedBy) || gate?.enabled === false,
    configured: gate !== undefined,
    ...(gate?.recordedBy ? { recordedBy: gate.recordedBy } : {}),
  };
}

/** Write the answer into `.har/stages.json` (`commitGate`), keeping its scope unless one is given. */
export function recordCommitGateChoice(
  repoPath: string,
  choice: CommitGateChoice,
  flow: FeatureFlow,
  scope?: 'worktrees' | 'all',
): void {
  const registry = readCommittedStageRegistry(repoPath);
  const current = registry.commitGate;
  writeStageRegistry(repoPath, {
    ...registry,
    commitGate: {
      ...(current ?? {}),
      enabled: choice !== 'off',
      mode: choice === 'off' ? (current?.mode ?? 'block') : choice,
      scope: scope ?? current?.scope ?? 'worktrees',
      recordedBy: flow,
    },
  });
}

export interface ProofState {
  mode: FactoryProofMode;
  /** `HAR_FACTORY_PROOF` is set in harness.env. */
  recorded: boolean;
  /** `HAR_FACTORY_PROOF_PUSH`; undefined while nobody chose. */
  push?: boolean;
}

export function readProofState(repoPath: string): ProofState {
  const { mode, explicit } = resolveFactoryProofMode(repoPath);
  const push = readFactoryProofPush(repoPath);
  return { mode, recorded: explicit, ...(push !== undefined ? { push } : {}) };
}

/**
 * Write `HAR_FACTORY_PROOF=<mode>`. Turning proofs off also removes the git
 * config and trailer hook HAR added for them (notes are kept). Returns what
 * was removed.
 */
export function recordProofMode(repoPath: string, mode: FactoryProofMode): string[] {
  setHarnessEnvValue(resolveFactoryProofModeRoot(repoPath), FACTORY_PROOF_ENV_KEY, mode);
  if (mode !== 'off') return [];
  const checkout = resolveCheckoutRoot(repoPath);
  return checkout ? removeUnusedProofPieces(checkout, 'off') : [];
}

export function recordProofPush(repoPath: string, push: boolean): void {
  setHarnessEnvValue(resolveFactoryProofModeRoot(repoPath), FACTORY_PROOF_PUSH_ENV_KEY, push ? 'on' : 'off');
}
