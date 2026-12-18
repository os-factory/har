import * as path from 'path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import {
  describeAgentHookConsent,
  detectExistingHarHooks,
  readAgentHookConsent,
  recordAgentHookConsent,
  type AgentHookConsent,
} from '../core/agent-hook-consent';
import { tildePath, type AgentSettingsAgent } from '../core/agent-settings';
import {
  COMMIT_GATE_HOOKS_LINES,
  commitGateHooksMissing,
  installCommitHooks,
  reportCommitHooksInstall,
} from '../core/commit-gate-onboarding';
import { getHooksStatus } from '../core/hooks';
import { readOnboardingPreferences } from '../core/onboarding-preferences';
import { findRepositoryEntry, repositoryKey, resolveRepositoryReference } from '../core/destination-scopes';
import { readGitRemote } from '../core/git-remote';
import {
  maybeShowErrorReportingNotice,
  readErrorReportingPreference,
  resolveErrorReporting,
  writeErrorReportingPreference,
} from '../core/error-reporting-config';
import {
  COMMIT_GATE_CHOICES,
  isCommitGateChoice,
  readCommitGateState,
  readProofState,
  recordCommitGateChoice,
  recordProofMode,
  recordProofPush,
  type CommitGateChoice,
  type CommitGateState,
  type FeatureFlow,
  type ProofState,
} from '../core/feature-choices';
import { FACTORY_PROOF_VERSION } from '../core/factory-proof-install';
import { chooseHqRepositories, hqDestination } from '../core/hq-repositories';
import { disableOtelHooksExport, getOtelHooksHome } from '../core/otel-hooks';
import { getActivePortalConnection, displayPortalTargetLabel } from '../core/portal-targets';
import {
  describeEnsureFactoryProof,
  ensureFactoryProof,
  FACTORY_PROOF_MODES,
  type FactoryProofMode,
} from '../core/proof';
import {
  DEFAULT_TELEMETRY_LEVEL,
  getTelemetryLevel,
  hasTelemetryPreference,
  parseTelemetryLevel,
  writeTelemetryLevel,
  type TelemetryLevel,
} from '../core/telemetry-config';
import { readDestinations } from '../core/telemetry-destinations';
import { resolveAgentTelemetryRoute, routeDestinationNames } from '../core/telemetry-route';
import { emit, getLinePrefix, info, success, warn } from '../utils/logging';

/**
 * The questions `har onboard` and `har env maintain` ask about optional
 * features: the commit gate, proofs and where they are stored, telemetry
 * consent and crash reports (the steps around them: `onboarding-steps.ts`).
 * Each is explained in a few plain lines, asked once, and recorded (see `core/feature-choices.ts`), so a later run neither
 * asks again nor overrides the answer.
 */

/** The terminal seam: tests replace these to answer without a TTY. */
export const prompter = {
  interactive(): boolean {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
  },
  async select<T extends string>(
    name: string,
    message: string,
    choices: ReadonlyArray<{ name: string; value: T }>,
    defaultValue: T,
  ): Promise<T> {
    const answer = await inquirer.prompt<Record<string, T>>([
      {
        type: 'list',
        name,
        message,
        choices: [...choices],
        default: defaultValue,
        ...promptTheme(),
      },
    ]);
    return answer[name];
  },
  async confirm(name: string, message: string, defaultValue: boolean): Promise<boolean> {
    const answer = await inquirer.prompt<Record<string, boolean>>([
      { type: 'confirm', name, message, default: defaultValue, ...promptTheme() },
    ]);
    return answer[name];
  },
  async checkbox<T extends string>(
    name: string,
    message: string,
    choices: ReadonlyArray<{ name: string; value: T; checked?: boolean; disabled?: string }>,
  ): Promise<T[]> {
    const answer = await inquirer.prompt<Record<string, T[]>>([
      { type: 'checkbox', name, message, choices: [...choices], ...promptTheme() },
    ]);
    return answer[name] ?? [];
  },
  async number(
    name: string,
    message: string,
    defaultValue: number,
    validate: (value: number | undefined) => true | string,
  ): Promise<number> {
    const answer = await inquirer.prompt<Record<string, number>>([
      { type: 'number', name, message, default: defaultValue, validate, ...promptTheme() },
    ]);
    return answer[name];
  },
  /** Wait for Enter (the welcome screen). */
  async pause(name: string, message: string): Promise<void> {
    await inquirer.prompt([{ type: 'input', name, message, ...promptTheme() }]);
  },
};

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

/** `--commit-gate`: the answer (off|warn|block), or the older install values. */
export const COMMIT_GATE_FLAG_VALUES = [...COMMIT_GATE_CHOICES, 'prompt', 'always', 'never'] as const;
export type CommitGateFlag = (typeof COMMIT_GATE_FLAG_VALUES)[number];

