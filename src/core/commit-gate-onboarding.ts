import * as readline from 'readline';
import { describeGateHooksRefresh, getHooksStatus, installHooks, refreshGateHooks } from './hooks';
import { readCommitGateState, type CommitGateState } from './feature-choices';
import { readOnboardingPreferences } from './onboarding-preferences';
import { writeStageRegistry, readCommittedStageRegistry } from '../harness/stages';
import { info, warn } from '../utils/logging';

export interface CommitGateOnboardingOptions {
  repoPath: string;
  install: 'prompt' | 'always' | 'never';
  mode: 'block' | 'warn';
  scope: 'worktrees' | 'all';
  autoYes?: boolean;
}

function askYesNo(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    process.stderr.write(`${question} `);
    rl.once('line', (answer) => {
      rl.close();
      const trimmed = answer.trim();
      resolve(trimmed === '' || /^y(es)?$/i.test(trimmed));
    });
  });
}

/** Where HAR writes the gate's hooks, and what it does with hooks already there (#656, #541). */
export const COMMIT_GATE_HOOKS_LINES = [
  "warn and block install a git pre-commit hook (and a post-commit hook) in this clone's hooks directory",
  '(git rev-parse --git-path hooks), shared by all its worktrees. An existing hook keeps its content: HAR adds a marked block.',
] as const;

/**
 * `har env init`: record the commit gate and install its hooks. The config
 * records the decision (#541): `enabled: true` only when the hooks are
 * installed, `enabled: false` when the answer (or the `never` preference) is
 * no. A gate someone already chose is kept; only this clone's hooks change.
 */
export async function handleCommitGateOnboarding(
  options: CommitGateOnboardingOptions,
): Promise<boolean> {
  const before = readCommitGateState(options.repoPath);
  if (before.recorded) {
    info(`Commit policy: ${before.choice} (chosen earlier; change: har env maintain --commit-gate off|warn|block)`);
    if (before.choice === 'off') return false;
    if (before.hooksInstalled && before.postCommitInstalled) {
      const refreshed = describeGateHooksRefresh(refreshGateHooks(options.repoPath));
      if (refreshed) info(refreshed);
      return true;
    }
    if (options.install === 'never') {
      info('Commit gate hooks not installed (user preference); run `har hooks install` when ready.');
      return false;
    }
    return installCommitHooksAndReport(options.repoPath);
  }

  const status = getHooksStatus(options.repoPath);
  let answeredNo = options.install === 'never';
  let shouldInstall =
    !answeredNo &&
    (status.preCommitInstalled || status.postCommitInstalled || options.install === 'always' || options.autoYes === true);
  if (!shouldInstall && !answeredNo && options.install === 'prompt' && process.stdin.isTTY && process.stdout.isTTY) {
    for (const line of COMMIT_GATE_HOOKS_LINES) info(line);
    shouldInstall = await askYesNo('Install the HAR commit gate for this repository? [Y/n]');
    answeredNo = !shouldInstall;
  }

  const registry = readCommittedStageRegistry(options.repoPath);
  if (shouldInstall) {
    // Installing it is the answer: recorded, so `har env maintain` keeps it and never asks again (#588).
    writeStageRegistry(options.repoPath, {
      ...registry,
      commitGate: { enabled: true, mode: options.mode, scope: options.scope, recordedBy: 'onboard' },
    });
    info(`Commit policy: mode=${options.mode} scope=${options.scope}`);
    return installCommitHooksAndReport(options.repoPath);
  }
  if (answeredNo) {
    // No is a decision too: the committed config must not say the gate is on (#541).
    writeStageRegistry(options.repoPath, {
      ...registry,
      commitGate: { enabled: false, mode: options.mode, scope: options.scope, recordedBy: 'onboard' },
    });
    info(
      options.install === 'never'
        ? 'Commit gate off (user preference never); turn it on: har env maintain --commit-gate warn|block'
        : 'Commit gate off; turn it on: har env maintain --commit-gate warn|block',
    );
    return false;
  }
  // No terminal, no answer: the config stays as it is, unchosen.
  info('Commit gate is not installed; run `har hooks install` when ready.');
  return false;
}

/** What installing HAR's commit hooks did, as lines to print. */
export interface CommitHooksInstallOutcome {
  /** git now runs HAR's hooks in this clone. */
  installed: boolean;
  /** Why they are not running (core.hooksPath, or the error), when not installed. */
  reason?: string;
  lines: { level: 'info' | 'warn'; text: string }[];
}

/** Install (or refresh) HAR's commit hooks. Never throws: a failure is an outcome. */
export function installCommitHooks(repoPath: string): CommitHooksInstallOutcome {
  const lines: CommitHooksInstallOutcome['lines'] = [];
  try {
    const result = installHooks({ repoPath });
    if (result.proofCleanup.length > 0) {
      lines.push({
        level: 'info',
        text: `Removed proof setup the current mode does not use (notes kept): ${result.proofCleanup.join('; ')}`,
      });
    }
    if (result.wiring === 'manual') {
      const next = result.huskyDir ? 'har hooks install --managed' : 'har hooks install';
      lines.push({
        level: 'warn',
        text:
          `Commit gate workers installed, but core.hooksPath is set to "${result.configuredHooksPath}" ` +
          '(managed hooks): the gate is not active until those hooks call them. ' +
          (result.huskyDir
            ? 'Run `har hooks install --managed` to add the HAR block to husky\'s hooks.'
            : 'Run `har hooks install` for the blocks to add.'),
      });
      return { installed: false, reason: `core.hooksPath is "${result.configuredHooksPath}" (run: ${next})`, lines };
    }
    lines.push({ level: 'info', text: 'Installed HAR pre-commit and post-commit hooks' });
    return { installed: true, lines };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    lines.push({ level: 'warn', text: `Commit gate was not installed: ${message}` });
    return { installed: false, reason: message, lines };
  }
}

