import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  INGEST_V2_PATHS,
  IngestV2ProofsLookupResponseSchema,
  ingestUrl,
  type IngestV2ProofsLookupRequest,
} from '../harness/schema';
import { destinationAcceptsRepository } from './destination-scopes';
import { callFactoryProof, type FactoryAttestationEntry, firstLine } from './proof';
import type { ProofSource } from './proof-verify';
import {
  defaultHqIngestBaseUrl,
  destinationIngestBaseUrl,
  enabledDestinations,
  envTokenElsewhere,
  resolveDestinationHeaders,
} from './telemetry-destinations';

/**
 * Kerno as a proof store next to the factory notes (#721, SPEC §7.4: a store is
 * a transport, not a signer). HAR asks it for the envelopes of one commit and
 * its tree; every digest, tree, verdict and signature is then checked by the
 * same `git factory verify` that reads notes. Kerno's own verdict is never asked.
 */

/** Longest one lookup may take, whatever is left of `--wait`. */
const LOOKUP_TIMEOUT_MS = 10_000;

export interface KernoProofReceiver {
  baseUrl: string;
  headers: Record<string, string>;
  /** Why it cannot be asked: the repository goes to a portal there is no key for. */
  unavailable?: string;
}

/**
 * Where to look proofs up, or undefined when this repository is not connected.
 * A repository that sends its proofs to a portal is looked up there only, with
 * `HAR_PORTAL_TOKEN` when that is the token's portal, else with the saved login.
 * One that goes nowhere is looked up on the token's portal (CI: a portal API
 * key; Kerno at `HAR_PORTAL_URL`, default the hosted portal).
 */
export function resolveKernoProofReceiver(
  repoPath: string,
  env: NodeJS.ProcessEnv = process.env,
): KernoProofReceiver | undefined {
  const destination = enabledDestinations(env).find(
    (entry) => entry.preset === 'hq' && entry.proofs && destinationAcceptsRepository(entry, { repoPath }, 'proofs'),
  );
  if (!destination) {
    const token = env.HAR_PORTAL_TOKEN?.trim();
    const baseUrl = token ? defaultHqIngestBaseUrl(env) : undefined;
    return baseUrl ? { baseUrl, headers: { Authorization: `Bearer ${token}` } } : undefined;
  }
  const baseUrl = destinationIngestBaseUrl(destination);
  if (!baseUrl) return undefined;
  const headers = resolveDestinationHeaders(destination, env);
  if (headers) return { baseUrl, headers };
  const unavailable = envTokenElsewhere(env, destination);
  return unavailable ? { baseUrl, headers: {}, unavailable } : undefined;
}

export function kernoProofSource(input: {
  receiver: KernoProofReceiver;
  target: { commit: string; tree: string };
  fetchImpl?: typeof fetch;
}): ProofSource {
  const { receiver, target } = input;
  const fetchImpl = input.fetchImpl ?? fetch;
  let held: FactoryAttestationEntry[] = [];
  return {
    name: 'kerno',
    remote: true,
    held: () => held,
    attestations: () => [],
    async refresh(timeoutMs) {
      const base = { source: 'kerno' } as const;
      if (receiver.unavailable) return { ...base, status: 'unavailable', detail: receiver.unavailable };
      if (timeoutMs <= 0) return { ...base, status: 'failed', detail: 'no time left' };
      const body: IngestV2ProofsLookupRequest = { shas: [target.commit], trees: [target.tree] };
      try {
        const response = await fetchImpl(ingestUrl(receiver.baseUrl, INGEST_V2_PATHS.proofsLookup), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...receiver.headers },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(Math.min(timeoutMs, LOOKUP_TIMEOUT_MS)),
        });
        if (response.status === 401 || response.status === 403) {
          return { ...base, status: 'unavailable', detail: `Kerno rejected the key (HTTP ${response.status})` };
        }
        if (response.status === 404 || response.status === 405) {
          return { ...base, status: 'unavailable', detail: 'this Kerno does not serve proofs yet' };
        }
        if (!response.ok) return { ...base, status: 'failed', detail: `Kerno answered HTTP ${response.status}` };
        const parsed = IngestV2ProofsLookupResponseSchema.safeParse(await response.json());
        if (!parsed.success) return { ...base, status: 'failed', detail: 'Kerno answered something that is not a list of proofs' };
        held = parsed.data.proofs.map((proof) => ({
          predicateType: proof.predicateType ?? '',
          digest: proof.statementDigest,
          envelope: proof.envelope,
        }));
        return { ...base, status: 'fetched' };
      } catch (err) {
        const timedOut = err instanceof Error && err.name === 'TimeoutError';
        return { ...base, status: 'failed', detail: timedOut ? 'Kerno did not answer in time' : 'Kerno could not be reached' };
      }
    },
  };
}