export interface FeatureFlags {
  commitGate?: CommitGateFlag;
  gateMode?: 'block' | 'warn';
  gateScope?: 'worktrees' | 'all';
  proofs?: FactoryProofMode;
  /** `--proofs-push` / `--no-proofs-push`. */
  proofsPush?: boolean;
  errorReporting?: 'on' | 'off';
}

/**
 * The gate answer a flag gives: `off|warn|block`; the older `always` (with
 * `--gate-mode`, else the preferred mode) and `--gate-mode` alone name a mode;
 * `never` keeps the gate as it is and installs nothing; `prompt` is no answer.
 */
export function commitGateFlagChoice(
  flags: Pick<FeatureFlags, 'commitGate' | 'gateMode'>,
  preferredMode: 'block' | 'warn' = 'block',
): CommitGateChoice | 'never' | undefined {
  if (isCommitGateChoice(flags.commitGate)) return flags.commitGate;
  if (flags.commitGate === 'never') return 'never';
  if (flags.commitGate === 'always') return flags.gateMode ?? preferredMode;
  return flags.gateMode;
}

// ---------------------------------------------------------------------------
// Explanations
// ---------------------------------------------------------------------------

const DOCS = 'https://harproject.dev/docs';

/** The commit gate, in a few lines: what it checks, the three answers, the way around it. */
export const COMMIT_GATE_EXPLANATION = [
  'The commit gate checks that the exact change being committed passed a full verify.',
  '  off    no check',
  '  warn   unverified commits go through, with a warning',
  '  block  unverified commits are refused in agent slots (the main checkout gets a warning)',
  ...COMMIT_GATE_HOOKS_LINES,
  'Anyone can bypass it: HAR_SKIP_GATE=1 git commit …, or git commit --no-verify. Both are recorded.',
] as const;

/**
 * Proofs, explained by their use. What a note contains is the `factory-run`
 * predicate HAR builds (core/proof.ts, buildFactoryRunPredicate) inside the
 * in-toto statement git-factory writes over the git tree.
 */
export const PROOFS_EXPLANATION = [
  'A proof records that this exact commit passed your full verify, bound to its work unit. Anyone with the',
  'repository checks it with har proof verify, without running anything again.',
  '  note      a git note: stage names, results and timings, digests of the stage logs, the git tree, the work',
  '            unit and the HAR version. No code and no log text.',
  '  trailers  Work-Unit, Factory-Run and Factory-Attestation lines in the commit message, pointing at the note',
  'Why it matters: the agent already ran your full verify on this tree. CI can check the proof',
  '(har proof verify main..HEAD) instead of running the same stages again: less CI time, faster merges.',
  'Proofs are self-reported (the run happened on the agent’s machine): keep in CI what must run independently.',
  `Turning proofs on installs git-factory (@osfactory/factory-proof@${FACTORY_PROOF_VERSION}) under ~/.har/factory-proof.`,
] as const;

export const PROOF_STORAGE_EXPLANATION = [
  'Local git notes (refs/notes/factory) are always written. They can also be pushed with the repository',
  '(published when a branch is pushed: the pre-push hook pushes them first; never forced), and sent to Kerno.',
] as const;

/** What Kerno receives with a repository at scope usage: more than proofs, so say it where Kerno is offered. */
export function hqReceivesText(repoPath: string): string {
  return hasUrlRemote(repoPath)
    ? 'proofs, verify runs, and agent telemetry (tokens and cost; no prompts, code or logs)'
    : 'proofs and verify runs (agent telemetry needs a URL remote to match sessions to this repository)';
}

export const COMMIT_GATE_DOCS_URL = `${DOCS}/guides/verification/#install-the-commit-gate`;
export const PROOFS_DOCS_URL = `${DOCS}/guides/factory-commits/`;
export const TELEMETRY_DOCS_URL = `${DOCS}/guides/mission-control/`;
export const ERROR_REPORTING_DOCS_URL = `${DOCS}/reference/cli/#har-error-reporting`;

/** Crash reports: what is sent and what never is. Never call them anonymous here. */
export const ERROR_REPORTING_EXPLANATION = [
  'When the HAR CLI or MCP server crashes or a command fails, a crash report helps the maintainers fix it.',
  'Sent: the error, its stack trace, the command or tool name, the HAR version and the OS.',
  'Never sent: arguments, repository content, file contents or prompts.',
] as const;

/** Plain lines under a step header (no `==>` prefix: the header already says what this is). */
export function say(lines: readonly string[] | string): void {
  for (const line of typeof lines === 'string' ? [lines] : lines) emit(line);
}

/**
 * Inquirer's prompt prefix, behind the current line prefix: on onboarding's
 * rail, each question and its answer sit on the `│` margin like every line.
 */
