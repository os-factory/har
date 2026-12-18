import { spawnSync } from 'child_process';
import * as path from 'path';
import { abortStaleNotesMerge, callFactoryProofBounded } from './proof-publish';
import {
  FACTORY_PROOF_SYNC_MIN_VERSION,
  FACTORY_RUN_PREDICATE_TYPE,
  type FactoryAttestationEntry,
  type FactoryProofQueryInput,
  type FactoryProofQueryResult,
  factoryProofInstallHint,
  firstLine,
  isFactoryProofVersionAtLeast,
  readFactoryProofVersion,
  resolveFactoryProofBin,
  runFactoryProofQuery,
} from './proof';
import { kernoProofSource, resolveKernoProofReceiver, withScratchNotes } from './proof-store-kerno';

/**
 * `har proof verify --covers <policy>[:<stage>] --wait <duration>` (#721).
 *
 * `--covers` answers the question CI asks before skipping its own tests: does
 * the commit's own proof attest a passing run of the commit's exact tree under
 * this policy, with this stage passed? It holds only when `git factory verify`
 * passed too, so the attestation read here has had its digest, tree and
 * verdict checked by the verifier.
 *
 * `--wait` covers the race where CI starts before the proof arrives: it asks
 * each {@link ProofSource} for news (today the remote's factory notes, fetched
 * and merged the way `git factory sync --no-push` does) and checks again until
 * the proof qualifies or the time runs out.
 *
 * Kerno is a second source (SPEC §7.4) when the repository is connected to it
 * or `HAR_PORTAL_TOKEN` is set. It is asked only when the local notes are not
 * enough, once without `--wait`, and what it answers goes through the same
 * verifier.
 */

/** `--covers` value: the policy an attestation must carry, and optionally a stage that must have passed. */
export interface CoversSpec {
  policy: string;
  stage?: string;
}

const COVERS_PART = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;

/**
 * `<policy>[:<stage>]`. The stage follows the last colon, unless that part
 * contains a `/` (a policy id that is a URL, with no stage).
 */
export function parseCoversSpec(raw: string): CoversSpec | { error: string } {
  const value = raw.trim();
  const colon = value.lastIndexOf(':');
  const tail = colon >= 0 ? value.slice(colon + 1) : '';
  const split = colon > 0 && !tail.includes('/');
  const policy = split ? value.slice(0, colon) : value;
  const stage = split ? tail : undefined;
  if (!policy || !COVERS_PART.test(policy) || (stage !== undefined && (!stage || !COVERS_PART.test(stage)))) {
    return { error: `invalid --covers value "${raw}": expected <policy>[:<stage>], e.g. har-verify-full:unit-tests` };
  }
  return stage ? { policy, stage } : { policy };
}

export function formatCoversSpec(spec: CoversSpec): string {
  return spec.stage ? `${spec.policy}:${spec.stage}` : spec.policy;
}

/** Longest `--wait`: CI jobs should not hang on a proof that never comes. */
export const MAX_PROOF_WAIT_MS = 10 * 60_000;
/** Pause between two fetches while waiting. */
export const PROOF_WAIT_POLL_MS = 3_000;
/** Longest a verify without `--wait` spends asking Kerno. */
const PROOF_LOOKUP_ONCE_MS = 5_000;

/** `--wait` value: `90`, `90s`, `1.5m`, `500ms`. Seconds without a unit; at most {@link MAX_PROOF_WAIT_MS}. */
export function parseWaitDuration(raw: string | number): number | { error: string } {
  const text = String(raw).trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(text);
  if (!match) return { error: `invalid --wait value "${text}": expected a duration such as 60s, 2m or 500ms` };
  const amount = Number(match[1]);
  const unit = match[2] ?? 's';
  const ms = Math.round(unit === 'ms' ? amount : unit === 'm' ? amount * 60_000 : amount * 1000);
  if (ms > MAX_PROOF_WAIT_MS) return { error: `--wait ${text} is longer than the ${MAX_PROOF_WAIT_MS / 60_000}m maximum` };
  return ms;
}

// ---------------------------------------------------------------------------
// Proof sources
// ---------------------------------------------------------------------------

/** One attestation as a store holds it; never trusted until the checks below and the verifier ran. */
export interface SourcedAttestation {
  /** Where it came from: `notes` or `kerno`. */
  source: string;
  digest?: string;
  /** Base64 DSSE payload: the in-toto statement. */
  payload: string;
}

