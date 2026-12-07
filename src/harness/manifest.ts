import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getHarPackageVersion } from '../core/package-version';
import {
  HarnessManifest,
  HarnessManifestSchema,
  SlotRegistryEntry,
  SlotRegistryEntrySchema,
} from './schema';
import { checkoutRoot as gitCheckoutRoot, listWorkingTrees } from '../utils/git-checkout';
import { writeFileSafe } from '../utils/file-ops';

const MANIFEST_VERSION = '1';
/**
 * Runtime-contract version of the generated harness shape (#241 / #314):
 * config surface only — no lifecycle wrappers. Stamped at init/finalize/
 * migration; the migration registry (migrations.ts) keys on it.
 */
export const HARNESS_RUNTIME_VERSION = '1.0.0';
export const DEFAULT_HAR_DIR = '.har';

const CHECKSUM_SKIP = new Set([
  'manifest.json',
  'plugins.json',
  'lines.json',
  'AGENTS.md.proposed',
  'AGENTS.md.proposed.meta.json',
  'AGENT.md.proposed',
  'AGENT.md.proposed.meta.json',
  'ADAPT-PROMPT.md',
  'MIGRATE-PROMPT.md',
]);

export function getHarnessDir(repoPath: string): string {
  return path.join(repoPath, DEFAULT_HAR_DIR);
}

export function getManifestPath(repoPath: string): string {
  return path.join(getHarnessDir(repoPath), 'manifest.json');
}

export function readManifest(repoPath: string): HarnessManifest | null {
  const manifestPath = getManifestPath(repoPath);
  if (!fs.existsSync(manifestPath)) return null;
  const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const result = HarnessManifestSchema.safeParse(raw);
  return result.success ? result.data : null;
}

/**
 * How a scaffolded manifest's adaptation summary ends until the harness is
 * adapted: `har env maintain --finalize` replaces the summary.
 */
export const SCAFFOLD_ADAPTATION_NOTE = 'adapt with your coding agent (see .har/ADAPT-PROMPT.md).';

/**
 * True while the harness is still the scaffold: no `har env maintain
 * --finalize` has recorded an adaptation in the manifest yet.
 */
export function isHarnessAwaitingAdaptation(repoPath: string): boolean {
  try {
    return readManifest(repoPath)?.adaptationSummary?.endsWith(SCAFFOLD_ADAPTATION_NOTE) ?? false;
  } catch {
    return false;
  }
}

