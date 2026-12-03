import * as path from 'path';
import inquirer from 'inquirer';
import {
  describeAgentHookConsent,
  detectExistingHarHooks,
  readAgentHookConsent,
  recordAgentHookConsent,
  type AgentHookConsent,
} from '../core/agent-hook-consent';
import {
  detectInstalledAgents,
  inspectAgentSettings,
  tildePath,
  type AgentSettingsFile,
} from '../core/agent-settings';
import { installCommitHooksAndReport } from '../core/commit-gate-onboarding';
import { describeRepositoryEntry, findRepositoryEntry, resolveRepositoryReference } from '../core/destination-scopes';
import {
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
import {
  disableOtelHooksExport,
  getOtelHooksHome,
  OTEL_HOOKS_PACKAGE_NAME,
  OTEL_HOOKS_VERSION,
} from '../core/otel-hooks';
import { getActivePortalConnection, displayPortalTargetLabel } from '../core/portal-targets';
import { installedPrefixPackageVersion } from '../core/prefix-package';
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
import { getDestinationsPath, readDestinations } from '../core/telemetry-destinations';
import { resolveAgentTelemetryRoute, routeDestinationNames } from '../core/telemetry-route';
import type { HarDestination } from '../harness/schema';
import { info, success, warn } from '../utils/logging';

/**
 * The questions `har onboard` and `har env maintain` ask about optional
 * features: the commit gate, proofs and where they are stored, telemetry
 * consent and crash reports. Each is explained in a few plain lines, asked
 * once, and recorded (see `core/feature-choices.ts`), so a later run neither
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
      },
    ]);
    return answer[name];
  },
  async confirm(name: string, message: string, defaultValue: boolean): Promise<boolean> {
    const answer = await inquirer.prompt<Record<string, boolean>>([
      { type: 'confirm', name, message, default: defaultValue },
    ]);
    return answer[name];
  },
  async checkbox<T extends string>(
    name: string,
    message: string,
    choices: ReadonlyArray<{ name: string; value: T; checked?: boolean }>,
  ): Promise<T[]> {
    const answer = await inquirer.prompt<Record<string, T[]>>([
      { type: 'checkbox', name, message, choices: [...choices] },
    ]);
    return answer[name] ?? [];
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

export const COMMIT_GATE_EXPLANATION = [
  'Commit gate — HAR’s pre-commit hook checks that the exact change being committed passed',
  'a full verify (har env verify <slot> --full).',
  '  off    no check; commits are never stopped',
  '  warn   unverified commits go through with a warning, in slots and in the main checkout',
  '  block  in agent slots, unverified commits are refused; in the main checkout they get a warning',
  '         (set commitGate.scope to "all" in .har/stages.json to block there too)',
  'People can always bypass it: HAR_SKIP_GATE=1 git commit …, or git commit --no-verify.',
] as const;

export const PROOFS_EXPLANATION = [
  'Factory proofs — each passing full verify produces an attestation of what ran: the stages, their',
  'results and the exact git tree. It is bound to the slot’s work unit when the slot has one, stored',
  'as a git note on the commit (refs/notes/factory), and checked with har proof verify.',
  `Turning proofs on installs a pinned git-factory (@osfactory/factory-proof@${FACTORY_PROOF_VERSION}) under ~/.har/factory-proof`,
  'and adds a notes fetch refspec and notes.rewriteRef to this repository’s git config.',
  '  off             nothing is attested, installed or written',
  '  notes           a git note on each verified commit; commit messages are untouched',
  '  notes+trailers  notes, plus trailers in each commit message (Factory-Run, and Work-Unit when bound)',
] as const;

export const PROOF_STORAGE_EXPLANATION = [
  'Where proofs are stored. Local git notes (refs/notes/factory) are always written: they stay on',
  'this machine, attached to the commits, and har proof verify checks them. You can also:',
  '  push them with the repository — har proof sync fetches the remote’s notes, merges yours and pushes,',
  '    never forcing and never deleting; har env complete runs it. Anyone with access to the repository',
  '    can read them, teammates and CI see them only after a sync, and hosts do not show notes in their UI.',
  '  send them to HAR HQ — runs, proofs and usage of this repository go to the hosted HAR HQ (har hq connect,',
  '    then pick the repository) and are shown per work unit and commit, without relying on git notes.',
  '    HQ gets this repository at the scope you choose (usage by default; outline or full with',
  '    har hq repos add . --scope …). Stop: har hq repos remove .',
] as const;

/**
 * The telemetry consent explanation. It names only the agents installed on
 * this machine (`detectInstalledAgents`), which are the only ones HAR writes
 * hooks for; one installed later is hooked by the next `har env launch` or
 * `har telemetry enable`, under the same consent.
 */
export function telemetryExplanation(agents: readonly AgentSettingsFile[] = detectInstalledAgents()): string[] {
  const named = agents.map((file) => `${file.label} (${tildePath(file.path)})`);
  const list = named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}` : named[0];
  return [
    'Telemetry — HAR’s hooks record your coding agents’ sessions: usage per request (tokens, cost), each',
    'step and tool call, and at level full the prompt, reply and tool text. It goes to Mission Control on',
    'this machine, and to HAR HQ only if you connect it.',
    ...(list
      ? [
          `Turning it on adds hook entries to the global settings of ${list}.`,
          'HAR keeps a backup of each file. An agent you install later gets its hooks at the next har env launch.',
        ]
      : [
          'No coding agent was found on this machine (~/.claude, ~/.codex, ~/.cursor): turning it on writes no',
          'agent settings now. An agent you install later gets its hooks at the next har env launch.',
        ]),
    'Turn it off: har telemetry disable   •   remove the hooks and restore the files: har telemetry uninstall',
  ];
}

export const ERROR_REPORTING_EXPLANATION = [
  'Crash reports — when the HAR CLI or MCP server crashes or a command fails, HAR sends the error,',
  'its stack trace, the command or tool name, the HAR version and the OS to the HAR maintainers.',
  'No arguments, repository content, file contents or prompts. On by default.',
] as const;

function explain(lines: readonly string[]): void {
  process.stderr.write('\n');
  for (const line of lines) info(line);
}

// ---------------------------------------------------------------------------
// Telemetry state
// ---------------------------------------------------------------------------

const PRESET_LABELS: Record<string, string> = {
  'mission-control': 'Mission Control',
  hq: 'HAR HQ',
  'git-notes': 'git notes',
  langfuse: 'Langfuse',
  otlp: 'OTLP backend',
};

function describeDestinationLine(destination: HarDestination): string {
  const receives = [
    ...destination.signals,
    ...(['records', 'proofs', 'evidence'] as const).filter((kind) => destination[kind]),
  ];
  const label = PRESET_LABELS[destination.preset] ?? destination.preset;
  return `${destination.name} — ${label}, ${destination.enabled ? 'enabled' : 'disabled'}: ${receives.length > 0 ? receives.join(', ') : 'nothing'}`;
}

/** Where telemetry goes today and what can be done from there. Read-only. */
export function printTelemetryState(): void {
  info('Telemetry on this machine today:');
  try {
    const destinations = readDestinations().destinations;
    info(`  Destinations (${tildePath(getDestinationsPath())}):`);
    if (destinations.length === 0) info('    none — nothing leaves this machine');
    for (const destination of destinations) {
      info(`    • ${describeDestinationLine(destination)}`);
      if (destination.preset === 'hq') {
        const repositories = destination.repositories ?? [];
        info(
          `      repositories sent: ${repositories.length > 0 ? repositories.map((entry) => describeRepositoryEntry(entry)).join('; ') : 'none chosen — nothing is sent'}`,
        );
      }
    }
  } catch (err) {
    warn(
      `  Destinations: could not read ${tildePath(getDestinationsPath())}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const hooked = inspectAgentSettings().filter((file) => file.harHookEvents.length > 0);
  info(
    `  Agent hooks: ${hooked.length > 0 ? hooked.map((file) => `${file.label} (${tildePath(file.path)})`).join(', ') : 'none installed'}`,
  );
  const version = installedPrefixPackageVersion(getOtelHooksHome(), OTEL_HOOKS_PACKAGE_NAME);
  info(
    `  otel-hook: ${version ? `${version}${version === OTEL_HOOKS_VERSION ? '' : ` (HAR pins ${OTEL_HOOKS_VERSION})`}` : `not installed (HAR pins ${OTEL_HOOKS_VERSION})`}`,
  );
  info(`  Consent: ${describeConsentForState(readAgentHookConsent())}`);
  info('  By default everything is stored locally, in Mission Control; nothing else leaves this machine');
  info('  until you add a destination.');
  info('What you can do:');
  info(
    '  • Send a copy to Langfuse: har telemetry destination add langfuse --preset langfuse --host <url> --public-key <pk> --secret-key <sk>',
  );
  info('  • Send a copy to Datadog, Grafana, Honeycomb or an OpenTelemetry Collector:');
  info(
    '      har telemetry destination add <name> --preset otlp --endpoint <url>   (https://harproject.dev/docs/guides/otlp-backends/)',
  );
  info('  • Connect the hosted HAR HQ: har hq connect');
  info('  • Turn telemetry off: har telemetry disable   •   remove the hooks: har telemetry uninstall');
}

