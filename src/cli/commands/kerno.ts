import inquirer from 'inquirer';
import type { Argv } from 'yargs';
import {
  DEFAULT_DEV_PORTAL_URL,
  DEFAULT_PORTAL_URL,
  resolvePortalUrl,
  type PortalUrlSource,
} from '../../core/control-config';
import {
  CONTENT_LABELS,
  SCOPE_LABELS,
  describeRepositoryEntry,
  findRepositoryEntry,
  isRepositoryContent,
  isRepositoryScope,
  resolveRepositoryReference,
  type RepositoryReference,
} from '../../core/destination-scopes';
import { HQ_BACKFILL_DAYS, type HqBackfillResult } from '../../core/hq-backfill';
import {
  alignHqDestinationAfterLogin,
  backfillHqRepositories,
  chooseHqRepositories,
  defaultHqScope,
  hqRepositoryCandidates,
  hqRepositoryCheckouts,
  listHqRepositories,
  removeHqRepositories,
  type HqRepositoryCandidate,
  type HqRepositoryChoice,
  type HqRepositoriesWrite,
} from '../../core/hq-repositories';
import { purgeHqOutbox } from '../../core/hq-outbox';
import { hqLoginDefaults } from '../../core/hq-upgrade';
import { describeHqStatus, disconnectHq, runPortalConnect, type HqStatus } from '../../core/portal-connect';
import {
  displayPortalTargetLabel,
  redactPortalTargetRecord,
} from '../../core/portal-targets';
import { describeTelemetryLevel, getTelemetryLevel, levelIncludes } from '../../core/telemetry-config';
import {
  DESTINATION_REPOSITORY_CONTENT,
  DESTINATION_REPOSITORY_SCOPES,
  type DestinationRepository,
  type DestinationRepositoryContent,
  type DestinationRepositoryScope,
} from '../../harness/schema';
import { error, header, info, success, warn } from '../../utils/logging';
import { finishCommand, finishWithError } from '../finish-command';

const PORTAL_SOURCE_LABEL: Record<PortalUrlSource, string> = {
  flag: '--portal',
  env: 'HAR_PORTAL_URL',
  saved: 'saved login',
  default: 'default',
};

interface ScopeFlags {
  repo?: string[];
  scope?: string;
  content?: string;
  backfill?: boolean;
}

function scopeOptions(y: Argv, repoDescribe: string): Argv {
  return y
    .option('backfill', {
      type: 'boolean',
      default: true,
      describe: `Also send what the chosen repositories ran in the last ${HQ_BACKFILL_DAYS} days (verify runs, sessions), within their scope; --no-backfill sends only what runs from now on`,
    })
    .option('repo', {
      type: 'string',
      array: true,
      describe: repoDescribe,
    })
    .option('scope', {
      type: 'string',
      choices: [...DESTINATION_REPOSITORY_SCOPES],
      describe:
        'What Kerno receives for these repositories: off (nothing), usage (records, verification verdicts, tokens, cost; no stage logs or artifacts), outline (+ every step, stage logs and artifacts, no agent text), full (+ agent text, see --content)',
    })
    .option('content', {
      type: 'string',
      choices: [...DESTINATION_REPOSITORY_CONTENT],
      describe: 'Text at the full scope: none (default), redacted, masked or raw',
    });
}

/** Printed (stderr) when the 2.x `har hq` name is used: it still works, for now. */
export const HQ_ALIAS_DEPRECATION = 'har hq is deprecated — HAR HQ is now Kerno: use har kerno';

/**
 * `har kerno`, and `har hq` as a hidden deprecated alias: the same subcommands,
 * flags and handlers; the alias warns on stderr first (never on stdout, so
 * `--json` output stays parseable).
 */
