import * as fs from 'fs';
import * as path from 'path';
import { getHarnessDir } from './manifest';
import { readLineLedger, writeLineLedger } from './line-ledger';
import { lineAdaptationPromptFile } from './line-prompt';
import { HAR_LOCAL_DIR, personalHarRoot, scopeRoot, type LineScope } from './line-scope';
import { installedLineScopes, lineDirRel, lineProgramPathRel } from './lines';
import { getStageRegistryPath, readCommittedStageRegistry } from './stages';
import { findPhantomVerificationStageIds } from './verification';
import {
  addVerifyLineStages,
  hasVerificationStagesList,
  readVerifyLineProgram,
  VERIFY_FULL_STATION,
  VERIFY_LINE_ID,
  VERIFY_QUICK_STATION,
  writeVerifyLine,
} from './verify-line';

/**
 * Moving to the verify line (BE-3859): a repo that still lists `verificationStages` in
 * `.har/stages.json` moves to the `verify` pipeline. The list becomes the line's
 * gate in the same order — tier `quick` stages from `quick`, the rest from
 * `full` — the line is required at `full`, and the list is removed. Exactly
 * the listed stages: nothing is added, so a full verify recorded before the
 * upgrade still stands for `verify@full` (see `checkRequiredLines`).
 * `commitGate` and installed hooks are untouched.
 */
export interface VerifyLineMigration {
  /** The list was converted to the `verify` pipeline. */
  migrated: boolean;
  /** Stage ids the line's gate got, in order. */
  stageIds: string[];
  /** A line that was already called `verify`, renamed out of the way. */
  renamed: Array<{ from: string; to: string; scope: LineScope }>;
  /**
   * Set when the repo already had HAR's own `verify` pipeline next to the list (a
   * list written back by hand or by an older HAR): the listed stages the line's
   * gate did not have yet, added to it. The line is kept, never renamed.
   */
  addedToVerifyLine?: string[];
  /**
   * Listed ids that resolve to no registered runnable stage. The repo is left
   * on its list until they are fixed: dropping them would quietly weaken the
   * gate, and the line could not run them either.
   */
  unknownStageIds: string[];
}

const RENAMED_VERIFY_LINE_ID = 'verify-team';

/** First free id for a line renamed away from `verify`: verify-team, verify-team-2, … */
function freeRenameId(repoPath: string): string {
  for (let n = 1; ; n++) {
    const id = n === 1 ? RENAMED_VERIFY_LINE_ID : `${RENAMED_VERIFY_LINE_ID}-${n}`;
    if (installedLineScopes(repoPath, id).length === 0) return id;
  }
}

