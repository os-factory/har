import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  flushQueuedIngestEntries,
  hasQueuedIngestEntries,
  type IngestQueueEntry,
} from './ingest-queue';
import {
  FACTORY_PROOF_SYNC_MIN_VERSION,
  type FactoryProofCall,
  factoryProofInstallHint,
  firstLine,
  isFactoryProofVersionAtLeast,
  readFactoryProofPush,
  readFactoryProofVersion,
  resolveFactoryProofBin,
  resolveFactoryProofMode,
} from './proof';

/**
 * Publishing proofs (#720): the moment a branch is pushed, its commits' proofs
 * go where the repository's settings send them, before the branch itself:
 *
 * - factory notes, when `HAR_FACTORY_PROOF_PUSH=on`: `git factory sync` (fetch,
 *   merge, push without force, retried when the remote moved);
 * - Kerno (any ingest receiver), when the proofs of those commits are queued
 *   for it: the queue is drained now instead of by a later command, under the
 *   same connection and consent rules.
 *
 * Called by the `pre-push` hook, by `har proof publish`, after a passing full
 * verify of an already-pushed HEAD, and at `har env complete` for leftovers.
 * Kerno does not wait for the push: every passing full verify sends its proof
 * right away ({@link sendVerifiedProof}), pushed or not, so a connected
 * repository's proof is there before the pull request and its CI exist.
 * Bounded by a time limit and never throws: a failure is a warning, never a
 * blocked push. With proofs off nothing is read beyond the mode, and nothing
 * reaches the network.
 */

/** harness-independent override of the time limit, in seconds (decimals allowed). */
export const PROOF_PUBLISH_TIMEOUT_ENV = 'HAR_PROOF_PUBLISH_TIMEOUT';
export const DEFAULT_PROOF_PUBLISH_TIMEOUT_MS = 8_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 120_000;
/**
 * Set on `git factory sync`'s environment: the notes push it makes runs the
 * pre-push hook again, which then does nothing.
 */
export const PROOF_PUBLISHING_ENV = 'HAR_PROOF_PUBLISHING';
/** Commits looked at per pushed ref: a first push of a long history only publishes its newest proofs. */
const MAX_PUSHED_COMMITS = 1_000;
/** How long a timed-out `git factory sync` gets to stop (SIGTERM, so git removes its lock files) before SIGKILL. */
const KILL_GRACE_MS = 1_000;

const NOTES_REF = 'refs/notes/factory';
const ZERO_SHA = /^0+$/;

/** The time limit: an explicit value (ms), else `HAR_PROOF_PUBLISH_TIMEOUT` (seconds), else 8 s. */
export function resolveProofPublishTimeoutMs(env: NodeJS.ProcessEnv = process.env, overrideMs?: number): number {
  const clamp = (ms: number) => Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(ms)));
  if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs > 0) return clamp(overrideMs);
  const raw = env[PROOF_PUBLISH_TIMEOUT_ENV]?.trim();
  const seconds = raw ? Number(raw) : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? clamp(seconds * 1000) : DEFAULT_PROOF_PUBLISH_TIMEOUT_MS;
}

function git(cwd: string, args: string[]): string | undefined {
  try {
    const child = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return child.status === 0 ? child.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

function gitOk(cwd: string, args: string[]): boolean {
  return git(cwd, args) !== undefined;
}

/**
 * `git-factory <args>` with a hard time limit on everything it starts: it runs
 * in its own process group, which is sent SIGTERM at the limit (git removes its
 * lock files) and SIGKILL a second later, so a hung `ssh` or `git fetch` under
 * it cannot outlive the limit. Never throws.
 */
export function callFactoryProofBounded(
  bin: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<FactoryProofCall & { timedOut: boolean }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({ code, stdout, stderr, timedOut });
    };
    let killTimer: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({ code: 2, stdout: '', stderr: err instanceof Error ? err.message : String(err), timedOut: false });
      return;
    }
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => {
        killGroup('SIGKILL');
        finish(124);
      }, KILL_GRACE_MS);
    }, Math.max(1, options.timeoutMs));
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(2);
    });
    // 'exit', not 'close': a grandchild still holding the pipes must not hold us.
    child.on('exit', (code) => finish(timedOut ? 124 : (code ?? 2)));
  });
}