function kernoCommandModule(name: 'kerno' | 'hq') {
  const deprecated = name === 'hq';
  const run =
    <A>(handler: (argv: A) => Promise<void>) =>
    (argv: A): Promise<void> => {
      if (deprecated) warn(HQ_ALIAS_DEPRECATION);
      return handler(argv);
    };
  return {
    command: `${name} <subcommand>`,
    describe: deprecated ? (false as const) : 'Kerno hosted portal: log in, and choose which repositories it receives',
    builder: (yargs: Argv) =>
      yargs
        .command(
          'connect',
          'Log in to a Kerno org (browser SSO), then choose which repositories it receives and at what scope',
          (y: Argv) =>
            scopeOptions(
              y
                .option('portal', {
                  type: 'string',
                  describe: `Portal base URL (or HAR_PORTAL_URL; default ${DEFAULT_PORTAL_URL})`,
                })
                .option('api-key', {
                  type: 'string',
                  describe: 'Log in with a portal API key (or an ingest token) instead of browser login; the key decides the org',
                })
                .option('trajectory', {
                  type: 'boolean',
                  hidden: true,
                  describe: 'Removed in 2.0: use --scope full --content raw',
                })
                .option('json', { type: 'boolean', default: false })
                .option('yes', {
                  alias: 'y',
                  type: 'boolean',
                  default: false,
                  describe: 'Never prompt: log in, and choose repositories only from --repo/--scope',
                }),
              'Repository to send (local path or repository URL; repeatable). Default with --scope: the current repository',
            ),
          (argv) => run(handleHqConnect)(argv as unknown as HqConnectArgs),
        )
        .command(
          'repos [action] [repos..]',
          'List, add or remove the repositories Kerno receives',
          (y: Argv) =>
            scopeOptions(
              y
                .positional('action', {
                  type: 'string',
                  choices: ['list', 'add', 'remove'],
                  default: 'list',
                })
                .positional('repos', {
                  type: 'string',
                  array: true,
                  describe: 'Local paths or repository URLs (default: the current repository)',
                })
                .option('json', { type: 'boolean', default: false })
                .option('yes', { alias: 'y', type: 'boolean', default: false, describe: 'Never prompt' }),
              'Repository (local path or repository URL; repeatable), in addition to the positional ones',
            ),
          (argv) => run(handleHqRepos)(argv as unknown as HqReposArgs),
        )
        .command(
          ['status', 'list'],
          'Show the Kerno login and which repositories it receives, at which scope',
          (y: Argv) => y.option('json', { type: 'boolean', default: false }),
          (argv) => run(handleHqStatus)(argv as { json: boolean }),
        )
        .command(
          'disconnect',
          'Log out of Kerno (nothing is sent there until you connect again)',
          (y: Argv) => y.option('json', { type: 'boolean', default: false }),
          (argv) => run(handleHqDisconnect)(argv as { json: boolean }),
        )
        .demandCommand(1, 'Please specify a subcommand: connect, repos, status, disconnect'),
    handler: () => {},
  };
}

export const kernoCommand = kernoCommandModule('kerno');

/** Deprecated 2.x name of `har kerno`; hidden from help. */
export const hqAliasCommand = kernoCommandModule('hq');

function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

async function resolveConnectPortalUrl(
  explicit?: string,
  skipPrompt?: boolean,
): Promise<{ url: string; source: PortalUrlSource }> {
  if (explicit?.trim()) return resolvePortalUrl(explicit);
  if (process.env.HAR_PORTAL_URL?.trim()) return resolvePortalUrl();
  if (skipPrompt || !isInteractive()) return resolvePortalUrl();

  const { choice } = await inquirer.prompt<{ choice: 'prod' | 'dev' | 'custom' }>([
    {
      type: 'list',
      name: 'choice',
      message: 'Where should this machine log in?',
      choices: [
        { name: `Production (${DEFAULT_PORTAL_URL})`, value: 'prod' },
        { name: `Development (${DEFAULT_DEV_PORTAL_URL})`, value: 'dev' },
        { name: 'Custom URL', value: 'custom' },
      ],
    },
  ]);

  if (choice === 'prod') return { url: DEFAULT_PORTAL_URL, source: 'flag' };
  if (choice === 'dev') return { url: DEFAULT_DEV_PORTAL_URL, source: 'flag' };

  const { url } = await inquirer.prompt<{ url: string }>([
    {
      type: 'input',
      name: 'url',
      message: 'Portal URL',
      default: DEFAULT_PORTAL_URL,
    },
  ]);
  return resolvePortalUrl(url);
}

/** The current directory as a repository, when it is one (has a `.git` above it). */
function currentRepository(): RepositoryReference | null {
  try {
    const reference = resolveRepositoryReference('.');
    return reference.path ? reference : null;
  } catch {
    return null;
  }
}