function rewriteJson(file: string, update: (value: Record<string, unknown>) => void): void {
  if (!fs.existsSync(file)) return;
  const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  update(value);
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Rename an installed line: its directory, the id in line.json and
 * line.manifest.json, its adaptation prompt, and its ledger entry (which
 * carries `required`, so the required-lines list follows the rename).
 */
export function renameInstalledLine(repoPath: string, from: string, to: string, scope: LineScope): void {
  const root = scopeRoot(repoPath, scope);
  const fromDir = path.join(root, lineDirRel(from, scope));
  const toDir = path.join(root, lineDirRel(to, scope));
  if (fs.existsSync(toDir)) throw new Error(`Cannot rename pipeline "${from}" to "${to}": ${toDir} exists`);
  if (fs.existsSync(fromDir)) {
    fs.renameSync(fromDir, toDir);
    rewriteJson(path.join(toDir, 'line.json'), (program) => {
      program.id = to;
    });
    rewriteJson(path.join(toDir, 'line.manifest.json'), (manifest) => {
      manifest.id = to;
      if (typeof manifest.docsPath === 'string') {
        manifest.docsPath = manifest.docsPath.replace(`/lines/${from}/`, `/lines/${to}/`);
      }
    });
  }

  const promptDir =
    scope === 'personal' ? path.join(getHarnessDir(personalHarRoot(repoPath)), HAR_LOCAL_DIR) : getHarnessDir(repoPath);
  const fromPrompt = path.join(promptDir, lineAdaptationPromptFile(from));
  if (fs.existsSync(fromPrompt)) fs.renameSync(fromPrompt, path.join(promptDir, lineAdaptationPromptFile(to)));

  const ledger = readLineLedger(repoPath, scope);
  if (ledger) {
    writeLineLedger(
      repoPath,
      {
        ...ledger,
        lines: ledger.lines.map((entry) =>
          entry.id === from
            ? {
                ...entry,
                id: to,
                programPath: lineProgramPathRel(to, scope),
                // A local line's spec is its id: keep it pointing at the renamed line.
                spec: entry.source === 'local' && entry.spec === from ? to : entry.spec,
              }
            : entry,
        ),
      },
      scope,
    );
  }
}

/** Remove `verificationStages` from `.har/stages.json`, leaving the rest of the file as written. */
function removeVerificationStagesList(repoPath: string): void {
  const registryPath = getStageRegistryPath(repoPath);
  const raw = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as Record<string, unknown>;
  delete raw.verificationStages;
  fs.writeFileSync(registryPath, `${JSON.stringify(raw, null, 2)}\n`);
}

/**
 * Whether the team `verify` pipeline is the one HAR writes (writeVerifyLine): its
 * stations are exactly `quick` then `full`. A line a team named `verify` before
 * HAR had one has stations of its own, and is renamed out of the way.
 */
function isHarVerifyLine(repoPath: string): boolean {
  if (!installedLineScopes(repoPath, VERIFY_LINE_ID).includes('team')) return false;
  const stations = readVerifyLineProgram(repoPath)?.stations.map((station) => station.id);
  return stations?.length === 2 && stations[0] === VERIFY_QUICK_STATION && stations[1] === VERIFY_FULL_STATION;
}

/**
 * Convert `verificationStages` to the required `verify` pipeline. Does nothing
 * when the repo has no list (running it twice changes nothing the second
 * time) or when the list names an unknown stage (reported, list kept).
 */
export function migrateVerificationStagesToVerifyLine(repoPath: string): VerifyLineMigration {
  const result: VerifyLineMigration = { migrated: false, stageIds: [], renamed: [], unknownStageIds: [] };
  const registry = readCommittedStageRegistry(repoPath);
  if (!hasVerificationStagesList(registry)) return result;

  const unknown = findPhantomVerificationStageIds(registry);
  if (unknown.length > 0) return { ...result, unknownStageIds: [...new Set(unknown)] };

  const stageIds = [...new Set(registry.verificationStages ?? [])];
  const quick = (id: string) => registry.stages.find((stage) => stage.id === id)?.tier === 'quick';

  // HAR's own verify line already there: the list came back (an agent following
  // old docs, an older HAR's add-plugin). Add its stages to the line, then drop
  // the list; in that order, so an interrupted run finds the list again and
  // adding is idempotent. The line is the repo's verify: never rename it.
  if (isHarVerifyLine(repoPath)) {
    const before = new Set(readVerifyLineProgram(repoPath)?.gate.stages.map((stage) => stage.id));
    addVerifyLineStages(
      repoPath,
      stageIds.map((id) => ({ id, tier: quick(id) ? 'quick' : 'full' })),
    );
    removeVerificationStagesList(repoPath);
    return { ...result, migrated: true, stageIds, addedToVerifyLine: stageIds.filter((id) => !before.has(id)) };
  }

  for (const scope of installedLineScopes(repoPath, VERIFY_LINE_ID)) {
    const to = freeRenameId(repoPath);
    renameInstalledLine(repoPath, VERIFY_LINE_ID, to, scope);
    result.renamed.push({ from: VERIFY_LINE_ID, to, scope });
  }

  // Remove the list before writing the line: if the write is interrupted, the
  // next maintain finds no list and creates the line (ensureVerifyLine) rather
  // than taking HAR's own half-written line for a user's and renaming it.
  // Only the key leaves the file as written, so the upgrade's diff is that one
  // key (writeStageRegistry would also add schema defaults and reorder).
  removeVerificationStagesList(repoPath);

  writeVerifyLine(
    repoPath,
    stageIds.map((id) => ({
      id,
      fromStation: quick(id) ? VERIFY_QUICK_STATION : VERIFY_FULL_STATION,
      tier: quick(id) ? 'quick' : 'full',
    })),
  );
  return { ...result, migrated: true, stageIds };
}

/** Messages maintain prints for a migration result (none when nothing happened). */
export function describeVerifyLineMigration(
  migration: VerifyLineMigration,
): Array<{ level: 'info' | 'warn'; text: string }> {
  const lines: Array<{ level: 'info' | 'warn'; text: string }> = [];
  if (migration.unknownStageIds.length > 0) {
    lines.push({
      level: 'warn',
      text:
        `verificationStages was not moved to the verify pipeline: ${migration.unknownStageIds.join(', ')} ` +
        'resolve to no registered runnable stage. Register or remove them in .har/stages.json, then run har env maintain again.',
    });
  }
  for (const rename of migration.renamed) {
    lines.push({
      level: 'warn',
      text:
        `Renamed the existing ${rename.scope} pipeline "${rename.from}" to "${rename.to}" to make room for the verify line. ` +
        `Scripts and CI that run \`--pipeline ${rename.from}\` for it must now use \`--pipeline ${rename.to}\`.`,
    });
  }
  if (migration.migrated && migration.addedToVerifyLine) {
    const added = migration.addedToVerifyLine;
    lines.push({
      level: 'info',
      text:
        `stages.json listed verificationStages next to the verify pipeline: ` +
        (added.length > 0 ? `added ${added.join(', ')} to the verify pipeline's gate, ` : 'the verify pipeline already had them all, ') +
        'and removed the list (a list overrides the pipeline). Commit the .har/ changes.',
    });
  } else if (migration.migrated) {
    lines.push({
      level: 'info',
      text:
        `Moved verificationStages to the verify pipeline (.har/lines/verify/), required at full: ${migration.stageIds.join(', ') || '(no stages)'}. ` +
        'Commit the .har/ changes.',
    });
  }
  return lines;
}