/** Git's own variables (set inside a hook) would point the calls back at the caller's repository. */
const SCRATCH_ENV: NodeJS.ProcessEnv = {
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_PREFIX: undefined,
  // `note add` writes a commit, and a CI runner has no git identity.
  GIT_AUTHOR_NAME: 'har',
  GIT_AUTHOR_EMAIL: 'har@localhost',
  GIT_COMMITTER_NAME: 'har',
  GIT_COMMITTER_EMAIL: 'har@localhost',
};

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string | undefined {
  const child = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000, env: { ...process.env, ...env } });
  return child.status === 0 ? child.stdout.trim() : undefined;
}

/**
 * Run `check` on a throwaway bare repository that borrows this one's objects and
 * whose factory notes are this one's (with `withNotes`) plus `entries`. The
 * verifier only reads notes, and a store's answer must never end up in the
 * user's own `refs/notes/factory`, which the next push would publish.
 *
 * `git factory note add` refuses an entry whose digest, tree or commit is wrong:
 * those are passed to `check` as `refused`, with the problem code it gave.
 */
export function withScratchNotes<T>(
  input: {
    repoPath: string;
    bin: string;
    commit: string;
    entries: readonly FactoryAttestationEntry[];
    withNotes: boolean;
    env?: NodeJS.ProcessEnv;
  },
  check: (scratch: { repoPath: string; env: NodeJS.ProcessEnv; refused: string[] }) => T,
): T {
  const env = { ...input.env, ...SCRATCH_ENV };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-proof-store-'));
  try {
    const repo = path.join(dir, 'repo.git');
    const common = path.resolve(input.repoPath, git(input.repoPath, ['rev-parse', '--git-common-dir']) ?? '.git');
    const format = git(input.repoPath, ['rev-parse', '--show-object-format']) ?? 'sha1';
    if (git(dir, ['init', '-q', '--bare', `--object-format=${format}`, repo], env) === undefined) {
      throw new Error('could not create a temporary git repository');
    }
    fs.writeFileSync(path.join(repo, 'objects', 'info', 'alternates'), `${path.join(common, 'objects')}\n`);
    const shallow = path.join(common, 'shallow');
    if (fs.existsSync(shallow)) fs.copyFileSync(shallow, path.join(repo, 'shallow'));
    if (input.withNotes) {
      const notes = git(input.repoPath, ['rev-parse', '--verify', '--quiet', 'refs/notes/factory']);
      if (notes) git(repo, ['update-ref', 'refs/notes/factory', notes], env);
    }
    const refused: string[] = [];
    input.entries.forEach((entry, index) => {
      const file = path.join(dir, `${index}.json`);
      fs.writeFileSync(file, JSON.stringify(entry));
      const added = callFactoryProof(input.bin, ['note', 'add', input.commit, '--attestation', file, '--json'], { cwd: repo, env });
      if (added.code !== 0) refused.push(firstLine(added.stderr).replace(/^git factory: /, '') || `exit ${added.code}`);
    });
    return check({ repoPath: repo, env, refused });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