/** Parse `--scope` / `--content`; throws on a content without the full scope. */
function parseScopeFlags(flags: ScopeFlags): { scope?: DestinationRepositoryScope; content?: DestinationRepositoryContent } {
  const scope = flags.scope;
  const content = flags.content;
  if (scope !== undefined && !isRepositoryScope(scope)) throw new Error(`--scope must be one of ${DESTINATION_REPOSITORY_SCOPES.join(', ')}`);
  if (content !== undefined && !isRepositoryContent(content)) {
    throw new Error(`--content must be one of ${DESTINATION_REPOSITORY_CONTENT.join(', ')}`);
  }
  if (content !== undefined && content !== 'none' && scope !== 'full') {
    throw new Error('--content applies to --scope full only');
  }
  return { ...(scope ? { scope } : {}), ...(content ? { content } : {}) };
}

/** The exact command that chooses repositories later. */
function chooseCommand(repos: readonly string[], scope = 'usage'): string {
  const targets = repos.length > 0 ? repos : ['.'];
  return `har kerno repos add ${targets.map(shellWord).join(' ')} --scope ${scope}`;
}

function shellWord(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function scopeChoices(): { name: string; value: DestinationRepositoryScope; short: string }[] {
  return (['full', 'outline', 'usage', 'off'] as const).map((scope) => ({
    name: SCOPE_LABELS[scope],
    value: scope,
    short: scope,
  }));
}

function contentChoices(): { name: string; value: DestinationRepositoryContent; short: string }[] {
  return (['none', 'masked', 'redacted', 'raw'] as const).map((content) => ({
    name: CONTENT_LABELS[content],
    value: content,
    short: content,
  }));
}

const PER_REPOSITORY = '__per-repository__';

async function promptContent(message: string, current: DestinationRepositoryContent): Promise<DestinationRepositoryContent> {
  const { content } = await inquirer.prompt<{ content: DestinationRepositoryContent }>([
    { type: 'list', name: 'content', message, choices: contentChoices(), default: current },
  ]);
  return content;
}

async function promptScope(
  message: string,
  current: { scope: DestinationRepositoryScope; content: DestinationRepositoryContent },
  allowPerRepository: boolean,
): Promise<{ scope: DestinationRepositoryScope; content: DestinationRepositoryContent } | 'per-repository'> {
  const { scope } = await inquirer.prompt<{ scope: string }>([
    {
      type: 'list',
      name: 'scope',
      message,
      choices: [
        ...scopeChoices(),
        ...(allowPerRepository ? [{ name: 'Choose per repository…', value: PER_REPOSITORY, short: 'per repository' }] : []),
      ],
      default: current.scope,
    },
  ]);
  if (scope === PER_REPOSITORY) return 'per-repository';
  const chosen = scope as DestinationRepositoryScope;
  if (chosen !== 'full') return { scope: chosen, content: 'none' };
  const content = await promptContent(
    'Prompts, agent replies and tool output: how should Kerno receive the text?',
    current.content,
  );
  return { scope: chosen, content };
}

function candidateLabel(candidate: HqRepositoryCandidate): string {
  const notes = [
    ...(candidate.current ? ['this repository'] : []),
    ...(candidate.chosen ? [`now: ${candidate.chosen.scope}`] : []),
    ...(!candidate.chosen && candidate.attachedIn1x ? ['sent in 1.x'] : []),
    ...(!candidate.url ? ['no origin remote: records only'] : []),
  ];
  return notes.length > 0 ? `${candidate.path}  (${notes.join(', ')})` : candidate.path;
}

/** Interactive: which repositories, then one scope for all (or one per repository). */
async function promptRepositoryChoices(orgLabel: string, currentRepo: string | null): Promise<HqRepositoryChoice[]> {
  const defaults = hqLoginDefaults();
  const candidates = hqRepositoryCandidates(currentRepo, { attachedIn1x: defaults?.repositories ?? [] });
  if (candidates.length === 0) {
    info('No repository registered on this machine yet: run har kerno repos add <path> --scope usage from one later.');
    return [];
  }
  const { selected } = await inquirer.prompt<{ selected: string[] }>([
    {
      type: 'checkbox',
      name: 'selected',
      message: `Which repositories should ${orgLabel} receive? (space to toggle; nothing else is sent)`,
      choices: candidates.map((candidate) => ({
        name: candidateLabel(candidate),
        value: candidate.path,
        checked: candidate.preselected,
      })),
    },
  ]);
  const unselected = candidates.filter((candidate) => candidate.chosen && candidate.chosen.scope !== 'off' && !selected.includes(candidate.path));
  const picked = candidates.filter((candidate) => selected.includes(candidate.path));
  const offs: HqRepositoryChoice[] = unselected.map((candidate) => ({ reference: referenceOf(candidate), scope: 'off' }));
  if (picked.length === 0) return offs;

  const preset = picked.find((candidate) => candidate.chosen && candidate.chosen.scope !== 'off')?.chosen;
  const current = preset
    ? { scope: preset.scope, content: preset.content ?? 'none' }
    : defaultHqScope(defaults);
  const answer = await promptScope(
    picked.length === 1 ? `What should ${orgLabel} receive from it?` : `What should ${orgLabel} receive from these ${picked.length} repositories?`,
    current,
    picked.length > 1,
  );
  if (answer !== 'per-repository') {
    return [...offs, ...picked.map((candidate) => ({ reference: referenceOf(candidate), ...answer }))];
  }
  const choices: HqRepositoryChoice[] = [...offs];
  for (const candidate of picked) {
    const own = candidate.chosen && candidate.chosen.scope !== 'off'
      ? { scope: candidate.chosen.scope, content: candidate.chosen.content ?? 'none' }
      : current;
    const one = await promptScope(`${candidate.path}:`, own, false);
    if (one !== 'per-repository') choices.push({ reference: referenceOf(candidate), ...one });
  }
  return choices;
}

function referenceOf(candidate: HqRepositoryCandidate): RepositoryReference {
  return { path: candidate.path, ...(candidate.url ? { url: candidate.url } : {}) };
}

/** What the local level lets through, said once when it caps a chosen scope. */
function levelCapNote(entries: readonly DestinationRepository[]): string | undefined {
  const level = getTelemetryLevel();
  const highest = entries.reduce<DestinationRepositoryScope>(
    (top, entry) => (DESTINATION_REPOSITORY_SCOPES.indexOf(entry.scope) > DESTINATION_REPOSITORY_SCOPES.indexOf(top) ? entry.scope : top),
    'off',
  );
  if (highest === 'off' || highest === 'usage' || levelIncludes(level, highest)) return undefined;
  return `This machine records agent activity at the ${describeTelemetryLevel(level).label} level, so Kerno gets at most that: har telemetry on --level ${highest}`;
}

function scopeDetail(entry: Pick<DestinationRepository, 'scope' | 'content'>): string {
  return entry.scope === 'full' ? `full (text: ${entry.content ?? 'none'})` : entry.scope;
}

function printChosen(written: HqRepositoriesWrite, orgLabel: string): void {
  const { entries } = written;
  const sent = entries.filter((entry) => entry.scope !== 'off');
  entries.forEach((entry, index) => {
    if (entry.scope !== 'off') success(`${orgLabel} receives ${describeRepositoryEntry(entry)}`);
    else info(`Not sent: ${entry.path ?? entry.url}`);
    // The entry is the remote: every other checkout of it sends at the same scope.
    const merged = findRepositoryEntry(written.destination, {
      ...(entry.path ? { repoPath: entry.path } : {}),
      ...(entry.url ? { repositoryUrl: entry.url } : {}),
    });
    if (!merged?.url) return;
    const others = hqRepositoryCheckouts([merged])[0].filter((checkout) => checkout !== entry.path);
    if (others.length === 0) return;
    const previous = written.previous[index];
    const changed = previous !== undefined && scopeDetail(previous) !== scopeDetail(entry);
    const was = changed ? ` (was ${scopeDetail(previous)})` : '';
    if (entry.scope === 'off') {
      info(`  Same remote, so not sent either: ${others.join(', ')}${was}. One scope per remote.`);
    } else {
      info(`  Same remote, also sent at this scope: ${others.join(', ')}${was}. One scope per remote.`);
    }
  });
  const note = levelCapNote(sent);
  if (note) info(note);
}

function plural(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? '' : 's'}`;
}

/** One line on the runs made before the repositories were chosen: sent now, or not sent and why. */
function printBackfill(backfill: HqBackfillResult | undefined, entries: readonly DestinationRepository[]): void {
  if (!entries.some((entry) => entry.scope !== 'off')) return;
  if (!backfill) {
    info(`Earlier runs are not sent (--no-backfill): Kerno gets what runs from now on. Send the last ${HQ_BACKFILL_DAYS} days: run this again without --no-backfill.`);
    return;
  }
  if (backfill.queued.length === 0) return;
  const parts = [
    ...(backfill.factoryRuns > 0 ? [plural(backfill.factoryRuns, 'verify run')] : []),
    ...(backfill.sessions > 0 ? [plural(backfill.sessions, 'agent session')] : []),
    ...(backfill.sessions === 0 && backfill.attempts > 0 ? [plural(backfill.attempts, 'slot session')] : []),
  ];
  if (parts.length === 0) return;
  info(`Also sending what ran before, from the last ${HQ_BACKFILL_DAYS} days: ${parts.join(', ')} (skip with --no-backfill).`);
}

interface HqConnectArgs extends ScopeFlags {
  portal?: string;
  apiKey?: string;
  trajectory?: boolean;
  json?: boolean;
  yes?: boolean;
  deprecated?: boolean;
}

export async function handleHqConnect(argv: HqConnectArgs): Promise<void> {
  if (argv.deprecated) {
    warn('har control login is deprecated — use har kerno connect');
  }
  let flags: ReturnType<typeof parseScopeFlags>;
  try {
    flags = parseScopeFlags(argv);
  } catch (err) {
    error((err as Error).message);
    return finishCommand(1);
  }
  if (argv.trajectory !== undefined && !argv.json) {
    warn('--trajectory no longer applies: Kerno receives each repository at the scope you choose (--scope full --content raw).');
  }

  const { url: portalUrl, source } = await resolveConnectPortalUrl(argv.portal, argv.yes || argv.json);
  if (!argv.json) {
    header('har kerno connect');
    info(`Portal: ${portalUrl} (${PORTAL_SOURCE_LABEL[source]})`);
  }

  const current = currentRepository();
  const repoFlags = argv.repo ?? [];
  try {
    const { record, replaced } = await runPortalConnect({
      portalUrl,
      apiKey: argv.apiKey,
      ...(current?.path ? { repoPath: current.path } : {}),
    });
    const label = displayPortalTargetLabel(record);
    const forgotten = alignHqDestinationAfterLogin({ switchedOrg: replaced !== null });

    // Repositories and scope: from the flags, else asked on a TTY, else none (print the command).
    let choices: HqRepositoryChoice[] | undefined;
    if (flags.scope) {
      const references = repoFlags.length > 0 ? repoFlags.map((repo) => resolveRepositoryReference(repo)) : current ? [current] : [];
      if (references.length === 0) throw new Error('--scope needs --repo <path|url> outside a repository');
      choices = references.map((reference) => ({ reference, scope: flags.scope!, ...(flags.content ? { content: flags.content } : {}) }));
    }
    const ask = !choices && !argv.yes && !argv.json && isInteractive();

    if (!argv.json) {
      if (replaced) {
        warn(`Switched org: ${displayPortalTargetLabel(replaced)} → ${label}. Nothing is sent to the previous org any more.`);
        if (forgotten.length > 0) info(`${forgotten.length} repositories chosen for the previous org are no longer sent; choose again below.`);
      }
      success(`Logged in to ${label}`);
      if (record.email) info(`Account: ${record.email}`);
    }

    if (ask) choices = await promptRepositoryChoices(label, current?.path ?? null);
    const backfill = argv.backfill !== false;
    const written = choices && choices.length > 0 ? chooseHqRepositories(choices, process.env, { backfill }) : undefined;
    // Repositories chosen before this login: nothing was queued for them while logged out.
    const kept = written ? [] : listHqRepositories().filter((entry) => entry.scope !== 'off');
    const backfilled = written ? written.backfill : backfill && kept.length > 0 ? backfillHqRepositories(kept) : undefined;

    if (argv.json) {
      const status = describeHqStatus();
      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            connection: redactPortalTargetRecord(record),
            replaced: replaced ? redactPortalTargetRecord(replaced) : null,
            chosen: written?.entries ?? [],
            repositories: status.repositories,
            backfill: backfilled ?? null,
            next: status.repositories.some((entry) => entry.scope !== 'off') ? null : chooseCommand(repoFlags),
          },
          null,
          2,
        ) + '\n',
      );
      return;
    }

    if (written) {
      printChosen(written, label);
      printBackfill(backfilled, written.entries);
    } else if (!ask) {
      if (kept.length > 0) {
        info(`${label} keeps receiving ${kept.length === 1 ? 'the repository' : `the ${kept.length} repositories`} chosen before:`);
        for (const entry of kept) info(`  ${describeRepositoryEntry(entry)}`);
        printBackfill(backfilled, kept);
      } else {
        info('No repository chosen: nothing is sent to Kerno yet. Choose with:');
        info(`  ${chooseCommand(repoFlags)}`);
        info('  (scopes: off, usage, outline, full; with full, --content none|redacted|masked|raw)');
      }
    } else {
      info('No repository chosen: nothing is sent to Kerno. Choose later with: har kerno repos add <repo> --scope usage');
    }
    printAgentTelemetryNote(describeHqStatus());
  } catch (err) {
    return finishWithError(err, `Connect failed: ${(err as Error).message}`);
  }
}

/**
 * The sign-in half of `har kerno connect`, for onboarding: the browser login and
 * the Kerno destination aligned with the org, without choosing repositories
 * (onboarding adds this repository later, with the rest of its writes). The
 * portal is the saved or default one; nothing is asked. Returns the org's
 * label, or null when the sign-in did not complete (said, with the retry).
 */
export async function signInToHq(options: { repoPath: string }): Promise<{ label: string } | null> {
  const { url: portalUrl, source } = await resolveConnectPortalUrl(undefined, true);
  info(`Signing in to Kerno: ${portalUrl} (${PORTAL_SOURCE_LABEL[source]})`);
  try {
    const { record, replaced } = await runPortalConnect({ portalUrl, repoPath: options.repoPath });
    alignHqDestinationAfterLogin({ switchedOrg: replaced !== null });
    const label = displayPortalTargetLabel(record);
    if (replaced) warn(`Switched org: ${displayPortalTargetLabel(replaced)} → ${label}. Nothing is sent to the previous org any more.`);
    success(`Logged in to ${label}${record.email ? ` (${record.email})` : ''}`);
    return { label };
  } catch (err) {
    warn(`Kerno sign-in did not complete: ${err instanceof Error ? err.message : String(err)}. Later: har kerno connect`);
    return null;
  }
}

function printAgentTelemetryNote(status: HqStatus): void {
  if (status.agentTelemetryScoped === false && status.repositories.some((entry) => entry.scope !== 'off')) {
    info(
      'The installed otel-hook cannot filter by repository, so Kerno gets records and verification only (no agent telemetry) until it is upgraded: har telemetry on',
    );
  }
}

interface HqReposArgs extends ScopeFlags {
  action?: string;
  repos?: string[];
  json?: boolean;
  yes?: boolean;
}

async function handleHqRepos(argv: HqReposArgs): Promise<void> {
  const action = argv.action ?? 'list';
  if (action === 'list') return handleHqStatus({ json: argv.json === true });
  let flags: ReturnType<typeof parseScopeFlags>;
  try {
    flags = parseScopeFlags(argv);
  } catch (err) {
    error((err as Error).message);
    return finishCommand(1);
  }
  const named = [...(argv.repos ?? []), ...(argv.repo ?? [])];
  try {
    const references = (named.length > 0 ? named : ['.']).map((repo) => resolveRepositoryReference(repo));
    if (action === 'remove') {
      const removedEntries = removeHqRepositories(references);
      const removed = removedEntries.length;
      // A checkout of a remote removes the remote: name every checkout that stops.
      const checkouts = hqRepositoryCheckouts(removedEntries);
      if (argv.json) {
        process.stdout.write(
          JSON.stringify(
            {
              removed,
              removedRepositories: removedEntries.map((entry, index) => ({ ...entry, checkouts: checkouts[index] })),
              repositories: listHqRepositories(),
            },
            null,
            2,
          ) + '\n',
        );
        return;
      }
      if (removed === 0) info('None of these repositories was sent to Kerno.');
      else success(`Kerno no longer receives ${removed === 1 ? 'this repository' : `these ${removed} repositories`}.`);
      removedEntries.forEach((entry, index) => {
        const named = new Set(references.flatMap((reference) => (reference.path ? [reference.path] : [])));
        const others = checkouts[index].filter((checkout) => !named.has(checkout));
        if (entry.url && others.length > 0) {
          info(`  Same remote (${entry.url}), so these stop sending too: ${others.join(', ')}`);
        }
      });
      return;
    }

    let scope = flags.scope;
    let content = flags.content;
    if (!scope) {
      if (argv.yes || argv.json || !isInteractive()) {
        error(`Choose a scope: ${chooseCommand(named)}   (off, usage, outline, full; with full, --content none|redacted|masked|raw)`);
        return finishCommand(1);
      }
      const answer = await promptScope('What should Kerno receive from it?', defaultHqScope(hqLoginDefaults()), false);
      if (answer === 'per-repository') return;
      scope = answer.scope;
      content = answer.content;
    }
    const written = chooseHqRepositories(
      references.map((reference) => ({ reference, scope: scope!, ...(content ? { content } : {}) })),
      process.env,
      { backfill: argv.backfill !== false },
    );
    if (argv.json) {
      process.stdout.write(
        JSON.stringify(
          { chosen: written.entries, repositories: written.destination.repositories ?? [], backfill: written.backfill ?? null },
          null,
          2,
        ) + '\n',
      );
      return;
    }
    printChosen(written, 'Kerno');
    if (!describeHqStatus().connection && !process.env.HAR_PORTAL_TOKEN) {
      info(
        argv.backfill === false
          ? 'Not logged in: nothing is sent until you log in with har kerno connect.'
          : `Not logged in: nothing is sent until you log in with har kerno connect, which also sends the last ${HQ_BACKFILL_DAYS} days of runs.`,
      );
    } else {
      printBackfill(written.backfill, written.entries);
    }
    printAgentTelemetryNote(describeHqStatus());
  } catch (err) {
    error((err as Error).message);
    return finishCommand(1);
  }
}

async function handleHqStatus(argv: { json: boolean }): Promise<void> {
  const status = describeHqStatus();
  const { connection } = status;

  if (argv.json) {
    process.stdout.write(
      JSON.stringify(
        {
          connection: connection
            ? { ...redactPortalTargetRecord(connection), label: displayPortalTargetLabel(connection) }
            : null,
          envToken: status.envToken,
          repositories: status.repositories,
          destinationEnabled: status.destinationEnabled,
          telemetryLevel: status.telemetryLevel,
          agentTelemetryScoped: status.agentTelemetryScoped,
          hint: status.hint ?? null,
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }

  header('har kerno status');
  if (connection) {
    info(displayPortalTargetLabel(connection));
    info(`  portal: ${connection.portalUrl}`);
    if (connection.email) info(`  account: ${connection.email}`);
  } else if (status.envToken) {
    info('Using HAR_PORTAL_TOKEN (no stored login).');
  } else {
    info('Not logged in to Kerno: nothing is sent there.');
  }
  if (status.repositories.length === 0) {
    info('  repositories: none chosen — nothing is sent (har kerno repos add <repo> --scope usage)');
  } else {
    info('  repositories:');
    for (const entry of status.repositories) info(`    ${describeRepositoryEntry(entry, entry.checkouts)}`);
    if (!status.destinationEnabled) warn('  the hq destination is disabled: nothing is sent');
  }
  info(`  local telemetry: ${describeTelemetryLevel(status.telemetryLevel).label} (caps every destination — har telemetry on --level <level>)`);
  printAgentTelemetryNote(status);
  if (status.hint) info(status.hint);
}

async function handleHqDisconnect(argv: { json: boolean }): Promise<void> {
  const removed = disconnectHq();
  // Nothing queued for this login is sent after it ends.
  purgeHqOutbox();
  if (!removed) {
    error('Not connected to a Kerno org.');
    return finishCommand(1);
  }

  if (argv.json) {
    process.stdout.write(JSON.stringify({ removed: redactPortalTargetRecord(removed) }, null, 2) + '\n');
    return;
  }
  header('har kerno disconnect');
  success(`Logged out of ${displayPortalTargetLabel(removed)}. The chosen repositories are kept for the next login.`);
}
