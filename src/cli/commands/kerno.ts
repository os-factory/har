import inquirer from 'inquirer';
import type { Argv } from 'yargs';
import {
  DEFAULT_PORTAL_URL,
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
  hqOrgLabel,
  hqRepositoryCandidates,
  hqRepositoryCheckouts,
  HqRepositoryConflictError,
  listHqRepositories,
  moveHqRepositories,
  orgChoiceLabel,
  removeHqRepositories,
  resolveHqOrg,
  type HqRepositoryCandidate,
  type HqRepositoryChoice,
  type HqRepositoriesWrite,
  hqDestinations,
} from '../../core/hq-repositories';
import { hqLoginDefaults } from '../../core/hq-upgrade';
import type { KernoOrgTarget } from '../../core/kerno-org-url';
import {
  describeHqStatus,
  disconnectHq,
  hqStatusJson,
  recheckUnverifiedLogins,
  refreshPortalApi,
  refreshPortalOrgNames,
  runPortalConnect,
  uploadsRefused,
  type HqStatus,
  type UploadsRefused,
  type PortalConnectResult,
} from '../../core/portal-connect';
import type { PortalApi } from '../../core/portal-discovery';
import { isSamePortal, loginApiUrl, loginIngestBaseUrl } from '../../core/portal-hosts';
import {
  anyLoginCommand,
  choosePortal,
  loggedOutOrgs,
  loginCommand,
  loginTargetOfKey,
  type PortalChoice,
} from '../../core/portal-login-command';
import { checkUploads, type UploadCheck } from '../../core/upload-check';
import { INGEST_LOGIN_REFUSED } from '../../core/ingest-queue';
import { hqConnectionFor, readDestinations } from '../../core/telemetry-destinations';
import {
  displayPortalTargetLabel,
  getPortalConnection,
  isUnverifiedLogin,
  listPortalConnections,
  orgRefOf,
  portalConnectionKey,
  touchPortalConnection,
  redactPortalTargetRecord,
  type PortalTargetRecord,
} from '../../core/portal-targets';
import { describeTelemetryLevel, getTelemetryLevel, levelIncludes } from '../../core/telemetry-config';
import { type HarDestination,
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
  org?: string;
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

/** Shown in `har kerno --help`: several orgs, one org per repository, one org per agent session. */
export const MULTI_ORG_NOTE =
  'Several orgs: run har kerno connect once per org. Each repository goes to one org (har kerno repos move to change it). ' +
  'An agent session goes to the org of the repository it started in: work it does in another org\'s repository in the same session ' +
  '(prompts, replies, commands) goes there too. Start a separate session in that repository to keep the orgs apart.';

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
        .epilogue(MULTI_ORG_NOTE)
        .command(
          'connect',
          'Log in to a Kerno org (browser SSO), then choose which repositories it receives and at what scope. Run it again to add another org',
          (y: Argv) =>
            scopeOptions(
              y
                .option('portal', {
                  type: 'string',
                  describe: `Portal base URL (or HAR_PORTAL_URL; default ${DEFAULT_PORTAL_URL})`,
                })
                .option('api-url', {
                  type: 'string',
                  describe:
                    "Base URL of the portal's API, for this login only (default: HAR_API_URL, else what the portal says at /.well-known/har.json)",
                })
                .option('org', {
                  type: 'string',
                  describe:
                    'Org id to preselect in the browser login. Logging in to another org adds it: each org keeps its own repositories, and a repository goes to one org',
                })
                .option('api-key', {
                  type: 'string',
                  describe: 'Log in with a portal API key (or an ingest token) instead of browser login; the key decides the org',
                })
                .option('allow-unchecked-key', {
                  type: 'boolean',
                  default: false,
                  describe:
                    'With --api-key: save the key even when the portal could not check it (a key it refuses is never saved)',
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
          'List, add, remove or move (to another org) the repositories Kerno receives',
          (y: Argv) =>
            scopeOptions(
              y
                .positional('action', {
                  type: 'string',
                  choices: ['list', 'add', 'remove', 'move'],
                  default: 'list',
                })
                .option('org', {
                  type: 'string',
                  describe:
                    'The org (alias, name or id, as har kerno status shows, or <org>@<portal host>): add sends to it, move moves to it, remove and list stick to it. Needed when logged in to several orgs',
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
          'Log out of a Kerno org (nothing is sent there until you connect again); the other orgs keep sending',
          (y: Argv) =>
            y
              .option('org', { type: 'string', describe: 'The org to log out of (needed when logged in to several)' })
              .option('all', { type: 'boolean', default: false, describe: 'Log out of every org' })
              .option('json', { type: 'boolean', default: false }),
          (argv) => run(handleHqDisconnect)(argv as unknown as HqDisconnectArgs),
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
function chooseCommand(repos: readonly string[], scope = 'usage', org?: PortalTargetRecord): string {
  const targets = repos.length > 0 ? repos : ['.'];
  const orgFlag = org && listPortalConnections().length > 1 ? ` --org ${shellWord(orgRefOf(org))}` : '';
  return `har kerno repos add ${targets.map(shellWord).join(' ')} --scope ${scope}${orgFlag}`;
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
    ...(candidate.otherOrg ? [`goes to ${candidate.otherOrg}`] : []),
    ...(candidate.current ? ['this repository'] : []),
    ...(candidate.chosen ? [`now: ${candidate.chosen.scope}`] : []),
    ...(!candidate.chosen && candidate.attachedIn1x ? ['sent in 1.x'] : []),
    ...(!candidate.url ? ['no origin remote: records only'] : []),
  ];
  return notes.length > 0 ? `${candidate.path}  (${notes.join(', ')})` : candidate.path;
}

/** Interactive: which repositories, then one scope for all (or one per repository). */
async function promptRepositoryChoices(
  orgLabel: string,
  currentRepo: string | null,
  org: string,
): Promise<HqRepositoryChoice[]> {
  const defaults = hqLoginDefaults();
  const candidates = hqRepositoryCandidates(currentRepo, { attachedIn1x: defaults?.repositories ?? [], org });
  if (candidates.length === 0) {
    info('No repository registered on this machine yet: run har kerno repos add <path> --scope usage from one later.');
    return [];
  }
  // A repository goes to one org: another org's is shown, not chosen. With nothing left to choose, say so instead of asking.
  if (candidates.every((candidate) => candidate.otherOrg)) {
    const connection = getPortalConnection(org);
    const alias = connection ? shellWord(orgRefOf(connection)) : '<org>';
    info(`Every repository found here already goes to another org, and a repository goes to one org:`);
    for (const candidate of candidates) {
      info(`  ${candidate.path} goes to ${candidate.otherOrg}. To send it to ${orgLabel} instead: har kerno repos move ${candidate.path} --org ${alias}`);
    }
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
        // A repository goes to one org: another org's is moved (har kerno repos move), not chosen here.
        ...(candidate.otherOrg ? { disabled: 'har kerno repos move sends it here instead' } : {}),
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

function printChosen(written: HqRepositoriesWrite, orgLabel: string, uploads?: UploadCheck): void {
  const { entries } = written;
  const sent = entries.filter((entry) => entry.scope !== 'off');
  entries.forEach((entry, index) => {
    // Saved, but nothing arrives while uploads fail: no success line, the reason follows.
    if (entry.scope !== 'off' && uploads?.status === 'failing') info(`Chosen for ${orgLabel}: ${describeRepositoryEntry(entry)}`);
    else if (entry.scope !== 'off') success(`${orgLabel} receives ${describeRepositoryEntry(entry)}`);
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

/** The check of a destination that repositories were just chosen for; undefined when nothing can be sent yet (no login). */
async function checkChosenUploads(
  destination: HarDestination | undefined,
  entries: readonly DestinationRepository[],
): Promise<UploadCheck | undefined> {
  if (!destination || !entries.some((entry) => entry.scope !== 'off')) return undefined;
  if (!hqConnectionFor(destination) && !process.env.HAR_PORTAL_TOKEN?.trim()) return undefined;
  return checkUploads(destination);
}

/** How the uploads queued by this command went. */
function printUploads(uploads: UploadCheck | undefined, destination: HarDestination | undefined): void {
  if (!uploads || !destination) return;
  if (uploads.status === 'failing') {
    const login = hqConnectionFor(destination);
    const refused = uploads.keyRefused ? uploadsRefused(destination.name, login) : undefined;
    if (refused) {
      warn(`Saved, but uploads fail. ${describeUploadsRefused(refused, login)}`);
      return;
    }
    const waiting = uploads.waiting === 1 ? '1 upload is waiting' : `${uploads.waiting} uploads are waiting`;
    warn(`Saved, but ${uploads.ingestBaseUrl} does not accept uploads (${uploads.error}). ${waiting}. Check with: har env doctor`);
  } else if (uploads.status === 'sending') {
    info(`Uploads: ${uploads.sent} sent, ${uploads.waiting} still to send. The next har commands send them.`);
  } else if (uploads.sent > 0) {
    info(`Uploads: ${uploads.sent} sent.`);
  }
}

function localTime(ms: number): string {
  const at = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** One line saying nothing reaches Kerno for this org until the login is fixed. */
function describeUploadsRefused(refused: UploadsRefused, login: PortalTargetRecord | null | undefined): string {
  const since = refused.lastSuccessAt ? `nothing sent since ${localTime(refused.lastSuccessAt)}` : 'nothing sent yet';
  const why =
    refused.error.startsWith(INGEST_LOGIN_REFUSED)
      ? 'Kerno refused this login and its renewal (expired or revoked)'
      : `Kerno refuses this login's key (${refused.error})`;
  return `${why}: ${since}, ${plural(refused.waiting, 'upload')} waiting. Log in again: ${login ? loginCommand(login) : 'har kerno connect'}`;
}

function plural(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? '' : 's'}`;
}

/** One line on the runs made before the repositories were chosen: sent now, or not sent and why. */
function printBackfill(
  backfill: HqBackfillResult | undefined,
  entries: readonly DestinationRepository[],
  uploads?: UploadCheck,
): void {
  if (!entries.some((entry) => entry.scope !== 'off')) return;
  if (!backfill) {
    info(`Earlier runs are not sent (--no-backfill): Kerno gets what runs from now on. Send the last ${HQ_BACKFILL_DAYS} days: run this again without --no-backfill.`);
    return;
  }
  if (backfill.queued.length === 0 || uploads?.status === 'failing') return;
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
  apiUrl?: string;
  apiKey?: string;
  allowUncheckedKey?: boolean;
  trajectory?: boolean;
  json?: boolean;
  yes?: boolean;
  deprecated?: boolean;
}

const NEW_LOGIN = '\u0000new-login';

/** `Antoine org (my-org-whygpc)`: the org's name, then the alias `--org` takes. */
function orgChoiceName(record: PortalTargetRecord): string {
  const name = record.workspaceName || record.workspaceSlug || record.alias;
  return name === record.alias ? name : `${name} (${record.alias})`;
}

/** `in 5 days`, `expired`: when a login's key stops working, if the portal said. */
function loginExpiry(record: PortalTargetRecord, now = Date.now()): { expired: boolean; note?: string } {
  if (!record.expiresAt) return { expired: false };
  const ms = Date.parse(record.expiresAt) - now;
  if (Number.isNaN(ms)) return { expired: false };
  if (ms <= 0) return { expired: true, note: 'expired: log in again' };
  const days = Math.floor(ms / 86_400_000);
  return { expired: false, note: days >= 1 ? `key expires in ${days} day${days === 1 ? '' : 's'}` : 'key expires today' };
}

/** Ask which of the portals this machine knows to log in to. */
async function promptPortal(choice: PortalChoice): Promise<string> {
  const { portal } = await inquirer.prompt<{ portal: string }>([
    {
      type: 'list',
      name: 'portal',
      message: 'Which portal do you want to log in to?',
      choices: choice.known.map((url) => ({ name: `${url}${portalNote(url)}`, value: url })),
    },
  ]);
  return portal;
}

/** What this machine has on a portal, for the choice above. */
function portalNote(portalUrl: string): string {
  const logins = listPortalConnections().filter((record) => isSamePortal(record.portalUrl, portalUrl));
  if (logins.length > 0) return `  — logged in to ${logins.map(orgChoiceName).join(', ')}`;
  if (loggedOutOrgs().some((org) => isSamePortal(org.portalUrl, portalUrl))) return '  — logged out, repositories kept';
  return '';
}

/** Say (stderr) which portal was taken when the machine knows several and nobody was asked. */
function notePortalChoice(choice: PortalChoice): void {
  if (choice.known.length < 2) return;
  const why = choice.source === 'saved' ? 'the portal of the last login used' : 'the default';
  info(`Using ${choice.url}, ${why}. Also known: ${choice.known.slice(1).join(', ')} (choose with --portal <url>).`);
}

/**
 * Interactive `har kerno connect` while logged in to orgs of this portal: use
 * one of them (no browser), or log in to another org (or again, to renew a
 * login) in the browser. Null means the browser login.
 */
async function promptExistingLogin(
  portalUrl: string,
  apiUrl?: string,
): Promise<Omit<PortalConnectResult, 'added'> | null> {
  await recheckUnverifiedLogins();
  const all = listPortalConnections();
  const sameHost = (record: PortalTargetRecord) => record.portalUrl.replace(/\/+$/, '') === portalUrl.replace(/\/+$/, '');
  if (!all.some(sameHost)) return null;
  // Logins saved before the CLI asked the portal for org names show their slug: name them first.
  const here = await refreshPortalOrgNames(all.filter(sameHost));
  const { picked } = await inquirer.prompt<{ picked: string }>([
    {
      type: 'list',
      name: 'picked',
      message: `Logged in to ${here.length === 1 ? 'an org' : `${here.length} orgs`} here already. Which org should this connect use?`,
      choices: [
        ...here.map((record) => {
          const expiry = loginExpiry(record);
          const notes = [...(record.email ? [record.email] : []), ...(expiry.note ? [expiry.note] : [])];
          return {
            name: `${orgChoiceName(record)}${notes.length > 0 ? `  — ${notes.join(', ')}` : ''}`,
            value: portalConnectionKey(record),
            ...(expiry.expired ? { disabled: 'log in again below' } : {}),
          };
        }),
        { name: 'Log in to another org, or again to renew a login (browser)', value: NEW_LOGIN },
      ],
    },
  ]);
  if (picked === NEW_LOGIN) return null;
  touchPortalConnection(picked);
  const record = getPortalConnection(picked);
  if (!record) return null;
  return { ...(await refreshPortalApi(record, { apiUrl })), others: all.filter((other) => portalConnectionKey(other) !== picked) };
}

/** Say (stderr) when a login's uploads go to a guessed address, or to another one than before. */
function reportUploadAddress(
  record: PortalTargetRecord,
  api: PortalApi,
  moved: { from?: string; to: string } | undefined,
): void {
  if (api.ingestBaseUrl) {
    info(`Uploads go to ${api.ingestBaseUrl}, from HAR_KERNO_INGEST_URL: saved on this login.`);
  } else if (api.source === 'flag' || api.source === 'env') {
    info(`API: ${api.apiBaseUrl}, from ${api.source === 'flag' ? '--api-url' : 'HAR_API_URL'}: saved on this login.`);
  } else if (!loginApiUrl(record)) {
    warn(
      `${record.portalUrl} does not say where its API is (${api.detail ?? 'no answer'}): uploads will go to ${loginIngestBaseUrl(record)}, which may be wrong. Give the address with --api-url.`,
    );
  } else if (api.source === 'saved') {
    info(`${record.portalUrl} did not say where its API is this time (${api.detail ?? 'no answer'}): keeping ${api.apiBaseUrl}.`);
  }
  if (moved) info(`Uploads now go to ${moved.to}${moved.from ? ` (before: ${moved.from})` : ''}.`);
}

/** One line on the other orgs still logged in, after a login. */
function printOtherOrgs(others: readonly PortalTargetRecord[]): void {
  if (others.length === 0) return;
  info(
    `Also logged in to ${others.map(displayPortalTargetLabel).join(', ')}: each org keeps its own repositories (har kerno status).`,
  );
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

  const choice = choosePortal(argv.portal);
  if (!argv.json) header('har kerno connect');
  let portalUrl = choice.url;
  if (choice.known.length > 1 && !argv.yes && !argv.json && isInteractive()) {
    portalUrl = await promptPortal(choice);
    info(`Portal: ${portalUrl}`);
  } else {
    if (!argv.json) info(`Portal: ${portalUrl} (${PORTAL_SOURCE_LABEL[choice.source]})`);
    notePortalChoice(choice);
  }

  const current = currentRepository();
  const repoFlags = argv.repo ?? [];
  let loggedIn: PortalTargetRecord | undefined;
  try {
    // Already logged in here: offer those orgs first (a TTY, no --api-key / --org / --yes / --json).
    const reused =
      !argv.apiKey && !argv.org && !argv.yes && !argv.json && isInteractive() ? await promptExistingLogin(portalUrl, argv.apiUrl) : null;
    const { record, others, api, unchecked } =
      reused ??
      (await runPortalConnect({
        portalUrl,
        apiKey: argv.apiKey,
        ...(argv.allowUncheckedKey ? { allowUncheckedKey: true } : {}),
        ...(argv.apiUrl ? { apiUrl: argv.apiUrl } : {}),
        ...(current?.path ? { repoPath: current.path } : {}),
        ...(argv.org ? { org: argv.org } : {}),
      }));
    loggedIn = record;
    const org = portalConnectionKey(record);
    const label = displayPortalTargetLabel(record);
    const moved = alignHqDestinationAfterLogin({ org });

    // Repositories and scope: from the flags, else asked on a TTY, else none (print the command).
    let choices: HqRepositoryChoice[] | undefined;
    if (flags.scope) {
      const references = repoFlags.length > 0 ? repoFlags.map((repo) => resolveRepositoryReference(repo)) : current ? [current] : [];
      if (references.length === 0) throw new Error('--scope needs --repo <path|url> outside a repository');
      choices = references.map((reference) => ({ reference, scope: flags.scope!, ...(flags.content ? { content: flags.content } : {}) }));
    }
    const ask = !choices && !argv.yes && !argv.json && isInteractive();

    if (!argv.json) {
      if (isUnverifiedLogin(record)) {
        warn(
          `Saved the login to ${label}, but its key was not checked${unchecked ? `: ${unchecked}` : ''}. If the key is wrong, uploads will fail. It is checked again on the next har kerno connect or status.`,
        );
      } else success(reused ? `Using ${label} (already logged in)` : `Logged in to ${label}`);
      if (record.email) info(`Account: ${record.email}`);
      printOtherOrgs(others);
    }
    reportUploadAddress(record, api, moved);

    if (ask) choices = await promptRepositoryChoices(label, current?.path ?? null, org);
    const backfill = argv.backfill !== false;
    const written = choices && choices.length > 0 ? chooseHqRepositories(choices, process.env, { backfill, org }) : undefined;
    // Repositories chosen before this login: nothing was queued for them while logged out.
    const kept = written ? [] : listHqRepositories(process.env, org).filter((entry) => entry.scope !== 'off');
    const backfilled = written
      ? written.backfill
      : backfill && kept.length > 0
        ? backfillHqRepositories(kept)
        : undefined;

    const receiving = hqDestinations(readDestinations().destinations).find((destination) => destination.org === org);
    const uploads = await checkChosenUploads(receiving, written?.entries ?? kept);

    if (argv.json) {
      const status = describeHqStatus();
      const own = status.repositories.filter((entry) => entry.org === org);
      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            verified: !isUnverifiedLogin(record),
            connection: redactPortalTargetRecord(record),
            others: others.map(redactPortalTargetRecord),
            chosen: written?.entries ?? [],
            repositories: own,
            backfill: backfilled ?? null,
            uploads: uploads ?? null,
            next: own.some((entry) => entry.scope !== 'off') ? null : chooseCommand(repoFlags, 'usage', record),
          },
          null,
          2,
        ) + '\n',
      );
      return;
    }

    if (written) {
      printChosen(written, label, uploads);
      printBackfill(backfilled, written.entries, uploads);
      printUploads(uploads, receiving);
    } else if (!ask) {
      if (kept.length > 0) {
        info(`${label} keeps receiving ${kept.length === 1 ? 'the repository' : `the ${kept.length} repositories`} chosen before:`);
        for (const entry of kept) info(`  ${describeRepositoryEntry(entry)}`);
        printBackfill(backfilled, kept, uploads);
        printUploads(uploads, receiving);
      } else {
        info(`No repository chosen: nothing is sent to ${label} yet. Choose with:`);
        info(`  ${chooseCommand(repoFlags, 'usage', record)}`);
        info('  (scopes: off, usage, outline, full; with full, --content none|redacted|masked|raw)');
      }
    } else {
      info(`No repository chosen: nothing is sent to ${label}. Choose later with: ${chooseCommand([], 'usage', record)}`);
    }
    printAgentTelemetryNote(describeHqStatus());
  } catch (err) {
    if (err instanceof HqRepositoryConflictError && loggedIn) {
      return finishWithError(err, `Logged in to ${displayPortalTargetLabel(loggedIn)}, but not sent: ${err.message}`);
    }
    return finishWithError(err, `Connect failed: ${(err as Error).message}`);
  }
}

function savedPortal(): { portalUrl: string; source: string } {
  const { url, source } = choosePortal();
  return { portalUrl: url, source: PORTAL_SOURCE_LABEL[source] };
}

/**
 * The sign-in half of `har kerno connect`, for onboarding: the browser login and
 * the org's Kerno destination aligned with it, without choosing repositories
 * (onboarding adds this repository later, with the rest of its writes). The
 * portal is the saved or default one; nothing is asked. Other orgs stay logged
 * in. Returns the org's label and key, or null when the sign-in did not
 * complete (said, with the retry).
 *
 * With a `target` (`har onboard --kerno <url>`) it signs in to that portal,
 * asks the browser to preselect its org, warns when another org was picked
 * there, and throws instead of returning null: onboarding cannot go on without it.
 */
export async function signInToHq(options: {
  repoPath: string;
  target?: KernoOrgTarget;
}): Promise<{ label: string; org: string } | null> {
  const { target } = options;
  const { portalUrl, source } = target ? { portalUrl: target.portalUrl, source: '--kerno' } : savedPortal();
  info(`Signing in to Kerno: ${portalUrl} (${source})`);
  if (!target) notePortalChoice(choosePortal());
  try {
    const { record, others, api } = await runPortalConnect({
      portalUrl,
      repoPath: options.repoPath,
      ...(target?.orgId ? { org: target.orgId } : {}),
    });
    const org = portalConnectionKey(record);
    const moved = alignHqDestinationAfterLogin({ org });
    const label = displayPortalTargetLabel(record);
    success(`Logged in to ${label}${record.email ? ` (${record.email})` : ''}`);
    reportUploadAddress(record, api, moved);
    printOtherOrgs(others);
    if (target?.orgId && record.workspaceId !== target.orgId) {
      warn(
        `Another org was chosen in the browser: signed in to ${label}, not org ${target.orgId} from --kerno. This repository goes to ${label}.`,
      );
    }
    return { label, org };
  } catch (err) {
    if (target) throw err;
    warn(`Kerno sign-in did not complete: ${err instanceof Error ? err.message : String(err)}. Later: ${loginCommand({ portalUrl })}`);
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

/** The org `--org` names (key and label), else the one login; undefined when logged in to none. Throws on an unknown or missing --org. */
function orgFromFlag(flag: string | undefined): { key: string; label: string; record: PortalTargetRecord } | undefined {
  const record = resolveHqOrg(flag);
  return record ? { key: portalConnectionKey(record), label: displayPortalTargetLabel(record), record } : undefined;
}

async function handleHqRepos(argv: HqReposArgs): Promise<void> {
  const action = argv.action ?? 'list';
  if (action === 'list') return handleHqStatus({ json: argv.json === true, ...(argv.org ? { org: argv.org } : {}) });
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
      // A repository goes to one org: remove it from whichever has it (--org: from that one only).
      const org = argv.org ? orgFromFlag(argv.org) : undefined;
      const removedEntries = removeHqRepositories(references, process.env, org ? { org: org.key } : {});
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
      if (removed === 0) info(`None of these repositories was sent to ${org ? org.label : 'Kerno'}.`);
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

    if (action === 'move') {
      const org = orgFromFlag(argv.org);
      if (!org) {
        error('Not logged in to Kerno: log in to the org to move to first (har kerno connect).');
        return finishCommand(1);
      }
      const moved = moveHqRepositories(references, org.key, process.env, {
        ...(flags.scope ? { scope: flags.scope } : {}),
        ...(flags.content ? { content: flags.content } : {}),
        backfill: argv.backfill !== false,
      });
      const uploads = await checkChosenUploads(moved.destination, moved.entries);
      if (argv.json) {
        process.stdout.write(
          JSON.stringify(
            {
              org: redactPortalTargetRecord(org.record),
              moved: moved.entries.map((entry, index) => ({ ...entry, from: moved.movedFrom[index] ?? null })),
              repositories: moved.destination.repositories ?? [],
              backfill: moved.backfill ?? null,
              uploads: uploads ?? null,
            },
            null,
            2,
          ) + '\n',
        );
        return;
      }
      for (const from of new Set(moved.movedFrom)) {
        if (from) info(`Moved from ${hqOrgLabel(from)}: what was queued for it there is deleted, not sent.`);
      }
      printChosen(moved, org.label, uploads);
      printBackfill(moved.backfill, moved.entries, uploads);
      printUploads(uploads, moved.destination);
      printAgentTelemetryNote(describeHqStatus());
      return;
    }

    const org = orgFromFlag(argv.org);
    let scope = flags.scope;
    let content = flags.content;
    if (!scope) {
      if (argv.yes || argv.json || !isInteractive()) {
        error(`Choose a scope: ${chooseCommand(named, 'usage', org?.record)}   (off, usage, outline, full; with full, --content none|redacted|masked|raw)`);
        return finishCommand(1);
      }
      const answer = await promptScope(
        `What should ${org ? org.label : 'Kerno'} receive from it?`,
        defaultHqScope(hqLoginDefaults()),
        false,
      );
      if (answer === 'per-repository') return;
      scope = answer.scope;
      content = answer.content;
    }
    const written = chooseHqRepositories(
      references.map((reference) => ({ reference, scope: scope!, ...(content ? { content } : {}) })),
      process.env,
      { backfill: argv.backfill !== false, ...(org ? { org: org.key } : {}) },
    );
    const uploads = await checkChosenUploads(written.destination, written.entries);
    if (argv.json) {
      process.stdout.write(
        JSON.stringify(
          {
            ...(org ? { org: redactPortalTargetRecord(org.record) } : {}),
            chosen: written.entries,
            repositories: written.destination.repositories ?? [],
            backfill: written.backfill ?? null,
            uploads: uploads ?? null,
          },
          null,
          2,
        ) + '\n',
      );
      return;
    }
    printChosen(written, org ? org.label : 'Kerno', uploads);
    if (!org && !process.env.HAR_PORTAL_TOKEN) {
      info(
        argv.backfill === false
          ? `Not logged in: nothing is sent until you log in with ${anyLoginCommand()}.`
          : `Not logged in: nothing is sent until you log in with ${anyLoginCommand()}, which also sends the last ${HQ_BACKFILL_DAYS} days of runs.`,
      );
    } else {
      printBackfill(written.backfill, written.entries, uploads);
      printUploads(uploads, written.destination);
    }
    printAgentTelemetryNote(describeHqStatus());
  } catch (err) {
    error((err as Error).message);
    return finishCommand(1);
  }
}

async function handleHqStatus(argv: { json: boolean; org?: string }): Promise<void> {
  // The only request status makes, and only while a key was never checked.
  await recheckUnverifiedLogins();
  let status = describeHqStatus();
  if (argv.org) {
    try {
      const org = orgFromFlag(argv.org);
      status = { ...status, orgs: status.orgs.filter((entry) => entry.key === org?.key) };
    } catch (err) {
      error((err as Error).message);
      return finishCommand(1);
    }
  }

  if (argv.json) {
    process.stdout.write(JSON.stringify(hqStatusJson(status), null, 2) + '\n');
    return;
  }

  header('har kerno status');
  if (status.envToken) {
    info(
      `Using HAR_PORTAL_TOKEN for this run, for the repositories sent to ${status.envTokenPortal} (set HAR_PORTAL_URL when the key is for another portal). Other portals keep their login.`,
    );
  }
  if (status.orgs.length === 0 && !status.envToken) {
    info('Not logged in to Kerno: nothing is sent there.');
    info('  repositories: none chosen — nothing is sent (har kerno repos add <repo> --scope usage)');
  }
  const several = status.orgs.length > 1;
  for (const org of status.orgs) {
    if (org.connection) {
      info(`${displayPortalTargetLabel(org.connection)}${several ? `  (--org ${orgRefOf(org.connection)})` : ''}`);
      info(`  portal: ${org.connection.portalUrl}`);
      info(`  API: ${loginApiUrl(org.connection) ?? `not known (${loginCommand(org.connection)} asks the portal again)`}`);
      if (org.connection.ingestBaseUrl) info(`  uploads: ${org.connection.ingestBaseUrl} (HAR_KERNO_INGEST_URL when logging in)`);
      if (org.connection.email) info(`  account: ${org.connection.email}`);
      if (isUnverifiedLogin(org.connection)) warn('  the portal has not checked this key: uploads fail if it is wrong');
      if (org.uploadsRefused) warn(`  ${describeUploadsRefused(org.uploadsRefused, org.connection)}`);
      else if (org.uploads?.failing) {
        const { waiting, lastSuccessAt, failing } = org.uploads;
        const since = lastSuccessAt ? `nothing sent since ${localTime(lastSuccessAt)}` : 'nothing sent yet';
        warn(`  uploads fail (${failing.error}): ${since}, ${plural(waiting, 'upload')} waiting. Check with: har env doctor`);
      }
    } else if (org.key) {
      info(`${org.key}: logged out — nothing is sent there; its repositories are kept for the next login (${loginCommand(loginTargetOfKey(org.key))})`);
    } else {
      warn(
        `Repositories bound to no org (${org.destination}): nothing is sent while several orgs are logged in. Send them to one: har kerno repos move <repo> --org <org>`,
      );
    }
    if (org.repositories.length === 0) {
      info(`  repositories: none chosen — nothing is sent (${chooseCommand([], 'usage', org.connection ?? undefined)})`);
    } else {
      info('  repositories:');
      for (const entry of org.repositories) info(`    ${describeRepositoryEntry(entry, entry.checkouts)}`);
      if (!org.destinationEnabled) warn(`  the ${org.destination ?? 'hq'} destination is disabled: nothing is sent`);
    }
  }
  if (several) {
    info('An agent session goes to the org of the repository it started in, whatever other repository it works in.');
  }
  info(`  local telemetry: ${describeTelemetryLevel(status.telemetryLevel).label} (caps every destination — har telemetry on --level <level>)`);
  printAgentTelemetryNote(status);
  if (status.hint) info(status.hint);
}

interface HqDisconnectArgs {
  org?: string;
  all?: boolean;
  json?: boolean;
}

async function handleHqDisconnect(argv: HqDisconnectArgs): Promise<void> {
  let org: string | undefined;
  if (!argv.all) {
    try {
      const target = resolveHqOrg(argv.org);
      if (!target) {
        error('Not connected to a Kerno org.');
        return finishCommand(1);
      }
      org = portalConnectionKey(target);
    } catch (err) {
      error(`${(err as Error).message}${argv.org ? '' : ', or --all'}`);
      return finishCommand(1);
    }
  }
  // Nothing queued for a login is sent after it ends; the other orgs keep theirs.
  const removed = disconnectHq(org);
  if (removed.length === 0) {
    error('Not connected to a Kerno org.');
    return finishCommand(1);
  }

  if (argv.json) {
    process.stdout.write(
      JSON.stringify(
        { removed: removed.length === 1 ? redactPortalTargetRecord(removed[0]) : null, removedOrgs: removed.map(redactPortalTargetRecord) },
        null,
        2,
      ) + '\n',
    );
    return;
  }
  header('har kerno disconnect');
  for (const record of removed) {
    success(`Logged out of ${displayPortalTargetLabel(record)}. Its chosen repositories are kept for the next login.`);
  }
  const left = listPortalConnections();
  if (left.length > 0) info(`Still logged in to ${left.map(orgChoiceLabel).join(', ')}.`);
}