function promptTheme(): { theme?: { prefix: { idle: string; done: string } } } {
  const margin = getLinePrefix();
  if (!margin) return {};
  return { theme: { prefix: { idle: `${margin}${chalk.blue('?')}`, done: `${margin}${chalk.green('✓')}` } } };
}

function explain(lines: readonly string[]): void {
  say(lines);
}

// ---------------------------------------------------------------------------
// Repository questions: commit gate, proofs, proof storage
// ---------------------------------------------------------------------------

export interface RepoFeatureOptions {
  repoPath: string;
  flow: FeatureFlow;
  /** `--yes`: ask nothing. */
  yes: boolean;
  flags: FeatureFlags;
  /** Onboarding scaffolds `.har/` now: unanswered questions take the documented defaults. */
  fresh?: boolean;
  /** Preferred gate mode / scope (`har preferences`), used by the older `--commit-gate always`. */
  preferredMode?: 'block' | 'warn';
  preferredScope?: 'worktrees' | 'all';
  /**
   * Onboarding's telemetry step already sends this repository to Kerno
   * (its runs and proofs included): the Kerno storage choice is on and fixed.
   */
  hqChosen?: boolean;
  /**
   * Refresh HAR's commit hooks when they are already installed (default true).
   * `maintain --finalize` only records the adaptation: it installs hooks only
   * for an answer given now (#588).
   */
  refreshHooks?: boolean;
  /** Lines shown before the proofs question (onboarding's preview of a proof on this repository). */
  proofPreview?: readonly string[];
  /** Draws where each proof goes once storage is chosen (onboarding's rail). */
  proofRoute?: (destinations: { name: string; detail: string }[]) => Promise<void>;
}

/** The answers to the gate and proof questions, gathered before anything is written. */
export interface RepoFeatureAnswers {
  /** The flag said `never`: keep the gate as it is and install nothing. */
  gateNever: boolean;
  /** A gate answer to record. */
  gate?: CommitGateChoice;
  /** A proof mode to record. */
  proofs?: FactoryProofMode;
  /** A push answer to record. */
  proofsPush?: boolean;
  /** Kerno chosen for proofs (here, or already by the telemetry step). */
  proofsHq?: boolean;
}

export interface RepoFeatureResult {
  gate: CommitGateState;
  proofs: ProofState;
  /** What changed this run, one line each. */
  changed: string[];
  /** Kerno was chosen for proofs but this machine is not connected. */
  hqConnectNeeded?: boolean;
  /** The gate is on, but its hooks were not installed: why (refused, or the install failed). */
  gateHooksNotInstalled?: string;
}

/**
 * A gate chosen earlier (or committed by a teammate) whose hooks this clone
 * lacks: git hooks are per clone and never committed, so install them now
 * (#656). Not on `maintain --finalize` (#588), nor under the `never` preference.
 */
function recordedGateHooksToInstall(options: RepoFeatureOptions, gate: CommitGateState): boolean {
  return (
    options.refreshHooks !== false &&
    commitGateHooksMissing(gate) &&
    readOnboardingPreferences().commitGate.install !== 'never'
  );
}

function configuredHooksPath(repoPath: string): string | undefined {
  try {
    return getHooksStatus(repoPath).configuredHooksPath;
  } catch {
    return undefined;
  }
}

/** The commit-gate and proof questions a flow still has to ask for this repository. */
export function pendingRepoQuestions(repoPath: string): string[] {
  const pending: string[] = [];
  if (!readCommitGateState(repoPath).recorded) pending.push('commit gate (off / warn / block)');
  const proofs = readProofState(repoPath);
  if (!proofs.recorded) pending.push('proofs (off / notes / notes+trailers)');
  else if (proofs.mode !== 'off' && proofs.push === undefined) pending.push('where proofs are stored');
  return pending;
}

const GATE_CHOICE_LABELS: Record<CommitGateChoice, string> = {
  off: 'off — no check',
  warn: 'warn — commit, with a warning when the change was not verified',
  block: 'block — refuse unverified commits in agent slots',
};

const PROOF_CHOICE_LABELS: Record<FactoryProofMode, string> = {
  off: 'off — nothing attested or written',
  notes: 'notes — a git note on each verified commit; commit messages untouched',
  'notes+trailers': 'notes+trailers — notes, plus Work-Unit, Factory-Run and Factory-Attestation trailers',
};

type StorageChoice = 'push' | 'hq';

