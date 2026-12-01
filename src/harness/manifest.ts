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
import { mainWorktreePath } from '../utils/git-checkout';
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

export function writeManifest(repoPath: string, manifest: HarnessManifest): void {
  const stamped: HarnessManifest = {
    ...manifest,
    cliVersion: getHarPackageVersion(),
  };
  const manifestPath = getManifestPath(repoPath);
  writeFileSafe(manifestPath, JSON.stringify(stamped, null, 2) + '\n');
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
 * Its state does not live there: launch writes the slot registry in the main
 * checkout, and status, complete and the commit gate read it from there. So a
 * path inside a worktree that HAR created for a slot resolves to the same
 * harness path in the main checkout (#558, #331) — `<worktree>/control/.har`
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

/** The main checkout's harness that owns a HAR session worktree, and the slot it belongs to. */
export interface SessionWorktreeOwner {
  /** Same harness path in the main checkout — where the slot's state lives. */
  harnessRoot: string;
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

/**
 * When `inputPath` is inside a worktree HAR created for a slot (a `worktree`
 * mode entry in the main checkout's slot registry), that main-checkout harness
 * and the slot id; undefined otherwise. Filesystem only — no `git` process —
 * and a no-op outside linked worktrees, so it is cheap on every resolve.
 */
export function findSessionWorktreeOwner(inputPath: string): SessionWorktreeOwner | undefined {
  const local = path.resolve(inputPath);
  const main = mainWorktreePath(local);
  if (main === local) return undefined;
  if (!fs.existsSync(getManifestPath(main))) return undefined;

  const slotsDir = path.join(getHarnessDir(main), 'slots');
  let files: string[];
  try {
    files = fs.readdirSync(slotsDir).filter((name) => /^agent-\d+\.json$/.test(name));
  } catch {
    return undefined;
  }

  const target = realpathOrResolved(local);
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
      if (dir && isInsideDir(target, realpathOrResolved(dir))) {
        return { harnessRoot: main, agentId: entry.agentId };
      }
    }
  }
  return undefined;
}