function describeConsentForState(consent: AgentHookConsent): string {
  if (consent.state === 'unset') {
    const earlier = detectExistingHarHooks();
    if (earlier.length > 0)
      return `not recorded — hooks from an earlier HAR are in ${earlier.map(tildePath).join(', ')}`;
  }
  return describeAgentHookConsent(consent);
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
  /** Onboarding just scaffolded `.har/`: unanswered questions take the documented defaults. */
  fresh?: boolean;
  /** Preferred gate mode / scope (`har preferences`), used by the older `--commit-gate always`. */
  preferredMode?: 'block' | 'warn';
  preferredScope?: 'worktrees' | 'all';
}

export interface RepoFeatureResult {
  gate: CommitGateState;
  proofs: ProofState;
  /** What changed this run, one line each. */
  changed: string[];
  /** HAR HQ was chosen for proofs but this machine is not connected. */
  hqConnectNeeded?: boolean;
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
  notes: 'notes — a git note on each verified commit',
  'notes+trailers': 'notes+trailers — notes, plus trailers in commit messages',
};

type StorageChoice = 'push' | 'hq';

async function askProofStorage(repoPath: string, current: boolean | undefined): Promise<StorageChoice[]> {
  explain(PROOF_STORAGE_EXPLANATION);
  return prompter.checkbox<StorageChoice>(
    'proofStorage',
    'Besides local notes, where should proofs go? (space to toggle, enter to confirm)',
    [
      {
        name: 'Push notes with the repository (har proof sync, run by har env complete)',
        value: 'push',
        checked: current === true,
      },
      {
        name: 'HAR HQ (this repository’s runs, proofs and usage)',
        value: 'hq',
        checked: isRepositorySentToHq(repoPath),
      },
    ],
  );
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

/** HAR HQ chosen for proofs: add this repository (scope usage) when connected, else say how. */
function sendRepositoryToHq(repoPath: string): {
  connected: boolean;
  line: string;
} {
  const connection = getActivePortalConnection();
  if (!connection) {
    return {
      connected: false,
      line: 'HAR HQ: not connected — run har hq connect, then pick this repository',
    };
  }
  if (isRepositorySentToHq(repoPath)) {
    return {
      connected: true,
      line: `HAR HQ: ${displayPortalTargetLabel(connection)} already receives this repository`,
    };
  }
  try {
    chooseHqRepositories([{ reference: resolveRepositoryReference(repoPath), scope: 'usage' }]);
    return {
      connected: true,
      line: `HAR HQ: ${displayPortalTargetLabel(connection)} now receives this repository’s runs, proofs and usage (more: har hq repos add . --scope outline|full)`,
    };
  } catch (err) {
    return {
      connected: true,
      line: `HAR HQ: could not add this repository: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Ask (or take from flags, or default) the commit gate, proofs and proof
 * storage for one repository, record the answers, and install HAR's commit
 * hooks only when an answer needs them. An answer already recorded is kept
 * unless a flag names a new one; `--yes` and a run without a terminal never
 * turn on anything new (onboarding a freshly scaffolded harness takes the
 * documented defaults: gate warn, proofs off).
 */
export async function runRepoFeatureQuestions(options: RepoFeatureOptions): Promise<RepoFeatureResult> {
  const { repoPath, flow, flags } = options;
  const ask = !options.yes && prompter.interactive();
  const changed: string[] = [];
  const gateBefore = readCommitGateState(repoPath);
  const proofsBefore = readProofState(repoPath);

  // Commit gate
  const flagged = commitGateFlagChoice(flags, options.preferredMode);
  let gateAnswer: CommitGateChoice | undefined;
  if (flagged && flagged !== 'never') {
    gateAnswer = flagged;
  } else if (flagged === undefined && !gateBefore.recorded) {
    if (ask) {
      explain(COMMIT_GATE_EXPLANATION);
      // Offer what runs today; a gate whose hooks are not installed is off in practice.
      const current = gateBefore.hooksInstalled ? gateBefore.choice : flow === 'onboard' ? 'warn' : 'off';
      gateAnswer = await prompter.select<CommitGateChoice>(
        'commitGate',
        'Commit gate for this repository?',
        COMMIT_GATE_CHOICES.map((value) => ({
          name: GATE_CHOICE_LABELS[value],
          value,
        })),
        current,
      );
    } else if (options.fresh) {
      gateAnswer = 'warn';
    }
  }

  // Proofs
  let proofAnswer: FactoryProofMode | undefined;
  if (flags.proofs !== undefined) {
    proofAnswer = flags.proofs;
  } else if (!proofsBefore.recorded) {
    if (ask) {
      explain(PROOFS_EXPLANATION);
      proofAnswer = await prompter.select<FactoryProofMode>(
        'proofs',
        'Factory proofs for this repository?',
        FACTORY_PROOF_MODES.map((value) => ({
          name: PROOF_CHOICE_LABELS[value],
          value,
        })),
        'off',
      );
    } else if (options.fresh) {
      proofAnswer = 'off';
    }
  }

  if (proofAnswer !== undefined) {
    const removed = recordProofMode(repoPath, proofAnswer);
    changed.push(`Proofs: ${proofAnswer} (HAR_FACTORY_PROOF in .har/harness.env)`);
    if (removed.length > 0) info(`Removed proof setup HAR added (notes kept): ${removed.join('; ')}`);
  }
  const proofMode = proofAnswer ?? proofsBefore.mode;

  // Proof storage: asked whenever proofs are on and the answer is new or missing.
  let hqConnectNeeded = false;
  if (proofMode !== 'off') {
    if (flags.proofsPush !== undefined) {
      recordProofPush(repoPath, flags.proofsPush);
      changed.push(
        `Proof notes: ${flags.proofsPush ? 'pushed with the repository' : 'local only'} (HAR_FACTORY_PROOF_PUSH)`,
      );
    } else if (ask && (proofAnswer !== undefined || proofsBefore.push === undefined)) {
      const storage = await askProofStorage(repoPath, proofsBefore.push);
      const push = storage.includes('push');
      recordProofPush(repoPath, push);
      changed.push(
        `Proof notes: ${push ? 'pushed with the repository (har env complete runs har proof sync)' : 'local only'}`,
      );
      if (storage.includes('hq')) {
        const hq = sendRepositoryToHq(repoPath);
        changed.push(hq.line);
        hqConnectNeeded = !hq.connected;
      }
    }
  }

  if (gateAnswer !== undefined) {
    recordCommitGateChoice(
      repoPath,
      gateAnswer,
      flow,
      flags.gateScope ?? (flagged ? options.preferredScope : undefined),
    );
    changed.push(`Commit gate: ${gateAnswer} (commitGate in .har/stages.json)`);
  } else if (flags.gateScope && gateBefore.recorded) {
    recordCommitGateChoice(repoPath, gateBefore.choice, gateBefore.recordedBy ?? flow, flags.gateScope);
  }

  // Hooks: installed when an answer given now needs them, refreshed when already there.
  const gateChoice = gateAnswer ?? gateBefore.choice;
  const needed = gateChoice !== 'off' || proofMode !== 'off';
  const answeredNow = gateAnswer !== undefined || proofAnswer !== undefined;
  const alreadyInstalled = gateBefore.hooksInstalled || gateBefore.postCommitInstalled;
  if (flagged !== 'never' && needed && (answeredNow || alreadyInstalled)) {
    if (proofMode !== 'off' && process.env.NODE_ENV !== 'test') {
      const factoryProof = ensureFactoryProof(path.resolve(repoPath));
      (factoryProof.status === 'failed' ? warn : info)(describeEnsureFactoryProof(factoryProof));
    }
    installCommitHooksAndReport(repoPath);
  }

  for (const line of changed) success(line);
  return {
    gate: readCommitGateState(repoPath),
    proofs: readProofState(repoPath),
    changed,
    ...(hqConnectNeeded ? { hqConnectNeeded } : {}),
  };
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
  answer: { consent: 'granted' | 'declined'; level?: TelemetryLevel },
  flow: FeatureFlow | 'onboard-yes',
): TelemetryLevel {
  recordAgentHookConsent(answer.consent, flow);
  if (answer.consent === 'declined') {
    writeTelemetryLevel('off');
    try {
      disableOtelHooksExport();
    } catch (err) {
      warn(`Could not refresh hooks config: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'off';
  }
  const current = getTelemetryLevel();
  const level = answer.level ?? (current === 'off' ? DEFAULT_TELEMETRY_LEVEL : current);
  // A machine where nobody chose a level gets the one this answer implies.
  if (answer.level !== undefined || current === 'off' || !hasTelemetryPreference()) writeTelemetryLevel(level);
  return level;
}

/**
 * `har env maintain`: show where telemetry goes and ask for consent when it is
 * not recorded or was only inferred (grandfathered). A `--telemetry` flag
 * answers without asking; `--yes` and a run without a terminal keep it.
 */
export async function runMaintainTelemetryQuestion(options: {
  yes: boolean;
  flag?: string;
}): Promise<{ consent: AgentHookConsent; changed: boolean }> {
  const flagged = parseTelemetryFlag(options.flag);
  if (flagged) {
    applyTelemetryAnswer(flagged, 'maintain');
    return { consent: readAgentHookConsent(), changed: true };
  }
  const consent = readAgentHookConsent();
  if (!telemetryConsentPending(consent) || options.yes || !prompter.interactive()) {
    return { consent, changed: false };
  }
  explain(telemetryExplanation());
  printTelemetryState();
  const granted = await prompter.confirm(
    'telemetry',
    'Let HAR install and keep its telemetry hooks in your agents’ global settings?',
    true,
  );
  applyTelemetryAnswer({ consent: granted ? 'granted' : 'declined' }, 'maintain');
  if (granted) {
    info(
      detectExistingHarHooks().length > 0
        ? 'Telemetry consent recorded; your existing hooks keep working.'
        : 'Telemetry consent recorded; the next har env launch installs the hooks (or now: har telemetry enable).',
    );
  } else {
    info('Telemetry off. Hooks already in your settings export nothing; remove them: har telemetry uninstall');
  }
  return { consent: readAgentHookConsent(), changed: true };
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
}): Promise<boolean | undefined> {
  const state = resolveErrorReporting();
  if (!state.dsnConfigured) return undefined;
  if (options.flag !== undefined) return writeErrorReportingPreference(options.flag === 'on').enabled;
  if (options.yes || !prompter.interactive() || state.source === 'do-not-track' || state.source === 'env') {
    return state.enabled;
  }
  if (options.onlyIfUnset && readErrorReportingPreference().enabled !== undefined) return state.enabled;
  explain(ERROR_REPORTING_EXPLANATION);
  const enabled = await prompter.confirm('errorReporting', 'Send crash reports to the HAR maintainers?', state.enabled);
  return writeErrorReportingPreference(enabled).enabled;
}

/** The crash-report question is still open on this machine. */
export function errorReportingPending(): boolean {
  const state = resolveErrorReporting();
  return state.dsnConfigured && state.source === 'default';
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

export function describeGateLine(gate: CommitGateState, changeCommand: string): string {
  const installed =
    gate.choice === 'off'
      ? ''
      : gate.hooksInstalled
        ? ', hooks installed'
        : ', hooks not installed (har hooks install)';
  const recorded = gate.recorded ? '' : ' — not chosen yet';
  return `Commit gate:   ${gate.choice}${installed}${recorded} (change: ${changeCommand} --commit-gate off|warn|block)`;
}

export function describeProofLines(proofs: ProofState, changeCommand: string): string[] {
  const lines = [
    `Proofs:        ${proofs.mode}${proofs.recorded ? '' : ' — not chosen yet'} (change: ${changeCommand} --proofs off|notes|notes+trailers)`,
  ];
  if (proofs.mode !== 'off') {
    lines.push(
      `Proof notes:   ${proofs.push ? 'pushed with the repository by har env complete' : 'local only'} (change: ${changeCommand} --${proofs.push ? 'no-' : ''}proofs-push)`,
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
 * HQ. Undefined when something receives the traces, or telemetry is off.
 */
export function describeTelemetryNowhereLine(options: {
  consent: AgentHookConsent;
  level: TelemetryLevel;
  controlStarted: boolean;
}): string | undefined {
  if (options.consent.state !== 'granted' || options.level === 'off' || options.controlStarted) return undefined;
  let names: string[];
  try {
    names = routeDestinationNames(resolveAgentTelemetryRoute(getOtelHooksHome()).route);
  } catch {
    return undefined;
  }
  if (names.length > 0) return undefined;
  return (
    'Traces go:     nowhere yet — Mission Control is not running and no other destination is set. ' +
    'Fix: har control up   •   or: har telemetry destination add <name> …   •   or: har hq connect'
  );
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