export type ProofSourceRefreshStatus =
  /** Asked the store; anything new is now readable. */
  | 'fetched'
  /** Could not ask this time (network, timeout): asked again on the next round. */
  | 'failed'
  /** Cannot be asked at all here (no remote, no usable git-factory): not asked again. */
  | 'unavailable';

export interface ProofSourceRefresh {
  source: string;
  status: ProofSourceRefreshStatus;
  /** What was asked, e.g. the remote's name. */
  from?: string;
  /** One line, for failed and unavailable. */
  detail?: string;
}

/** A proof store `--wait` asks for news and `--covers` reads attestations from (SPEC §7.4: a store is a transport). */
export interface ProofSource {
  readonly name: string;
  /** Bring the store's latest proofs within reach of {@link attestations} (and of the verifier). Never throws. */
  refresh(timeoutMs: number): Promise<ProofSourceRefresh>;
  /** The attestations this store holds for `commit`. Never throws. */
  attestations(commit: string): SourcedAttestation[];
  /** Asked once even without `--wait`: nothing it holds is here until it is asked. */
  readonly remote?: boolean;
  /** Entries it answered that are in no local note; the verifier reads them from a throwaway copy of the notes. */
  held?(): readonly FactoryAttestationEntry[];
}

export const PROOF_STORES = ['all', 'notes', 'kerno'] as const;
export type ProofStore = (typeof PROOF_STORES)[number];

const NOTES_REF = 'refs/notes/factory';