function sortedRecord(record: Record<string, string> | undefined): Record<string, string> | undefined {
  return record && Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * Every manifest write goes through here: schema key order and sorted
 * checksum maps, so rewriting an unchanged manifest leaves no diff.
 */
export function writeManifest(repoPath: string, manifest: HarnessManifest): void {
  const raw: HarnessManifest = { ...manifest, cliVersion: getHarPackageVersion() };
  const parsed = HarnessManifestSchema.safeParse(raw);
  const stamped = parsed.success ? parsed.data : raw;
  stamped.fileChecksums = sortedRecord(stamped.fileChecksums);
  stamped.templateChecksums = sortedRecord(stamped.templateChecksums);
  const manifestPath = getManifestPath(repoPath);
  writeFileSafe(manifestPath, JSON.stringify(stamped, null, 2) + '\n');
}

/**
 * Re-record `fileChecksums` after HAR itself wrote `.har/` files (recorded
 * answers into harness.env / stages.json) so they do not read as user edits.
 * Writes nothing when the checksums already match.
 */
export function rebaselineFileChecksums(repoPath: string): void {
  const existing = readManifest(repoPath);
  if (!existing) return;
  const fileChecksums = computeHarnessChecksums(getHarnessDir(repoPath));
  if (JSON.stringify(sortedRecord(fileChecksums)) === JSON.stringify(sortedRecord(existing.fileChecksums))) {
    return;
  }
  writeManifest(repoPath, { ...existing, fileChecksums });
}

/** Record the running CLI as the harness writer without other manifest edits. */
export function stampManifestWriter(repoPath: string): void {
  const existing = readManifest(repoPath);
  if (!existing) return;
  writeManifest(repoPath, {
    ...existing,
    updatedAt: new Date().toISOString(),
  });
}

export function computeFileChecksum(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/** Subdirectories of .har/ whose files are part of the adaptation surface. */
const CHECKSUM_SUBDIRS = ['stages'];

export function computeHarnessChecksums(harnessDir: string): Record<string, string> {
  const checksums: Record<string, string> = {};
  if (!fs.existsSync(harnessDir)) return checksums;

  for (const entry of fs.readdirSync(harnessDir, { withFileTypes: true })) {
    if (!entry.isFile() || CHECKSUM_SKIP.has(entry.name)) continue;
    const full = path.join(harnessDir, entry.name);
    checksums[entry.name] = computeFileChecksum(fs.readFileSync(full, 'utf8'));
  }

  for (const subdir of CHECKSUM_SUBDIRS) {
    const dir = path.join(harnessDir, subdir);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const rel = `${subdir}/${entry.name}`;
      checksums[rel] = computeFileChecksum(fs.readFileSync(path.join(dir, entry.name), 'utf8'));
    }
  }
  return checksums;
}

export function createManifest(
  repoPath: string,
  adaptationSummary?: string,
  stack?: HarnessManifest['stack'],
  profile?: HarnessManifest['profile'],
  templateChecksums?: Record<string, string>,
): HarnessManifest {
  const now = new Date().toISOString();
  const harnessDir = getHarnessDir(repoPath);
  return {
    version: MANIFEST_VERSION,
    runtimeVersion: HARNESS_RUNTIME_VERSION,
    cliVersion: getHarPackageVersion(),
    outputDir: DEFAULT_HAR_DIR,
    createdAt: now,
    updatedAt: now,
    stack,
    adaptationSummary,
    profile,
    fileChecksums: computeHarnessChecksums(harnessDir),
    templateChecksums,
  };
}

export function updateManifest(
  existing: HarnessManifest,
  updates: Partial<
    Pick<HarnessManifest, 'adaptationSummary' | 'stack' | 'fileChecksums' | 'templateChecksums'>
  >,
): HarnessManifest {
  return {
    ...existing,
    ...updates,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * The harness root that owns `inputPath`'s **state and evidence** — run
 * records, slot registry, work units, line gates, validation mirrors.
 *
 * A HAR session worktree carries a full copy of the committed `.har/`, so the
 * nearest `.har/manifest.json` above a path inside it is the worktree's own.
 * Its state does not live there: launch writes the slot registry in the
 * checkout it ran from — the main checkout, or a linked worktree of the
 * user's own — and status, complete and the commit gate read it from there.
 * So a path inside a worktree that HAR created for a slot resolves to the same
 * harness path in that checkout (#558, #331) — `<worktree>/control/.har`
 * maps to `<main>/control/.har`. The code under test still runs in the
 * worktree: callers take the slot's `workDir` from the registry.
 *
 * Everything else resolves where it is: the main checkout, a repo without
 * worktrees, an in-place (`--no-worktree`) slot, and a worktree HAR did not
 * create (#253), which keeps its own state. Use
 * {@link resolveCheckoutHarnessRoot} for the checkout's own `.har/` (files to
 * commit on the session branch).
 */
export function resolveHarnessRoot(inputPath: string): string {
  const checkoutRoot = resolveCheckoutHarnessRoot(inputPath);
  return findSessionWorktreeOwner(checkoutRoot)?.harnessRoot ?? checkoutRoot;
}

/** Nearest directory at or above `inputPath` holding `.har/manifest.json` (`inputPath` when none). */
export function resolveCheckoutHarnessRoot(inputPath: string): string {
  let current = path.resolve(inputPath);
  const { root } = path.parse(current);

  for (;;) {
    const manifestPath = path.join(current, DEFAULT_HAR_DIR, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      return current;
    }
    if (current === root) break;
    current = path.dirname(current);
  }

  return path.resolve(inputPath);
}

/** The harness that owns a HAR session worktree's state, and the slot it belongs to. */
export interface SessionWorktreeOwner {
  /** Same harness path in the checkout that launched the slot — where the slot's state lives. */
  harnessRoot: string;
  /** Root of that checkout: the main checkout, or a linked worktree of the user's own. */
  checkout: string;
  agentId: number;
}

function realpathOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInsideDir(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Id of the `worktree`-mode slot in `harnessRoot`'s registry whose worktree contains `target`. */
function slotContaining(harnessRoot: string, target: string): number | undefined {
  const slotsDir = path.join(harnessRoot, DEFAULT_HAR_DIR, 'slots');
  let files: string[];
  try {
    files = fs.readdirSync(slotsDir).filter((name) => /^agent-\d+\.json$/.test(name));
  } catch {
    return undefined;
  }
  for (const file of files) {
    let entry: SlotRegistryEntry;
    try {
      const parsed = SlotRegistryEntrySchema.safeParse(
        JSON.parse(fs.readFileSync(path.join(slotsDir, file), 'utf8')),
      );
      if (!parsed.success) continue;
      entry = parsed.data;
    } catch {
      continue;
    }
    // Only worktrees HAR created; an externally-owned one keeps its own state (#253).
    if (entry.mode !== 'worktree') continue;
    for (const dir of [entry.worktreePath, entry.workDir]) {
      if (dir && isInsideDir(target, realpathOrResolved(dir))) return entry.agentId;
    }
  }
  return undefined;
}

/**
 * When `inputPath` is inside a worktree HAR created for a slot, the harness at
 * the same path in the checkout whose registry holds that slot (a `worktree`
 * mode entry), and the slot id; undefined otherwise.
 *
 * The launching checkout is usually the main one, but not when HAR runs from a
 * linked worktree of the user's own (`git worktree add ../feature`): the
 * slot's registry, runs and `.har/local/` are there, so every working tree of
 * the repository is a candidate. Filesystem only — no `git` process — and a
 * no-op in a main working tree, so it is cheap on every resolve.
 */
export function findSessionWorktreeOwner(inputPath: string): SessionWorktreeOwner | undefined {
  const local = path.resolve(inputPath);
  const top = gitCheckoutRoot(local);
  if (!top) return undefined;
  try {
    if (fs.statSync(path.join(top, '.git')).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const self = realpathOrResolved(top);
  const rel = path.relative(top, local);
  const target = realpathOrResolved(local);
  for (const tree of listWorkingTrees(top)) {
    if (tree === self) continue;
    const harnessRoot = path.join(tree, rel);
    if (!fs.existsSync(getManifestPath(harnessRoot))) continue;
    const agentId = slotContaining(harnessRoot, target);
    if (agentId !== undefined) return { harnessRoot, checkout: tree, agentId };
  }
  return undefined;
}

/**
 * The checkout whose `.har/` holds `checkoutDir`'s per-checkout records
 * (validations, commit bindings) and commit-gate config: `checkoutDir` itself,
 * unless it is a HAR slot with no `.har/` of its own — the harness is not
 * committed, so git left it out of the worktree — and the checkout that
 * launched it has one. Writing there keeps the slot free of a stray `.har/`
 * that would change its tree hash and end up in a commit.
 */
export function resolveRecordCheckout(checkoutDir: string): string {
  if (fs.existsSync(getHarnessDir(checkoutDir))) return checkoutDir;
  return findSessionWorktreeOwner(checkoutDir)?.checkout ?? checkoutDir;
}