async function askProofStorage(
  repoPath: string,
  current: boolean | undefined,
  hqChosen: boolean,
): Promise<StorageChoice[]> {
  explain(PROOF_STORAGE_EXPLANATION);
  if (hqChosen) say('Kerno: already on — step 4 sends this repository there: its telemetry, runs and proofs.');
  else say(`Kerno gets this repository’s ${hqReceivesText(repoPath)}.`);
  const picked = await prompter.checkbox<StorageChoice>(
    'proofStorage',
    'Besides local notes, where should proofs go? (space to toggle, enter to confirm)',
    [
      {
        name: 'Push the notes with the repository (published by the pre-push hook when a branch is pushed)',
        value: 'push',
        checked: current === true,
      },
      hqChosen
        ? {
            name: 'Kerno',
            value: 'hq',
            checked: true,
            disabled: 'already on: step 4 sends this repository’s telemetry, runs and proofs',
          }
        : {
            name: 'Kerno (proofs, plus this repository’s verify runs and agent telemetry)',
            value: 'hq',
            checked: isRepositorySentToHq(repoPath),
          },
    ],
  );
  return hqChosen && !picked.includes('hq') ? [...picked, 'hq'] : picked;
}

function isRepositorySentToHq(repoPath: string): boolean {
  try {
    const hq = hqDestination(readDestinations().destinations);
    if (!hq) return false;
    const reference = resolveRepositoryReference(repoPath);
    const entry = findRepositoryEntry(hq, {
      ...(reference.path ? { repoPath: reference.path } : {}),
      ...(reference.url ? { repositoryUrl: reference.url } : {}),
    });
    return Boolean(entry && entry.scope !== 'off');
  } catch {
    return false;
  }
}

