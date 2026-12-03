import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getHarPackageVersion } from '../core/package-version';
import { HarnessManifest, HarnessManifestSchema } from './schema';
import { writeFileSafe } from '../utils/file-ops';
import { isTrackedPath, mainWorktreePath } from '../utils/git-checkout';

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
  'AGENTS.md.proposed',
  'AGENTS.md.proposed.meta.json',
  'AGENT.md.proposed',
  'AGENT.md.proposed.meta.json',
  'ADAPT-PROMPT.md',
  'MIGRATE-PROMPT.md',
]);

/**
 * The checkout whose `.har/` serves `repoPath`. Normally `repoPath` itself.
 * When the main checkout's `.har/` is not in git (untracked or ignored), git
 * leaves it out of every linked worktree, so a HAR slot has none: there the
 * harness — config and the records written while working — is the main
 * checkout's, the same rule `.har/local/` follows (`personalHarRoot`).
 *
 * A committed harness never falls back: a worktree with its own manifest uses
 * it, and one without (a branch that predates the harness commit) has no
 * harness, so nothing writes into main's tracked `.har/`.
 */
export function harnessHome(repoPath: string): string {
  if (fs.existsSync(path.join(repoPath, DEFAULT_HAR_DIR, 'manifest.json'))) return repoPath;
  const resolved = path.resolve(repoPath);
  const main = mainWorktreePath(resolved);
  if (
    main !== resolved &&
    fs.existsSync(path.join(main, DEFAULT_HAR_DIR, 'manifest.json')) &&
    !isTrackedPath(main, `${DEFAULT_HAR_DIR}/manifest.json`)
  ) {
    return main;
  }
  return repoPath;
}

export function getHarnessDir(repoPath: string): string {
  return path.join(harnessHome(repoPath), DEFAULT_HAR_DIR);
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

export function resolveHarnessRoot(inputPath: string): string {
  let current = path.resolve(inputPath);
  const { root } = path.parse(current);

  for (;;) {
    // getManifestPath follows harnessHome: a slot of an uncommitted harness
    // resolves to the slot (its checkout), with `.har/` read from main.
    if (fs.existsSync(getManifestPath(current))) {
      return current;
    }
    if (current === root) break;
    current = path.dirname(current);
  }

  return path.resolve(inputPath);
}