function git(cwd: string, args: string[]): string | undefined {
  try {
    const child = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    return child.status === 0 ? child.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Attestations in `commit`'s note in refs/notes/factory, the ref `git factory verify` reads. */
export function readNoteAttestations(repoPath: string, commit: string): SourcedAttestation[] {
  const raw = git(repoPath, ['notes', '--ref', NOTES_REF, 'show', commit]);
  if (!raw) return [];
  try {
    const note = JSON.parse(raw) as { attestations?: unknown };
    if (!Array.isArray(note.attestations)) return [];
    const out: SourcedAttestation[] = [];
    for (const entry of note.attestations as Array<{ digest?: unknown; envelope?: { payload?: unknown } }>) {
      const payload = entry?.envelope?.payload;
      if (typeof payload !== 'string') continue;
      out.push({ source: 'notes', payload, ...(typeof entry.digest === 'string' ? { digest: entry.digest } : {}) });
    }
    return out;
  } catch {
    return [];
  }
}

/** The remote notes are fetched from: the current branch's upstream remote, else origin. */
export function resolveNotesFetchRemote(repoPath: string): string {
  const branch = git(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const upstream = branch ? git(repoPath, ['config', `branch.${branch}.remote`]) : undefined;
  return upstream && upstream !== '.' ? upstream : 'origin';
}

/**
 * The factory notes: refreshed with `git factory sync <remote> --no-push`,
 * which fetches the remote's notes into `refs/notes/remotes/<remote>/factory`
 * and merges them into `refs/notes/factory` (fast-forward or merge commit,
 * never a forced overwrite of local notes), and pushes nothing.
 */
export function factoryNotesSource(input: {
  repoPath: string;
  remote?: string;
  bin?: string;
  env?: NodeJS.ProcessEnv;
}): ProofSource {
  const remote = input.remote ?? resolveNotesFetchRemote(input.repoPath);
  return {
    name: 'notes',
    attestations: (commit) => readNoteAttestations(input.repoPath, commit),
    async refresh(timeoutMs) {
      const base = { source: 'notes', from: remote } as const;
      if (!remote || remote.startsWith('-')) return { ...base, status: 'unavailable', detail: `invalid remote: ${remote}` };
      if (!(git(input.repoPath, ['remote']) ?? '').split('\n').includes(remote)) {
        return { ...base, status: 'unavailable', detail: `no remote named ${remote} (--remote <name>)` };
      }
      const bin = input.bin ?? resolveFactoryProofBin(input.env);
      const version = bin ? readFactoryProofVersion(bin) : null;
      if (!bin || !isFactoryProofVersionAtLeast(version, FACTORY_PROOF_SYNC_MIN_VERSION)) {
        return {
          ...base,
          status: 'unavailable',
          detail: `fetching notes needs git-factory ${FACTORY_PROOF_SYNC_MIN_VERSION} or newer (found ${version ?? 'none'}) — ${factoryProofInstallHint(input.repoPath)}`,
        };
      }
      if (timeoutMs <= 0) return { ...base, status: 'failed', detail: 'no time left' };
      const call = await callFactoryProofBounded(bin, ['sync', remote, '--no-push', '--json'], {
        cwd: input.repoPath,
        env: { ...input.env, GIT_TERMINAL_PROMPT: '0' },
        timeoutMs,
      });
      if (call.timedOut) {
        abortStaleNotesMerge(input.repoPath);
        return { ...base, status: 'failed', detail: `${remote} did not answer in time` };
      }
      if (call.code !== 0) {
        const detail = firstLine(call.stderr);
        return { ...base, status: 'failed', detail: `git factory sync exited ${call.code}${detail ? `: ${detail}` : ''}` };
      }
      return { ...base, status: 'fetched' };
    },
  };
}

// ---------------------------------------------------------------------------
// Covers
// ---------------------------------------------------------------------------

export interface ProofCoverage {
  policy: string;
  stage: string | null;
  commit: string | null;
  tree: string | null;
  /** The qualifying attestation, when there is one. */
  attestation: { digest: string | null; source: string } | null;
  /** One line: why it covers, or the first rule nothing passed. */
  reason: string;
}

interface StatementShape {
  predicateType?: unknown;
  subject?: Array<{ digest?: { gitTree?: unknown; gitCommit?: unknown } }>;
  predicate?: {
    verdict?: unknown;
    policy?: { id?: unknown };
    stages?: Array<{ id?: unknown; status?: unknown }>;
  };
}

function decodeStatement(payload: string): StatementShape | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as StatementShape) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether one of `attestations` is the commit's own passing proof under
 * `spec`: a `factory-run` statement whose subject is `tree` (and `commit`, when
 * it names one), verdict `pass`, `policy.id` = `spec.policy` and, when given,
 * `spec.stage` among its stages with status `passed`. A carried proof
 * (another predicate type) or one for another tree (an earlier head's, copied
 * by a rebase) never qualifies. Pure: the caller decides whether the proof
 * verified.
 */
export function evaluateCovers(
  attestations: readonly SourcedAttestation[],
  target: { commit: string; tree: string },
  spec: CoversSpec,
): { covers: boolean; attestation: ProofCoverage['attestation']; reason: string } {
  const label = formatCoversSpec(spec);
  const shortTree = target.tree.slice(0, 12);
  if (attestations.length === 0) return { covers: false, attestation: null, reason: 'no proof on this commit' };
  let reached = 0;
  const policies = new Set<string>();
  for (const entry of attestations) {
    const statement = decodeStatement(entry.payload);
    if (!statement || statement.predicateType !== FACTORY_RUN_PREDICATE_TYPE) continue;
    reached = Math.max(reached, 1);
    const subjects = Array.isArray(statement.subject) ? statement.subject : [];
    const own = subjects.some(
      (subject) =>
        subject?.digest?.gitTree === target.tree &&
        (subject.digest.gitCommit === undefined || subject.digest.gitCommit === target.commit),
    );
    if (!own) continue;
    reached = Math.max(reached, 2);
    const predicate = statement.predicate ?? {};
    if (predicate.verdict !== 'pass') continue;
    reached = Math.max(reached, 3);
    const policy = predicate.policy?.id;
    if (typeof policy === 'string') policies.add(policy);
    if (policy !== spec.policy) continue;
    reached = Math.max(reached, 4);
    const stages = Array.isArray(predicate.stages) ? predicate.stages : [];
    if (spec.stage && !stages.some((stage) => stage?.id === spec.stage && stage.status === 'passed')) continue;
    return {
      covers: true,
      attestation: { digest: entry.digest ?? null, source: entry.source },
      reason: `a passing ${label} run of tree ${shortTree} is attested`,
    };
  }
  const reasons = [
    'no factory-run attestation on this commit',
    `no attestation for this commit's own tree ${shortTree} (a carried or copied proof does not count)`,
    `no passing attestation for tree ${shortTree}`,
    `no passing attestation under policy ${spec.policy}${policies.size ? ` (found: ${[...policies].sort().join(', ')})` : ''}`,
    `stage ${spec.stage ?? ''} did not pass in the ${spec.policy} attestation`,
  ];
  return { covers: false, attestation: null, reason: reasons[reached] };
}

// ---------------------------------------------------------------------------
// verify with --covers / --wait
// ---------------------------------------------------------------------------

export interface ProofVerifyInput extends Omit<FactoryProofQueryInput, 'command'> {
  covers?: CoversSpec;
  /** Keep fetching for up to this long until the proof qualifies; 0 or unset: check once. */
  waitMs?: number;
  /** Remote the notes are fetched from while waiting (default: the branch's upstream remote, else origin). */
  remote?: string;
  /** Pause between fetches (default {@link PROOF_WAIT_POLL_MS}). */
  pollIntervalMs?: number;
  /** Which stores to read (default `all`: the notes, and Kerno when connected). Kerno is never asked for a range. */
  store?: ProofStore;
  /** Stores to read instead of the ones `store` names (tests). */
  sources?: ProofSource[];
  /** Called once, when the proof is not there yet and the wait starts. */
  onWait?: (message: string) => void;
}

export type ProofWaitOutcome =
  /** It qualified before anything was fetched. */
  | 'present'
  /** It qualified after a fetch. */
  | 'arrived'
  | 'timed-out'
  /** Stopped early: no source can be asked, or verify could not run (exit 2). */
  | 'stopped';

export interface ProofWaitReport {
  /** What it waited for, in words. */
  for: string;
  timeoutMs: number;
  elapsedMs: number;
  /** Rounds in which the sources were asked. */
  fetches: number;
  outcome: ProofWaitOutcome;
  /** The last answer of each source. */
  sources: ProofSourceRefresh[];
}

export interface ProofVerifyResult extends FactoryProofQueryResult {
  /** With `covers`: whether the commit's own verified proof covers it. */
  covers?: boolean;
  coverage?: ProofCoverage;
  wait?: ProofWaitReport;
  /** What Kerno answered, when it was asked. */
  kerno?: KernoProofReport;
}

export interface KernoProofReport extends ProofSourceRefresh {
  /** Proofs it returned for the commit or its tree. */
  proofs: number;
  /** Those the verifier refused, each with its problem code. */
  refused: string[];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

function resolveCommitAndTree(repoPath: string, rev: string): { commit: string; tree: string } | undefined {
  const commit = git(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`]);
  const tree = commit ? git(repoPath, ['rev-parse', `${commit}^{tree}`]) : undefined;
  return commit && tree ? { commit, tree } : undefined;
}

function usage(message: string): ProofVerifyResult {
  return { available: true, code: 2, stdout: '', stderr: message, result: null };
}

/**
 * `git factory verify` plus `--covers`, `--wait` and Kerno as a second store.
 * Without any of them it is exactly {@link runFactoryProofQuery}. Exit code: the
 * verifier's (0, 1, 2); with `covers`, 1 also when the proof verified but does
 * not cover. Kerno failing changes no exit code. Never throws.
 */
export async function runProofVerify(input: ProofVerifyInput): Promise<ProofVerifyResult> {
  const waitMs = Math.max(0, Math.min(input.waitMs ?? 0, MAX_PROOF_WAIT_MS));
  const store = input.store ?? 'all';
  const rev = input.rev ?? 'HEAD';
  const range = rev.includes('..');
  if (store === 'kerno' && range) return usage('--store kerno checks one commit, not a range');
  const env = { ...process.env, ...input.env };
  const receiver = store === 'notes' || range || input.sources ? undefined : resolveKernoProofReceiver(input.repoPath, env);
  if (store === 'kerno' && !receiver && !input.sources) {
    return usage('--store kerno: not connected to Kerno for this repository (har kerno connect, or HAR_PORTAL_TOKEN)');
  }
  const query = () => runFactoryProofQuery({ ...input, command: 'verify' });
  if (!input.covers && waitMs === 0 && !receiver && !input.sources) return query();

  if (input.covers && range) return usage('--covers checks one commit, not a range');
  if (rev.startsWith('-')) return usage(`invalid revision: ${rev}`);
  const target = range ? undefined : resolveCommitAndTree(input.repoPath, rev);
  if (!target && (input.covers || store === 'kerno')) return usage(`unknown revision: ${rev}`);
  const sources = input.sources ?? [
    ...(store === 'kerno' ? [] : [factoryNotesSource(input)]),
    ...(receiver && target ? [kernoProofSource({ receiver, target })] : []),
  ];
  const last = new Map<string, ProofSourceRefresh>();
  let refused: string[] = [];

  /** The verifier's answer and the attestations it read: the notes, plus what the remote stores hold. */
  const read = (): { verified: FactoryProofQueryResult; attestations: SourcedAttestation[] } => {
    const held = sources.flatMap((source) => (source.held?.() ?? []).map((entry) => ({ source: source.name, entry })));
    const own = target ? sources.flatMap((source) => source.attestations(target.commit)) : [];
    const bin = input.bin ?? resolveFactoryProofBin(input.env);
    if (!target || !bin || (held.length === 0 && store !== 'kerno')) return { verified: query(), attestations: own };
    const inNotes = new Set(own.map((entry) => entry.digest));
    try {
      return withScratchNotes(
        {
          repoPath: input.repoPath,
          bin,
          commit: target.commit,
          entries: held.map(({ entry }) => entry),
          withNotes: store !== 'kerno',
          env: input.env,
        },
        (scratch) => {
          refused = scratch.refused;
          const verified = runFactoryProofQuery({
            ...input,
            command: 'verify',
            repoPath: scratch.repoPath,
            rev: target.commit,
            bin,
            env: scratch.env,
            ...(input.allowedSigners ? { allowedSigners: path.resolve(input.repoPath, input.allowedSigners) } : {}),
          });
          const attestations = readNoteAttestations(scratch.repoPath, target.commit).map((entry) => ({
            ...entry,
            source: inNotes.has(entry.digest) ? 'notes' : (held.find((h) => h.entry.digest === entry.digest)?.source ?? 'notes'),
          }));
          return { verified, attestations };
        },
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      for (const name of new Set(held.map((h) => h.source))) last.set(name, { source: name, status: 'failed', detail });
      return { verified: query(), attestations: own };
    }
  };

  const check = () => {
    const { verified, attestations } = read();
    if (!input.covers || !target) return { verified, ok: verified.code === 0, coverage: undefined };
    const spec = input.covers;
    const found = evaluateCovers(attestations, target, spec);
    const coverage: ProofCoverage = {
      policy: spec.policy,
      stage: spec.stage ?? null,
      commit: target.commit,
      tree: target.tree,
      attestation: found.attestation,
      reason:
        verified.code === 0 || !found.covers
          ? found.reason
          : `the proof did not verify (git factory verify exited ${verified.code})`,
    };
    return { verified, ok: verified.code === 0 && found.covers, coverage };
  };

  const started = Date.now();
  const deadline = started + waitMs;
  const label = input.covers
    ? `a proof of ${target!.commit.slice(0, 12)} covering ${formatCoversSpec(input.covers)}`
    : `a proof of ${rev} at ${input.minLevel ?? 'L1'} or above`;
  const ask = async (asked: ProofSource[], timeoutMs: number) => {
    const answers = await Promise.all(asked.map((source) => source.refresh(timeoutMs)));
    for (const answer of answers) last.set(answer.source, answer);
    return asked.filter((_, i) => answers[i].status !== 'unavailable');
  };
  let state = check();
  let fetches = 0;
  let outcome: ProofWaitOutcome = state.ok ? 'present' : 'timed-out';
  if (!state.ok && state.verified.code !== 2 && waitMs === 0) {
    const remote = sources.filter((source) => source.remote);
    if (remote.length > 0) {
      await ask(remote, PROOF_LOOKUP_ONCE_MS);
      state = check();
    }
  } else if (!state.ok && state.verified.code !== 2) {
    const names = sources.map((source) => source.name).join(', ');
    input.onWait?.(`Waiting up to ${Math.round(waitMs / 100) / 10}s for ${label} (asking: ${names})`);
    let live = [...sources];
    while (Date.now() < deadline) {
      fetches += 1;
      live = await ask(live, deadline - Date.now());
      state = check();
      if (state.ok) {
        outcome = 'arrived';
        break;
      }
      if (state.verified.code === 2 || live.length === 0) {
        outcome = 'stopped';
        break;
      }
      await sleep(Math.min(input.pollIntervalMs ?? PROOF_WAIT_POLL_MS, deadline - Date.now()));
    }
  } else if (!state.ok && waitMs > 0) {
    outcome = 'stopped';
  }

  const { verified, coverage } = state;
  const code = verified.code !== 0 ? verified.code : coverage && !state.ok ? 1 : 0;
  const wait: ProofWaitReport | undefined =
    waitMs > 0
      ? { for: label, timeoutMs: waitMs, elapsedMs: Date.now() - started, fetches, outcome, sources: [...last.values()] }
      : undefined;
  const answer = last.get('kerno');
  const kerno: KernoProofReport | undefined = answer
    ? { ...answer, proofs: sources.find((source) => source.name === 'kerno')?.held?.().length ?? 0, refused }
    : undefined;
  const extra = {
    ...(coverage ? { covers: state.ok, coverage } : {}),
    ...(wait ? { wait } : {}),
    ...(kerno ? { kerno } : {}),
  };
  if (Object.keys(extra).length === 0) return { ...verified, code };
  const base = typeof verified.result === 'object' && verified.result !== null ? (verified.result as object) : {};
  return { ...verified, code, result: { ...base, ...extra }, ...extra };
}