/** Kerno chosen for proofs: add this repository (scope usage) when connected, else say how. */
function sendRepositoryToHq(repoPath: string): {
  connected: boolean;
  line: string;
} {
  const connection = getActivePortalConnection();
  if (!connection) {
    return {
      connected: false,
      line: 'Kerno: not connected — run har kerno connect, then pick this repository',
    };
  }
  if (isRepositorySentToHq(repoPath)) {
    return {
      connected: true,
      line: `Kerno: ${displayPortalTargetLabel(connection)} already receives this repository`,
    };
  }
  try {
    chooseHqRepositories([{ reference: resolveRepositoryReference(repoPath), scope: 'usage' }]);
    return {
      connected: true,
      line: `Kerno: ${displayPortalTargetLabel(connection)} now receives this repository’s proofs, runs and agent telemetry, at scope usage (more: har kerno repos add . --scope outline|full)`,
    };
  } catch (err) {
    return {
      connected: true,
      line: `Kerno: could not add this repository: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Ask (or take from flags, or default) the commit gate, proofs and proof
 * storage for one repository. Writes nothing: `applyRepoFeatureAnswers`
 * records the answers. An answer already recorded is kept (and shown) unless
 * a flag names a new one; `--yes` and a run without a terminal never turn on
 * anything new (onboarding a freshly scaffolded harness takes the documented
 * defaults: gate warn, proofs off).
 */
export async function askRepoFeatureQuestions(options: RepoFeatureOptions): Promise<RepoFeatureAnswers> {
  const { repoPath, flow, flags } = options;
  const ask = !options.yes && prompter.interactive();
  const gateBefore = readCommitGateState(repoPath);
  const proofsBefore = readProofState(repoPath);
  const answers: RepoFeatureAnswers = { gateNever: false };

  // Commit gate
  const flagged = commitGateFlagChoice(flags, options.preferredMode);
  if (flagged === 'never') answers.gateNever = true;
  else if (flagged) answers.gate = flagged;
  else if (!gateBefore.recorded) {
    if (ask) {
      explain(COMMIT_GATE_EXPLANATION);
      say(`More: ${COMMIT_GATE_DOCS_URL}`);
      // Offer what is configured: the installed gate, else the mode .har/stages.json
      // records (a 1.x upgrade keeps its block); off in maintain only when nothing is.
      const current =
        gateBefore.hooksInstalled || (flow === 'maintain' && gateBefore.configured)
          ? gateBefore.choice
          : flow === 'onboard'
            ? 'warn'
            : 'off';
      answers.gate = await prompter.select<CommitGateChoice>(
        'commitGate',
        'Commit gate for this repository?',
        COMMIT_GATE_CHOICES.map((value) => ({ name: GATE_CHOICE_LABELS[value], value })),
        current,
      );
    } else if (options.fresh) {
      answers.gate = 'warn';
    }
  } else if (ask) {
    say(
      recordedGateHooksToInstall(options, gateBefore) && !configuredHooksPath(repoPath)
        ? `Commit gate: ${gateBefore.choice} (chosen earlier) — installing its hooks in this clone (change: har env maintain --commit-gate off|warn|block)`
        : `Commit gate: ${gateBefore.choice} (chosen earlier; change: har env maintain --commit-gate off|warn|block)`,
    );
  }

  // Proofs
  if (flags.proofs !== undefined) {
    answers.proofs = flags.proofs;
  } else if (!proofsBefore.recorded) {
    if (ask) {
      say('');
      explain(PROOFS_EXPLANATION);
      if (options.proofPreview && options.proofPreview.length > 0) {
        say('');
        say(options.proofPreview);
        say('');
      }
      say(`More: ${PROOFS_DOCS_URL}`);
      answers.proofs = await prompter.select<FactoryProofMode>(
        'proofs',
        'Factory proofs for this repository?',
        FACTORY_PROOF_MODES.map((value) => ({ name: PROOF_CHOICE_LABELS[value], value })),
        'off',
      );
    } else if (options.fresh) {
      answers.proofs = 'off';
    }
  } else if (ask) {
    say(`Proofs: ${proofsBefore.mode} (chosen earlier; change: har env maintain --proofs off|notes|notes+trailers)`);
  }
  const proofMode = answers.proofs ?? proofsBefore.mode;

  // Proof storage: asked whenever proofs are on and the answer is new or missing.
  if (proofMode !== 'off') {
    if (flags.proofsPush !== undefined) {
      answers.proofsPush = flags.proofsPush;
      if (options.hqChosen) answers.proofsHq = true;
    } else if (ask && (answers.proofs !== undefined || proofsBefore.push === undefined)) {
      say('');
      const storage = await askProofStorage(repoPath, proofsBefore.push, options.hqChosen === true);
      answers.proofsPush = storage.includes('push');
      answers.proofsHq = storage.includes('hq');
      if (options.proofRoute) {
        await options.proofRoute([
          { name: 'refs/notes/factory', detail: 'this machine, always' },
          ...(answers.proofsPush ? [{ name: 'origin', detail: 'pushed with the repository when a branch is pushed' }] : []),
          ...(answers.proofsHq ? [{ name: 'Kerno', detail: 'with its verify runs and agent telemetry' }] : []),
        ]);
      }
    } else if (options.hqChosen) {
      answers.proofsHq = true;
    }
  }
  return answers;
}

/**
 * Record the gate and proof answers, and install HAR's commit hooks only when
 * an answer needs them (refreshed when already there). `quiet` leaves the
 * one-line-per-change report to the caller.
 */
export function applyRepoFeatureAnswers(
  options: RepoFeatureOptions,
  answers: RepoFeatureAnswers,
  output: { quiet?: boolean } = {},
): RepoFeatureResult {
  const { repoPath, flow, flags } = options;
  const changed: string[] = [];
  const gateBefore = readCommitGateState(repoPath);
  const proofsBefore = readProofState(repoPath);

  if (answers.proofs !== undefined) {
    const removed = recordProofMode(repoPath, answers.proofs);
    changed.push(`Proofs: ${answers.proofs} (HAR_FACTORY_PROOF in .har/harness.env)`);
    if (removed.length > 0) info(`Removed proof setup HAR added (notes kept): ${removed.join('; ')}`);
  }
  const proofMode = answers.proofs ?? proofsBefore.mode;

  let hqConnectNeeded = false;
  if (proofMode !== 'off' && answers.proofsPush !== undefined) {
    recordProofPush(repoPath, answers.proofsPush);
    changed.push(
      `Proof notes: ${answers.proofsPush ? 'pushed with the repository when a branch is pushed (pre-push hook)' : 'local only'} (HAR_FACTORY_PROOF_PUSH)`,
    );
  }
  // Kerno from the telemetry step is added there, at its scope; here only when chosen for proofs alone.
  if (proofMode !== 'off' && answers.proofsHq && !options.hqChosen) {
    const hq = sendRepositoryToHq(repoPath);
    changed.push(hq.line);
    hqConnectNeeded = !hq.connected;
  }

  const flagged = commitGateFlagChoice(flags, options.preferredMode);
  if (answers.gate !== undefined) {
    recordCommitGateChoice(
      repoPath,
      answers.gate,
      flow,
      flags.gateScope ?? (flagged ? options.preferredScope : undefined),
    );
    changed.push(`Commit gate: ${answers.gate} (commitGate in .har/stages.json)`);
  } else if (flags.gateScope && gateBefore.recorded) {
    recordCommitGateChoice(repoPath, gateBefore.choice, gateBefore.recordedBy ?? flow, flags.gateScope);
  }

  // Hooks: installed when an answer given now needs them, or when a gate chosen
  // earlier has none in this clone (#656); refreshed when already there.
  const gateChoice = answers.gate ?? gateBefore.choice;
  const needed = gateChoice !== 'off' || proofMode !== 'off';
  const answeredNow = answers.gate !== undefined || answers.proofs !== undefined;
  const alreadyInstalled = gateBefore.hooksInstalled || gateBefore.postCommitInstalled;
  const refresh = alreadyInstalled && options.refreshHooks !== false;
  const recordedMissing = answers.gate === undefined && recordedGateHooksToInstall(options, gateBefore);
  let gateHooksNotInstalled: string | undefined;
  if (!answers.gateNever && needed && (answeredNow || refresh || recordedMissing)) {
    if (proofMode !== 'off' && process.env.NODE_ENV !== 'test') {
      const factoryProof = ensureFactoryProof(path.resolve(repoPath));
      (factoryProof.status === 'failed' ? warn : info)(describeEnsureFactoryProof(factoryProof));
    }
    const outcome = reportCommitHooksInstall(installCommitHooks(repoPath));
    if (!outcome.installed && gateChoice !== 'off') gateHooksNotInstalled = outcome.reason;
  } else if (gateChoice !== 'off' && !alreadyInstalled) {
    if (answers.gateNever) gateHooksNotInstalled = '--commit-gate never';
    else if (options.refreshHooks !== false && readOnboardingPreferences().commitGate.install === 'never') {
      gateHooksNotInstalled = 'your preference commitGate.install is never (change: har preferences)';
    }
  }

  if (!output.quiet) for (const line of changed) success(line);
  return {
    gate: readCommitGateState(repoPath),
    proofs: readProofState(repoPath),
    changed,
    ...(hqConnectNeeded ? { hqConnectNeeded } : {}),
    ...(gateHooksNotInstalled ? { gateHooksNotInstalled } : {}),
  };
}

/** Ask, then record: what `har env maintain` did before the questions moved ahead of the writes. */
export async function runRepoFeatureQuestions(options: RepoFeatureOptions): Promise<RepoFeatureResult> {
  return applyRepoFeatureAnswers(options, await askRepoFeatureQuestions(options));
}

// ---------------------------------------------------------------------------
// Telemetry consent
// ---------------------------------------------------------------------------

/** `--telemetry`: on, off, or a level. */
export function parseTelemetryFlag(
  raw: unknown,
): { consent: 'granted' | 'declined'; level?: TelemetryLevel } | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'on') return { consent: 'granted' };
  const level = parseTelemetryLevel(raw);
  if (!level) throw new Error(`Unknown --telemetry value: ${String(raw)}. Use on, off, full, outline or usage`);
  return level === 'off' ? { consent: 'declined', level } : { consent: 'granted', level };
}

/**
 * The consent needs asking: nobody answered, it was inferred from an earlier
 * install, or `har onboard --yes` took the default without asking anyone.
 */
export function telemetryConsentPending(consent: AgentHookConsent = readAgentHookConsent()): boolean {
  return consent.state === 'unset' || consent.origin === 'grandfathered' || consent.origin === 'onboard-yes';
}

/**
 * Record a telemetry answer. Granted: consent recorded and, when telemetry was
 * off (or a level was named), the level written; the hooks are installed by the
 * caller or the next launch. Declined: consent recorded, level off, and export
 * stopped; hooks already in the settings stay until `har telemetry uninstall`.
 */
export function applyTelemetryAnswer(
  answer: { consent: 'granted' | 'declined'; level?: TelemetryLevel; skipAgents?: readonly AgentSettingsAgent[] },
  flow: FeatureFlow | 'onboard-yes',
): TelemetryLevel {
  // Read before recording: replacing a grandfathered record changes what an unstored level reads as.
  const current = getTelemetryLevel();
  const chosenBefore = hasTelemetryPreference();
  recordAgentHookConsent(answer.consent, flow, answer.skipAgents ? { skipAgents: answer.skipAgents } : {});
  if (answer.consent === 'declined') {
    writeTelemetryLevel('off');
    try {
      disableOtelHooksExport();
    } catch (err) {
      warn(`Could not refresh hooks config: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'off';
  }
  const level = answer.level ?? (current === 'off' ? DEFAULT_TELEMETRY_LEVEL : current);
  // A machine where nobody chose a level gets the one this answer implies.
  if (answer.level !== undefined || current === 'off' || !chosenBefore) writeTelemetryLevel(level);
  return level;
}

// ---------------------------------------------------------------------------
// Crash reports
// ---------------------------------------------------------------------------

/**
 * Ask whether crash reports may go to the HAR maintainers. Only builds with a
 * Sentry DSN (the published package) ask. A flag answers without a prompt;
 * `--yes`, a run without a terminal, DO_NOT_TRACK and HAR_ERROR_REPORTING keep
 * the current state (on unless the user opted out). With `onlyIfUnset`, an
 * answer already recorded is kept (maintain).
 */
export async function resolveErrorReportingQuestion(options: {
  yes: boolean;
  flag?: 'on' | 'off';
  onlyIfUnset?: boolean;
  /** Runs just before the question is explained and asked (a step header). */
  onAsk?: () => void;
}): Promise<boolean | undefined> {
  const state = resolveErrorReporting();
  if (!state.dsnConfigured) return undefined;
  if (options.flag !== undefined) return writeErrorReportingPreference(options.flag === 'on').enabled;
  if (!errorReportingQuestionOpen(options)) return state.enabled;
  options.onAsk?.();
  explain(ERROR_REPORTING_EXPLANATION);
  const enabled = await prompter.confirm('errorReporting', 'Send crash reports to the HAR maintainers?', state.enabled);
  return writeErrorReportingPreference(enabled).enabled;
}

/** The crash-report question will be asked now (a build with a DSN, a terminal, no flag or override). */
export function errorReportingQuestionOpen(options: { yes: boolean; flag?: 'on' | 'off'; onlyIfUnset?: boolean }): boolean {
  const state = resolveErrorReporting();
  if (!state.dsnConfigured || options.flag !== undefined) return false;
  if (options.yes || !prompter.interactive() || state.source === 'do-not-track' || state.source === 'env') return false;
  return !(options.onlyIfUnset && readErrorReportingPreference().enabled !== undefined);
}

/** The crash-report question is still open on this machine. */
export function errorReportingPending(): boolean {
  const state = resolveErrorReporting();
  return state.dsnConfigured && state.source === 'default';
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

export function describeGateLine(gate: CommitGateState, changeCommand: string, notInstalledReason?: string): string {
  const change = `${changeCommand} --commit-gate off|warn|block`;
  // A mode without its hooks checks nothing: never present it as enforced.
  if (gate.choice !== 'off' && !gate.hooksInstalled) {
    if (notInstalledReason) {
      return `Commit gate:   ${gate.choice}, hooks not installed (${notInstalledReason}), so nothing is checked (install: har hooks install; change: ${change})`;
    }
    return gate.recorded
      ? `Commit gate:   ${gate.choice} chosen, but the gate hooks are not installed, so nothing is checked (install: har hooks install; change: ${change})`
      : `Commit gate:   not chosen yet — .har/stages.json says ${gate.choice}, but the gate hooks are not installed, so nothing is checked (choose: ${change})`;
  }
  const installed = gate.choice === 'off' ? '' : ', hooks installed';
  const recorded = gate.recorded ? '' : ' — not chosen yet';
  return `Commit gate:   ${gate.choice}${installed}${recorded} (change: ${change})`;
}

export function describeProofLines(proofs: ProofState, changeCommand: string): string[] {
  const lines = [
    `Proofs:        ${proofs.mode}${proofs.recorded ? '' : ' — not chosen yet'} (change: ${changeCommand} --proofs off|notes|notes+trailers${proofs.mode === 'off' ? '' : '; off: har proof disable'})`,
  ];
  if (proofs.mode !== 'off') {
    lines.push(
      `Proof notes:   ${proofs.push ? 'pushed with the repository when a branch is pushed' : 'local only'} (change: ${changeCommand} --${proofs.push ? 'no-' : ''}proofs-push${proofs.push ? '; publish now: har proof publish' : ''})`,
    );
  }
  return lines;
}

export function describeTelemetryLine(consent: AgentHookConsent): string {
  const how = consent.state === 'granted' ? 'har telemetry disable | uninstall' : 'har telemetry enable';
  let state: string;
  if (consent.state === 'unset') {
    const earlier = detectExistingHarHooks();
    state =
      earlier.length > 0
        ? `not answered yet — hooks from an earlier HAR are in ${earlier.map(tildePath).join(', ')}`
        : 'not answered yet — no hooks installed';
  } else if (consent.origin === 'grandfathered') {
    state = `${describeAgentHookConsent(consent)} — not confirmed yet`;
  } else {
    state = describeAgentHookConsent(consent);
  }
  return `Telemetry:     ${state} (change: ${how})`;
}

/**
 * The summary line for telemetry that is on but reaches nothing: Mission
 * Control not running (nor set up to start), no other destination and no HAR
 * Kerno. Undefined when something receives the traces, or telemetry is off.
 */
export function describeTelemetryNowhereLine(options: {
  consent: AgentHookConsent;
  level: TelemetryLevel;
  controlStarted: boolean;
  /** The repository the summary is about: explains a Kerno that cannot match its sessions. */
  repoPath?: string;
}): string | undefined {
  if (options.consent.state !== 'granted' || options.level === 'off' || options.controlStarted) return undefined;
  let route: ReturnType<typeof resolveAgentTelemetryRoute>['route'];
  try {
    route = resolveAgentTelemetryRoute(getOtelHooksHome()).route;
  } catch {
    return undefined;
  }
  const blocked = options.repoPath ? hqSessionsBlockedByRemote(options.repoPath) : undefined;
  if (blocked) {
    // Anything but Kerno receiving the sessions (Mission Control, another destination)?
    const others =
      route.mode === 'fanout' &&
      (route.missionControl !== undefined || route.destinations.some((destination) => destination.preset !== 'hq'));
    return others ? undefined : `Traces go:     ${describeHqWithoutRemote(blocked)}`;
  }
  if (routeDestinationNames(route).length > 0) return undefined;
  return `Traces go:     ${TELEMETRY_NOWHERE_TEXT}`;
}

/**
 * This repository goes to Kerno, but Kerno cannot get its agent sessions:
 * otel-hook matches a session to a repository by its remote URL, and the
 * Kerno entry has none (no `origin`, or one that is not a URL). Undefined when
 * Kerno does not list this repository, or lists it with a URL.
 */
export function hqSessionsBlockedByRemote(repoPath: string): { scope: string; repoPath: string } | undefined {
  try {
    const hq = hqDestination(readDestinations().destinations);
    if (!hq || !hq.enabled) return undefined;
    const reference = resolveRepositoryReference(repoPath);
    const entry = findRepositoryEntry(hq, {
      ...(reference.path ? { repoPath: reference.path } : {}),
      ...(reference.url ? { repositoryUrl: reference.url } : {}),
    });
    if (!entry || entry.scope === 'off' || repositoryKey(entry.url)) return undefined;
    return { scope: entry.scope, repoPath };
  } catch {
    return undefined;
  }
}

/**
 * The to-do for agent sessions that reach nothing, for maintain's checklist
 * and onboard's Next list. Undefined when they reach something.
 */
export function describeTelemetryNowhereTodo(options: Parameters<typeof describeTelemetryNowhereLine>[0]): string | undefined {
  if (!describeTelemetryNowhereLine(options)) return undefined;
  const blocked = options.repoPath ? hqSessionsBlockedByRemote(options.repoPath) : undefined;
  if (blocked) {
    return `Give this repository a URL origin so Kerno gets its agent sessions: git remote add origin <url> (or git remote set-url origin <url>), then har kerno repos add . --scope ${blocked.scope}`;
  }
  return 'Send the agent sessions somewhere: har control up, or har kerno connect';
}

/** Whether `repoPath` has a URL remote (`origin`) Kerno can match its agent sessions by. */
export function hasUrlRemote(repoPath: string): boolean {
  try {
    return Boolean(repositoryKey(resolveRepositoryReference(repoPath).url));
  } catch {
    return false;
  }
}

/**
 * Why Kerno gets this repository's runs and proofs but not its agent
 * sessions, and the fix: no `origin`, an `origin` that is a local path, or a
 * URL `origin` added after Kerno listed the repository.
 */
export function describeHqWithoutRemote(options: { scope: string; repoPath: string }): string {
  const why = 'Kerno gets this repository’s runs and proofs, but not its agent sessions: sessions are matched to a repository by its remote URL';
  const readd = `har kerno repos add . --scope ${options.scope}`;
  if (hasUrlRemote(options.repoPath)) return `${why}, and Kerno lists this one without it. Fix: ${readd}`;
  return readGitRemote(options.repoPath)
    ? `${why}, and this repository’s origin is a local path, not a URL. Fix: git remote set-url origin <url>, then ${readd}`
    : `${why}, and this repository has no origin remote. Fix: git remote add origin <url>, then ${readd}`;
}

/** Agent sessions are recorded but nothing receives them, and the three ways out. */
export const TELEMETRY_NOWHERE_TEXT =
  'nowhere yet — Mission Control is not running and no other destination is set. ' +
  'Fix: har control up   •   or: har telemetry destination add <name> …   •   or: har kerno connect';

/**
 * The crash-report summary line of `har onboard` and `har env maintain`. They
 * suppress the first-run notice at the top; when their question was not asked
 * (--yes, no terminal) and reporting is on only by default, this line is the
 * notice: what is sent and what never is, recorded as shown.
 */
export function describeErrorReportingSummaryLine(): string {
  const state = resolveErrorReporting();
  if (state.dsnConfigured && state.enabled && state.source === 'default') {
    const pending = maybeShowErrorReportingNotice({ print: true, write: () => undefined });
    if (pending) {
      return 'Crash reports: on (default, not asked) — sent: the error, its stack trace, the command, the HAR version and the OS; never arguments, file contents or prompts (change: har error-reporting off)';
    }
  }
  return describeErrorReportingLine();
}

export function describeErrorReportingLine(): string {
  const state = resolveErrorReporting();
  if (!state.dsnConfigured) return 'Crash reports: not built into this HAR (source build)';
  const why =
    state.source === 'default'
      ? ' (default)'
      : state.source === 'env'
        ? ' (HAR_ERROR_REPORTING)'
        : state.source === 'do-not-track'
          ? ' (DO_NOT_TRACK)'
          : '';
  return `Crash reports: ${state.enabled ? 'on' : 'off'}${why} (change: har error-reporting ${state.enabled ? 'off' : 'on'})`;
}

