import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getArtifactsDir, getStageRegistryPath } from '../harness/stages';
import { getHarnessDir } from '../harness/manifest';
import { STAGE_LOG_STAGING_DIR, artifactsIgnored, hashFile, type StageEvidence } from './stage-evidence';

/**
 * Local copies of slot artifacts.
 *
 * Stages write reports in the slot's work dir, so two slots never share a
 * folder, but teardown deletes that dir. HAR therefore saves the files in the
 * main checkout, in one folder per save: `.har/<artifactsDir>/<id>/`, with the
 * stage folders inside. After a verify the id is the factory run id; at teardown
 * it is a new id, for files no verify saved (`run-stage`, a line gate). Ids are
 * UUIDs, so slots never write to the same folder, and stage attribution already
 * skips UUID-named folders (stage-evidence.ts).
 *
 * The newest {@link SAVED_ARTIFACTS_KEEP} saves are kept. Only folders holding
 * the {@link SAVED_ARTIFACTS_INDEX} written here are ever pruned. Saving is best
 * effort: it never fails a verify or a teardown.
 */
export const SAVED_ARTIFACTS_INDEX = '.har-saved.json';
export const SAVED_ARTIFACTS_KEEP = 50;
/** Files saved at teardown, newest first. */
const TEARDOWN_MAX_FILES = 1000;

const RUN_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface SavedFile {
  /** Relative to the slot's artifacts dir. */
  name: string;
  sha256: string;
}

interface SavedIndex {
  savedAt: string;
  workDir: string;
  files: SavedFile[];
}

export interface SavedArtifacts {
  dir: string;
  /** Files saved. */
  count: number;
  /** Files left out because of a limit or a copy error. */
  skipped: number;
}

function save(input: {
  harnessRoot: string;
  workDir: string;
  sourceRoot: string;
  artifactsDirName: string;
  id: string;
  files: SavedFile[];
}): SavedArtifacts | undefined {
  if (input.files.length === 0) return undefined;
  const root = path.join(getHarnessDir(input.harnessRoot), input.artifactsDirName);
  const dir = path.join(root, input.id);
  if (!artifactsIgnored(input.harnessRoot, path.join(dir, SAVED_ARTIFACTS_INDEX))) return undefined;
  fs.mkdirSync(dir, { recursive: true });
  const saved: SavedFile[] = [];
  for (const file of input.files) {
    // A run's own logs are already under `<id>/`: do not nest them twice.
    const relative = file.name.startsWith(`${input.id}/`) ? file.name.slice(input.id.length + 1) : file.name;
    const target = path.join(dir, ...relative.split('/'));
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(input.sourceRoot, ...file.name.split('/')), target, fs.constants.COPYFILE_FICLONE);
      saved.push(file);
    } catch {
      // One unreadable file must not lose the others.
    }
  }
  const index: SavedIndex = { savedAt: new Date().toISOString(), workDir: path.resolve(input.workDir), files: saved };
  fs.writeFileSync(path.join(dir, SAVED_ARTIFACTS_INDEX), `${JSON.stringify(index, null, 2)}\n`);
  prune(root);
  return { dir, count: saved.length, skipped: input.files.length - saved.length };
}

function readIndexes(root: string): Array<{ dir: string; index: SavedIndex }> {
  const found: Array<{ dir: string; index: SavedIndex }> = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_DIR.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    try {
      const index = JSON.parse(fs.readFileSync(path.join(dir, SAVED_ARTIFACTS_INDEX), 'utf8')) as SavedIndex;
      if (typeof index.savedAt === 'string' && Array.isArray(index.files)) found.push({ dir, index });
    } catch {
      // Not a folder saved here.
    }
  }
  return found;
}

function prune(root: string): void {
  const old = readIndexes(root)
    .sort((a, b) => b.index.savedAt.localeCompare(a.index.savedAt))
    .slice(SAVED_ARTIFACTS_KEEP);
  for (const { dir } of old) fs.rmSync(dir, { recursive: true, force: true });
}

/** Save a verify's stage logs and artifacts in the main checkout. Never throws. */
export function saveVerifyArtifacts(input: {
  harnessRoot: string;
  /** The slot's `.har/<artifactsDir>`. */
  artifactsRoot: string;
  factoryRunId: string;
  evidence: StageEvidence[] | undefined;
}): SavedArtifacts | undefined {
  try {
    const harnessDir = path.dirname(input.artifactsRoot);
    // The verify ran in the main checkout: its files are already there.
    if (!input.evidence || path.resolve(harnessDir) === path.resolve(getHarnessDir(input.harnessRoot))) return undefined;
    const files = new Map<string, SavedFile>();
    for (const stage of input.evidence) {
      for (const { name, sha256 } of stage.files) files.set(name, { name, sha256 });
    }
    return save({
      harnessRoot: input.harnessRoot,
      workDir: path.dirname(harnessDir),
      sourceRoot: input.artifactsRoot,
      artifactsDirName: path.basename(input.artifactsRoot),
      id: input.factoryRunId,
      files: [...files.values()],
    });
  } catch {
    return undefined;
  }
}

/** Save what no verify of this slot saved, before teardown deletes its work dir. Never throws. */
export function saveSlotArtifacts(input: { harnessRoot: string; workDir: string }): SavedArtifacts | undefined {
  try {
    const { harnessRoot, workDir } = input;
    if (!workDir || path.resolve(workDir) === path.resolve(harnessRoot)) return undefined;
    const artifactsDirName = fs.existsSync(getStageRegistryPath(harnessRoot)) ? getArtifactsDir(harnessRoot) : 'artifacts';
    const sourceRoot = path.join(getHarnessDir(workDir), artifactsDirName);
    const already = new Set(
      readIndexes(path.join(getHarnessDir(harnessRoot), artifactsDirName))
        .filter(({ index }) => index.workDir === path.resolve(workDir))
        .flatMap(({ index }) => index.files.map((file) => `${file.sha256} ${file.name}`)),
    );
    const found: Array<{ name: string; mtimeMs: number }> = [];
    const walk = (dir: string, prefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!prefix && (RUN_DIR.test(entry.name) || entry.name === STAGE_LOG_STAGING_DIR)) continue;
        const full = path.join(dir, entry.name);
        const name = `${prefix}${entry.name}`;
        if (entry.isDirectory()) walk(full, `${name}/`);
        else if (entry.isFile()) found.push({ name, mtimeMs: fs.statSync(full).mtimeMs });
      }
    };
    if (!fs.existsSync(sourceRoot)) return undefined;
    walk(sourceRoot, '');
    const files = found
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, TEARDOWN_MAX_FILES)
      .map(({ name }) => ({ name, sha256: hashFile(path.join(sourceRoot, ...name.split('/'))).sha256 }))
      .filter((file) => !already.has(`${file.sha256} ${file.name}`));
    const result = save({ harnessRoot, workDir, sourceRoot, artifactsDirName, id: crypto.randomUUID(), files });
    return result && { ...result, skipped: result.skipped + Math.max(0, found.length - TEARDOWN_MAX_FILES) };
  } catch {
    return undefined;
  }
}