/** Commits that have a note in `refs/notes/factory`. */
export function notedCommits(checkout: string): Set<string> {
  const out = git(checkout, ['notes', '--ref', NOTES_REF, 'list']) ?? '';
  const commits = new Set<string>();
  for (const line of out.split('\n')) {
    const object = line.trim().split(/\s+/)[1];
    if (object) commits.add(object);
  }
  return commits;
}

function isNamedRemote(checkout: string, remote: string): boolean {
  return (git(checkout, ['remote']) ?? '').split('\n').includes(remote);
}

function currentBranch(checkout: string): string | undefined {
  return git(checkout, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || undefined;
}

/** The remote a push of `branch` goes to: pushRemote, remote.pushDefault, its upstream's remote, else origin. */
export function resolvePushRemote(checkout: string, branch?: string): string {
  const name = branch ?? currentBranch(checkout);
  const candidates = [
    ...(name ? [git(checkout, ['config', `branch.${name}.pushRemote`])] : []),
    git(checkout, ['config', 'remote.pushDefault']),
    ...(name ? [git(checkout, ['config', `branch.${name}.remote`])] : []),
  ];
  return candidates.find((value) => value && value !== '.') ?? 'origin';
}

export type NotesPublishStatus =
  /** `HAR_FACTORY_PROOF_PUSH` is not `on`: notes stay local. */
  | 'off'
  /** The remote already has every local note (as of the last sync): nothing sent. */
  | 'up-to-date'
  | 'pushed'
  /** Not attempted: pushing to a URL rather than a named remote. */
  | 'skipped'
  | 'failed';

export interface NotesPublishOutcome {
  status: NotesPublishStatus;
  remote?: string;
  /** One line, for skipped and failed. */
  detail?: string;
}

export interface KernoPublishOutcome {
  /** none: nothing queued for these commits; sent: all of it went out now; pending: some is still queued. */
  status: 'none' | 'sent' | 'pending';
  destinations: string[];
  sent: number;
  pending: number;
  detail?: string;
}

export interface ProofPublishCommit {
  commit: string;
  tree: string;
  /** The commit has a factory note (a local proof). */
  proof: boolean;
}

export interface ProofPublishResult {
  /** False when something could not be published (notes failed, proofs still queued, bad revision). */
  ok: boolean;
  /**
   * disabled: proofs are off; nothing: no given commit has a local proof;
   * published: everything that applies went out (or already had); failed: see warnings.
   */
  status: 'disabled' | 'nothing' | 'published' | 'failed';
  commits: ProofPublishCommit[];
  notes: NotesPublishOutcome;
  kerno: KernoPublishOutcome;
  /** One line each, for stderr. */
  warnings: string[];
  /** One summary line. */
  message: string;
  elapsedMs: number;
}

export interface ProofPublishInput {
  repoPath: string;
  /** Revisions to publish (default HEAD). Ignored when `commits` is given. */
  revs?: string[];
  /** Commit shas already resolved (the pre-push hook). */
  commits?: string[];
  /** Remote for the notes (default: where the current branch pushes, else origin). */
  remote?: string;
  /** Time limit in ms (default {@link resolveProofPublishTimeoutMs}). */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  bin?: string;
}

/** The git trees a DSSE envelope's statement names as subjects. */
function statementTrees(envelope: unknown): string[] {
  try {
    const payload = (envelope as { payload?: unknown }).payload;
    if (typeof payload !== 'string') return [];
    const statement = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as {
      subject?: Array<{ digest?: { gitTree?: unknown } }>;
    };
    return (statement.subject ?? [])
      .map((subject) => subject.digest?.gitTree)
      .filter((tree): tree is string => typeof tree === 'string');
  } catch {
    return [];
  }
}

/** Whether a queued entry carries the proof (or the commit binding) of one of these commits. */
export function queuedEntryConcerns(
  entry: Pick<IngestQueueEntry, 'kind' | 'body'>,
  commits: readonly Pick<ProofPublishCommit, 'commit' | 'tree'>[],
): boolean {
  const trees = new Set(commits.map((c) => c.tree));
  const shas = new Set(commits.map((c) => c.commit));
  if (entry.kind === 'proofs') {
    const envelopes = (entry.body as { envelopes?: unknown }).envelopes;
    return Array.isArray(envelopes) && envelopes.some((envelope) => statementTrees(envelope).some((tree) => trees.has(tree)));
  }
  if (entry.kind === 'records') {
    const records = (entry.body as { records?: unknown }).records;
    return (
      Array.isArray(records) &&
      records.some((record) => {
        const r = record as { type?: unknown; commitSha?: unknown };
        return r?.type === 'CommitBinding' && typeof r.commitSha === 'string' && shas.has(r.commitSha);
      })
    );
  }
  return false;
}

async function publishNotes(input: {
  checkout: string;
  remote: string;
  deadline: number;
  /** The whole time limit, for the message. */
  limitMs: number;
  env: NodeJS.ProcessEnv;
  bin?: string;
}): Promise<NotesPublishOutcome> {
  const { checkout, remote } = input;
  try {
    if (!remote || remote.startsWith('-')) return { status: 'failed', detail: `invalid remote: ${remote}` };
    if (!isNamedRemote(checkout, remote)) {
      return {
        status: 'skipped',
        detail: `notes are published to a named remote, not ${remote} (har proof publish --remote <name>)`,
      };
    }
    const local = git(checkout, ['rev-parse', '--verify', '--quiet', NOTES_REF]);
    if (!local) return { status: 'up-to-date', remote };
    // `git factory sync` sets the tracking ref to what it pushed: equal means nothing new to send.
    if (git(checkout, ['rev-parse', '--verify', '--quiet', `refs/notes/remotes/${remote}/factory`]) === local) {
      return { status: 'up-to-date', remote };
    }
    const bin = input.bin ?? resolveFactoryProofBin(input.env);
    if (!bin) {
      return {
        status: 'failed',
        remote,
        detail: `git-factory ${FACTORY_PROOF_SYNC_MIN_VERSION} or newer not found — ${factoryProofInstallHint(checkout)}`,
      };
    }
    const version = readFactoryProofVersion(bin);
    if (!isFactoryProofVersionAtLeast(version, FACTORY_PROOF_SYNC_MIN_VERSION)) {
      return {
        status: 'failed',
        remote,
        detail: `publishing notes needs git-factory ${FACTORY_PROOF_SYNC_MIN_VERSION} or newer (found ${version ?? 'an unknown version'}) — ${factoryProofInstallHint(checkout)}`,
      };
    }
    const timeoutMs = input.deadline - Date.now();
    if (timeoutMs <= 0) return { status: 'failed', remote, detail: 'no time left' };
    const call = await callFactoryProofBounded(bin, ['sync', remote, '--json'], {
      cwd: checkout,
      env: { ...input.env, [PROOF_PUBLISHING_ENV]: '1', GIT_TERMINAL_PROMPT: '0' },
      timeoutMs,
    });
    if (call.timedOut) {
      abortStaleNotesMerge(checkout);
      return { status: 'failed', remote, detail: `${remote} did not answer within ${Math.round(input.limitMs / 100) / 10}s` };
    }
    if (call.code !== 0) {
      const detail = firstLine(call.stderr);
      return { status: 'failed', remote, detail: `git factory sync exited ${call.code}${detail ? `: ${detail}` : ''}` };
    }
    let pushed = true;
    try {
      pushed = (JSON.parse(call.stdout) as { pushed?: unknown }).pushed !== false;
    } catch {
      // no JSON: it succeeded, assume it pushed
    }
    return { status: pushed ? 'pushed' : 'up-to-date', remote };
  } catch (err) {
    return { status: 'failed', remote, detail: firstLine(err instanceof Error ? err.message : String(err)) };
  }
}

/** A sync killed at the time limit may have left a notes merge open: the next sync would refuse to start. */
export function abortStaleNotesMerge(checkout: string): void {
  try {
    const partial = git(checkout, ['rev-parse', '--git-path', 'NOTES_MERGE_PARTIAL']);
    if (partial && fs.existsSync(path.resolve(checkout, partial))) {
      git(checkout, ['notes', `--ref=${NOTES_REF}`, 'merge', '--abort']);
    }
  } catch {
    // best effort
  }
}

async function publishToReceivers(input: {
  commits: ProofPublishCommit[];
  deadline: number;
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<KernoPublishOutcome> {
  const select = (_destination: string, entry: IngestQueueEntry) => queuedEntryConcerns(entry, input.commits);
  const flushed = await flushQueuedIngestEntries(select, {
    env: input.env,
    budgetMs: Math.max(1, input.deadline - Date.now()),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  if (flushed.destinations.length === 0) return { status: 'none', destinations: [], sent: 0, pending: 0 };
  return {
    status: flushed.pending > 0 ? 'pending' : 'sent',
    destinations: flushed.destinations,
    sent: flushed.sent,
    pending: flushed.pending,
    ...(flushed.pending > 0
      ? { detail: `${flushed.pending} still queued for ${flushed.destinations.join(', ')}${flushed.lastError ? ` (${flushed.lastError})` : ''}` }
      : {}),
  };
}

function resolveCommits(checkout: string, revs: readonly string[]): { commits: string[]; bad: string[] } {
  const commits: string[] = [];
  const bad: string[] = [];
  for (const rev of revs) {
    const sha = rev.startsWith('-')
      ? undefined
      : git(checkout, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`]);
    if (sha) {
      if (!commits.includes(sha)) commits.push(sha);
    } else {
      bad.push(rev);
    }
  }
  return { commits, bad };
}

function summarize(result: Omit<ProofPublishResult, 'message' | 'ok' | 'elapsedMs'>): string {
  if (result.status === 'disabled') return 'proofs are not enabled in this repository: nothing to publish';
  const proven = result.commits.filter((c) => c.proof);
  if (result.status === 'nothing') return 'no local proof on the given commits: nothing to publish';
  const parts: string[] = [];
  const notes = result.notes;
  if (notes.status === 'pushed') parts.push(`notes pushed to ${notes.remote}`);
  else if (notes.status === 'up-to-date') parts.push(`notes already on ${notes.remote}`);
  else if (notes.status === 'off') parts.push('notes stay local (HAR_FACTORY_PROOF_PUSH is not on)');
  else parts.push(`notes not published (${notes.detail ?? notes.status})`);
  const kerno = result.kerno;
  if (kerno.status === 'sent') parts.push(`sent to ${kerno.destinations.join(', ')}`);
  else if (kerno.status === 'pending') parts.push(`not all sent (${kerno.detail})`);
  const count = `${proven.length} proof${proven.length === 1 ? '' : 's'}`;
  return `${count}: ${parts.join('; ')}`;
}

/**
 * `har proof publish`: publish the proofs of the given commits (default HEAD)
 * now. Idempotent, bounded, never throws.
 */
export async function publishProofs(input: ProofPublishInput): Promise<ProofPublishResult> {
  const started = Date.now();
  const env = input.env ?? process.env;
  const limitMs = resolveProofPublishTimeoutMs(env, input.timeoutMs);
  const deadline = started + limitMs;
  const empty = {
    commits: [] as ProofPublishCommit[],
    notes: { status: 'off' } as NotesPublishOutcome,
    kerno: { status: 'none', destinations: [], sent: 0, pending: 0 } as KernoPublishOutcome,
    warnings: [] as string[],
  };
  const done = (partial: Omit<ProofPublishResult, 'message' | 'ok' | 'elapsedMs'>): ProofPublishResult => ({
    ...partial,
    ok: partial.status !== 'failed',
    message: summarize(partial),
    elapsedMs: Date.now() - started,
  });
  try {
    const checkout = git(path.resolve(input.repoPath), ['rev-parse', '--show-toplevel']);
    if (!checkout) {
      return done({ ...empty, status: 'failed', warnings: [`not a git repository: ${input.repoPath}`] });
    }
    if (resolveFactoryProofMode(checkout).mode === 'off') return done({ ...empty, status: 'disabled' });

    const resolved = input.commits
      ? { commits: input.commits, bad: [] as string[] }
      : resolveCommits(checkout, input.revs && input.revs.length > 0 ? input.revs : ['HEAD']);
    const warnings = resolved.bad.map((rev) => `unknown revision: ${rev}`);
    const noted = notedCommits(checkout);
    const commits: ProofPublishCommit[] = resolved.commits.map((commit) => ({
      commit,
      tree: git(checkout, ['rev-parse', `${commit}^{tree}`]) ?? '',
      proof: noted.has(commit),
    }));
    const proven = commits.filter((c) => c.proof);
    if (proven.length === 0) {
      return done({ ...empty, commits, warnings, status: warnings.length > 0 ? 'failed' : 'nothing' });
    }

    const push = readFactoryProofPush(checkout) === true;
    const remote = input.remote ?? resolvePushRemote(checkout);
    const [notes, kerno] = await Promise.all([
      push
        ? publishNotes({ checkout, remote, deadline, limitMs, env, bin: input.bin })
        : Promise.resolve<NotesPublishOutcome>({ status: 'off' }),
      publishToReceivers({ commits: proven, deadline, env, fetchImpl: input.fetchImpl }),
    ]);
    if (notes.status === 'failed' || notes.status === 'skipped') {
      warnings.push(`factory notes not pushed${notes.remote ? ` to ${notes.remote}` : ''}: ${notes.detail ?? notes.status}`);
    }
    if (kerno.status === 'pending') warnings.push(`proofs not all sent: ${kerno.detail}`);
    const failed = notes.status === 'failed' || kerno.status === 'pending' || resolved.bad.length > 0;
    return done({ commits, notes, kerno, warnings, status: failed ? 'failed' : 'published' });
  } catch (err) {
    return done({ ...empty, status: 'failed', warnings: [firstLine(err instanceof Error ? err.message : String(err))] });
  }
}

// ---------------------------------------------------------------------------
// Triggers: the pre-push hook, a verify of a pushed HEAD, complete
// ---------------------------------------------------------------------------

/**
 * After a passing full verify: send the proof of the verified tree to every
 * ingest receiver it is queued for (Kerno), whether or not the commit is
 * pushed. Receivers keep it private and only a lookup by commit or tree reads
 * it, so a proof of a commit that is never pushed costs nothing; factory notes
 * are left to the push (pre-push hook). The verify's own send shares its short
 * budget with the run's evidence, queued first, so the proof can be left
 * behind: this sends it within the publish time limit. Undefined when there
 * was nothing left to send (proofs off, no queue, already sent). Never throws.
 */
export async function sendVerifiedProof(input: {
  repoPath: string;
  treeHash: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<KernoPublishOutcome | undefined> {
  try {
    const env = input.env ?? process.env;
    if (!input.treeHash) return undefined;
    const checkout = git(path.resolve(input.repoPath), ['rev-parse', '--show-toplevel']);
    if (!checkout || resolveFactoryProofMode(checkout).mode === 'off') return undefined;
    if (!hasQueuedIngestEntries(env)) return undefined;
    const limitMs = resolveProofPublishTimeoutMs(env, input.timeoutMs);
    const kerno = await publishToReceivers({
      commits: [{ commit: '', tree: input.treeHash, proof: true }],
      deadline: Date.now() + limitMs,
      env,
      fetchImpl: input.fetchImpl,
    });
    return kerno.status === 'none' ? undefined : kerno;
  } catch {
    return undefined;
  }
}

export interface PushedRefUpdate {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

/** The lines git gives pre-push on stdin: `<local ref> <local sha> <remote ref> <remote sha>`. */
export function parsePrePushUpdates(stdin: string): PushedRefUpdate[] {
  const updates: PushedRefUpdate[] = [];
  for (const line of stdin.split('\n')) {
    const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/);
    if (!localRef || !localSha || !remoteRef || !remoteSha) continue;
    updates.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return updates;
}

/** The pushed branch commits the remote does not have yet, newest first, at most {@link MAX_PUSHED_COMMITS} per ref. */
export function pushedCommits(checkout: string, remote: string, updates: readonly PushedRefUpdate[]): string[] {
  const commits: string[] = [];
  for (const update of updates) {
    if (!update.remoteRef.startsWith('refs/heads/')) continue;
    if (ZERO_SHA.test(update.localSha)) continue; // a branch deletion
    const exclude: string[] = [];
    if (!ZERO_SHA.test(update.remoteSha) && gitOk(checkout, ['cat-file', '-e', `${update.remoteSha}^{commit}`])) {
      exclude.push(update.remoteSha);
    }
    const out = git(checkout, [
      'rev-list',
      `--max-count=${MAX_PUSHED_COMMITS}`,
      update.localSha,
      '--not',
      ...exclude,
      `--remotes=${remote}`,
    ]);
    for (const sha of (out ?? '').split('\n').filter(Boolean)) {
      if (!commits.includes(sha)) commits.push(sha);
    }
  }
  return commits;
}

export interface PrePushInput {
  cwd: string;
  /** `$1`: the remote's name, or its URL when the push names none. */
  remote: string;
  /** git's stdin: one line per ref the push updates. */
  stdin: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  bin?: string;
}

export interface PrePushOutcome {
  /** none: nothing to publish (proofs off, no proof among the pushed commits, nothing to send). */
  action: 'none' | 'published' | 'failed';
  reason?: string;
  result?: ProofPublishResult;
  /** The one line the hook prints on failure. */
  warning?: string;
  /** Pushed commits with no proof, named for the hook to print (BE-4052). */
  unproven?: string;
}

const MAX_UNPROVEN_NAMED = 10;

/** The hook's lines for pushed commits that carry no proof, or undefined when every one does. */
function unprovenNotice(checkout: string, commits: readonly string[]): string | undefined {
  if (commits.length === 0) return undefined;
  const named = commits.slice(0, MAX_UNPROVEN_NAMED).map((sha) => `  ${git(checkout, ['show', '-s', '--format=%h %s', sha]) ?? sha.slice(0, 7)}`);
  if (commits.length > MAX_UNPROVEN_NAMED) named.push(`  … and ${commits.length - MAX_UNPROVEN_NAMED} more`);
  const count =
    commits.length === 1 ? '1 pushed commit has no proof (no passing full verify of its tree)' : `${commits.length} pushed commits have no proof (no passing full verify of their trees)`;
  return [
    `har: ${count}:`,
    ...named,
    '  The push goes on. A full verify of the same tree adds the proof: har env verify <id> --full',
  ].join('\n');
}

/**
 * The pre-push hook: publish the proofs of the pushed branch commits that have
 * a local proof and are not on the remote yet. Proofs off: returns at once,
 * without touching the network. Never throws; the push always goes on.
 */
export async function publishProofsOnPush(input: PrePushInput): Promise<PrePushOutcome> {
  try {
    const env = input.env ?? process.env;
    const checkout = git(input.cwd, ['rev-parse', '--show-toplevel']);
    if (!checkout) return { action: 'none', reason: 'not a git checkout' };
    if (resolveFactoryProofMode(checkout).mode === 'off') return { action: 'none', reason: 'proofs off' };
    let updates = parsePrePushUpdates(input.stdin);
    if (updates.length === 0 && !input.stdin.trim()) {
      // An earlier hook in the same file consumed stdin (git lfs does): fall back to the current branch.
      const head = git(checkout, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
      const branch = currentBranch(checkout);
      if (head && branch) updates = [{ localRef: `refs/heads/${branch}`, localSha: head, remoteRef: `refs/heads/${branch}`, remoteSha: '0'.repeat(40) }];
    }
    const noted = notedCommits(checkout);
    const pushed = pushedCommits(checkout, input.remote, updates);
    const unproven = unprovenNotice(checkout, pushed.filter((sha) => !noted.has(sha)));
    const notice = unproven ? { unproven } : {};
    const push = readFactoryProofPush(checkout) === true;
    // Notes stay local and nothing is queued for a receiver: nothing can go anywhere.
    if (!push && !hasQueuedIngestEntries(env)) return { action: 'none', reason: 'nothing to publish', ...notice };
    const commits = pushed.filter((sha) => noted.has(sha));
    if (commits.length === 0) return { action: 'none', reason: 'no proof among the pushed commits', ...notice };
    const result = await publishProofs({
      repoPath: checkout,
      commits,
      remote: input.remote,
      env,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      ...(input.bin ? { bin: input.bin } : {}),
    });
    if (result.ok) {
      // Notes already there (or kept local) and nothing queued for Kerno: a push says nothing.
      const sent = result.notes.status === 'pushed' || result.kerno.status === 'sent';
      return sent ? { action: 'published', result, ...notice } : { action: 'none', reason: 'already published', result, ...notice };
    }
    return {
      action: 'failed',
      result,
      ...notice,
      warning: `har: proofs not published (${result.warnings.join('; ')}); the push goes on — retry: har proof publish`,
    };
  } catch (err) {
    return {
      action: 'failed',
      warning: `har: proofs not published (${firstLine(err instanceof Error ? err.message : String(err))}); the push goes on`,
    };
  }
}

/**
 * Publish the proof of `rev` (default HEAD) when it is already on its branch's
 * upstream: after a passing `har env verify --full` of a pushed HEAD (no push
 * will run the hook again), and at `har env complete` for what the hook missed.
 * Undefined when there is nothing to do: proofs off, not pushed, no proof, or
 * (with `treeHash`) another tree. Never throws.
 */
export async function publishProofsIfPushed(input: {
  repoPath: string;
  /** Branch to look at (default: the current one, at HEAD). */
  branch?: string;
  /** Only when the commit has this tree (the one just verified). */
  treeHash?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  bin?: string;
}): Promise<ProofPublishResult | undefined> {
  try {
    const checkout = git(path.resolve(input.repoPath), ['rev-parse', '--show-toplevel']);
    if (!checkout) return undefined;
    if (resolveFactoryProofMode(checkout).mode === 'off') return undefined;
    const branch = input.branch ?? currentBranch(checkout);
    if (!branch || branch.startsWith('-')) return undefined;
    const commit = git(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
    if (!commit) return undefined;
    if (input.treeHash && git(checkout, ['rev-parse', `${commit}^{tree}`]) !== input.treeHash) return undefined;
    // `<name>@{upstream}`: git does not resolve it from a full refname.
    const upstream = git(checkout, ['rev-parse', '--verify', '--quiet', `${branch}@{upstream}`]);
    if (!upstream || !gitOk(checkout, ['merge-base', '--is-ancestor', commit, upstream])) return undefined;
    if (!notedCommits(checkout).has(commit)) return undefined;
    const remote = git(checkout, ['config', `branch.${branch}.remote`]);
    return await publishProofs({
      repoPath: checkout,
      commits: [commit],
      ...(remote && remote !== '.' ? { remote } : {}),
      env: input.env,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      ...(input.bin ? { bin: input.bin } : {}),
    });
  } catch {
    return undefined;
  }
}