/**
 * Install (or refresh) HAR's commit hooks and say what happened. Returns
 * whether git now runs them. Never throws: a failure is a warning.
 */
export function installCommitHooksAndReport(repoPath: string): boolean {
  return reportCommitHooksInstall(installCommitHooks(repoPath)).installed;
}

export function reportCommitHooksInstall(outcome: CommitHooksInstallOutcome): CommitHooksInstallOutcome {
  for (const line of outcome.lines) (line.level === 'warn' ? warn : info)(line.text);
  return outcome;
}

/**
 * Someone chose `warn` or `block` for this repository (`recordedBy` in the
 * committed `.har/stages.json`: onboard or maintain, here, on another clone or
 * by a teammate). Git hooks are per clone and never committed, so a clone can
 * read this choice with no hooks installed. A `commitGate` block nobody chose
 * (the scaffold default, a 1.x harness) does not count: it is asked first.
 */
export function commitGateChosenOn(state: CommitGateState): boolean {
  return state.recorded && state.choice !== 'off';
}

function hooksMissing(state: CommitGateState): boolean {
  return !(state.hooksInstalled && state.postCommitInstalled);
}

/** The gate was chosen on, but git does not run HAR's pre-commit and post-commit hooks in this clone. */
export function commitGateHooksMissing(state: CommitGateState): boolean {
  return commitGateChosenOn(state) && hooksMissing(state);
}

export interface EnsureCommitGateHooksResult {
  /**
   * none: the gate is off, or its hooks are there; installed: HAR installed
   * them now; pointer: core.hooksPath decides which hooks run (nothing
   * written); skipped: the `never` preference; failed: the install failed;
   * unchosen: .har/stages.json turns the gate on but nobody chose it (the
   * scaffold default, a 1.x harness), so nothing is installed without asking;
   * refreshed: the hooks were there and an outdated HAR block was updated (or
   * a tracked one is reported as outdated).
   */
  action: 'none' | 'installed' | 'pointer' | 'skipped' | 'failed' | 'unchosen' | 'refreshed';
  /** One line for the launch output; absent when there is nothing to say. */
  line?: string;
}

/**
 * `har env launch` (#541): when the committed config records the gate on and
 * this clone lacks its hooks, install them, and say so in one line.
 * Never asks (agents run launch in terminals nobody answers): the
 * `commitGate.install: never` preference is the opt-out. With core.hooksPath
 * set (husky), it writes nothing and points at the command that wires it.
 * A clone with the hooks installed sees no change and no line. Never throws.
 */
export function ensureCommitGateHooks(
  repoPath: string,
  options: { install?: 'prompt' | 'always' | 'never' } = {},
): EnsureCommitGateHooksResult {
  let state: CommitGateState;
  try {
    state = readCommitGateState(repoPath);
  } catch {
    return { action: 'none' };
  }
  if (state.choice === 'off' || !state.configured) return { action: 'none' };
  if (!hooksMissing(state)) {
    const line = describeGateHooksRefresh(refreshGateHooks(repoPath));
    return line ? { action: 'refreshed', line } : { action: 'none' };
  }
  const install = options.install ?? readOnboardingPreferences().commitGate.install;
  if (install === 'never') return { action: 'skipped' };
  if (!state.recorded) {
    return {
      action: 'unchosen',
      line:
        `Commit gate: .har/stages.json says ${state.choice}, but nobody chose it and its hooks are not installed, ` +
        'so nothing is checked (choose: har env maintain --commit-gate off|warn|block)',
    };
  }

  let hooksPath: string | undefined;
  let husky = false;
  try {
    const status = getHooksStatus(repoPath);
    hooksPath = status.configuredHooksPath;
    husky = Boolean(status.huskyDir);
  } catch {
    return { action: 'none' }; // not a git checkout: no hooks to install
  }
  const gate = `Commit gate: ${state.choice} in .har/stages.json`;
  if (hooksPath) {
    return {
      action: 'pointer',
      line:
        `${gate}, but core.hooksPath is "${hooksPath}", so HAR did not install its hooks; nothing is checked until you run ` +
        (husky ? '`har hooks install --managed` (adds the HAR block to husky\'s hooks)' : '`har hooks install --force`'),
    };
  }
  const outcome = installCommitHooks(repoPath);
  if (!outcome.installed) {
    return {
      action: 'failed',
      line: `${gate}, but its hooks could not be installed in this clone: ${outcome.reason ?? 'unknown error'} (retry: har hooks install)`,
    };
  }
  let hooksDir = '';
  try {
    hooksDir = getHooksStatus(repoPath).hooksDir;
  } catch {
    // reported without the directory
  }
  return {
    action: 'installed',
    line: `${gate} — installed its pre-commit and post-commit hooks in this clone${hooksDir ? ` (${hooksDir})` : ''}`,
  };
}
