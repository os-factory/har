import * as fs from 'fs';
import * as path from 'path';
import { scaffoldHarnessBoilerplate, finalizeHarness, ScaffoldOptions } from '../harness/generator';
import { retireLifecycleShims } from '../harness/lifecycle-shims';
import { ensureHarLocalIgnored } from '../harness/line-scope';
import { finalizeAgentsMdInstructionFiles } from '../harness/agent-md';
import { validateHarness, smokeTestHarness, ValidationResult } from '../harness/validator';
import { applyTemplateMerges, compareHarnessToTemplate, HarnessDriftResult } from '../harness/drift';
import {
  buildMaintainBundle,
  MaintainBundleResult,
  removeMaintainBundle,
} from '../harness/maintain-bundle';
import { readManifest, getHarnessDir, stampManifestWriter } from '../harness/manifest';
import { getHarPackageVersion } from './package-version';
import { ensureRepositoryWorkContext } from './work-context';
import { upgradeSlotWarning, type UpgradeSlotWarning } from './upgrade-slots';
import { getVerifyStageIds, hasVerificationStagesList, readVerifyLineProgram } from '../harness/verify-line';
import { getAgentSlotRange, listStages, readCommittedStageRegistry, syncAgentSlotsToHarnessEnv } from '../harness/stages';
import { ensureEcosystemVerificationStages, ensureVerifyLine } from '../harness/verification';
import { migrateVerificationStagesToVerifyLine, type VerifyLineMigration } from '../harness/verify-line-migration';
import { removeStaleRunnerCopy } from '../harness/stage-runner';
import { DoctorReport, runDoctor } from '../harness/doctor';
import {
  AppliedMigration,
  MigrationPlan,
  pendingMigrations,
  removeMigrationArtifacts,
  writeMigrationPlan,
} from '../harness/migrations';
import { buildMigrationPrompt, writeMigrationPrompt } from '../harness/migrate-prompt';
import {
  applyPlugin,
  ApplyPluginOptions,
  ApplyPluginResult,
  PluginId,
  syncBundledPluginStageReuse,
} from '../harness/plugins';
import { findNewerHarness, newerHarnessMessage } from '../harness/newer-harness';
import { harnessExists } from '../harness/parser';
import { HarUsageError } from './expected-errors';
import { HarnessManifest, HarnessStage } from '../harness/schema';

export interface InitHarnessOptions extends ScaffoldOptions {
  repoPath: string;
  verbose?: boolean;
  smoke?: boolean;
}

export interface InitHarnessResult {
  harnessDir: string;
  validation: ValidationResult;
  smoke?: ValidationResult;
}

/** What maintain says when a repo has neither a verificationStages list nor the `verify` pipeline. */
export const VERIFY_LINE_MISSING_MESSAGE =
  'This repo has no verify pipeline and no verificationStages list. To create the verify pipeline ' +
  '(required at full: commits then need it to pass, as they need verify --full now), run: har env maintain --verify-line';

export interface MaintainHarnessOptions {
  repoPath: string;
  verbose?: boolean;
  finalize?: boolean;
  summary?: string;
  /** Apply the pending mechanical migration steps (#241). */
  migrate?: boolean;
  /**
   * Create the required `verify` pipeline when the repo has neither it nor a
   * verificationStages list. Without it maintain only reports that
   * (`verifyLine: 'missing'`): a required line makes commits depend on it,
   * so it is the team's choice, not a side effect of maintain.
   */
  verifyLine?: boolean;
}

/** Pre-1.0 → 1.0 migration state surfaced by maintain (#241). */
export interface MaintainMigrationInfo {
  migrationId: string;
  to: string;
  title: string;
  /** True when `--migrate` ran the mechanical steps this invocation. */
  applied: boolean;
  plan: MigrationPlan;
  appliedResult?: AppliedMigration;
  /** Absolute path of the generated .har/MIGRATE-PROMPT.md. */
  promptPath: string;
  prompt: string;
}

export interface MaintainHarnessResult {
  validation: ValidationResult;
  drift: HarnessDriftResult;
  /** Contract validation (#232) — runs automatically on every maintain. */
  doctor: DoctorReport;
  bundle?: MaintainBundleResult;
  /** Set when the harness has (or just applied) a pending shape migration (#241). */
  migration?: MaintainMigrationInfo;
  /** Stale stock stage-runner copy maintain removed (path relative to .har/). */
  removedStaleRunner?: string;
  /** `.har/` files this run updated with a clean three-way merge of upstream template changes. */
  mergedFiles: string[];
  /** This run is the upgrade (CLI newer than the harness writer) and slots are still running. */
  upgradeSlots?: UpgradeSlotWarning;
  /**
   * The repo has neither a verificationStages list nor the `verify` pipeline:
   * `created` with the verifyLine option, else `missing` (nothing written).
   */
  verifyLine?: 'created' | 'missing';
  /** Stages of an installed bundled plugin this run marked `"reuse": false` (they read outside the files). */
  stagesMarkedNoReuse?: string[];
  /** Moving to the verify line (BE-3859): verificationStages moved to the `verify` pipeline, or why not. */
  verifyLineMigration?: VerifyLineMigration;
}

export interface ProjectDescription {
  repoPath: string;
  harnessPresent: boolean;
  manifest: HarnessManifest | null;
  scripts: string[];
  stages: HarnessStage[];
  verificationStages: string[];
  agentSlots: { min: number; max: number } | null;
  stackHints: {
    language?: string;
    packageManager?: string;
    database?: string;
  };
  harnessDrift: HarnessDriftResult | null;
}

function listHarnessScripts(repoPath: string): string[] {
  const harnessDir = getHarnessDir(repoPath);
  if (!fs.existsSync(harnessDir)) return [];

  return fs
    .readdirSync(harnessDir)
    .filter((name) => name.endsWith('.sh'))
    .sort();
}

export function describeProject(repoPath: string): ProjectDescription {
  const resolved = path.resolve(repoPath);
  const manifest = readManifest(resolved);
  const present = harnessExists(resolved);

  return {
    repoPath: resolved,
    harnessPresent: present,
    manifest,
    scripts: listHarnessScripts(resolved),
    stages: present ? listStages(resolved) : [],
    verificationStages: present ? getVerifyStageIds(resolved) : [],
    agentSlots: present ? getAgentSlotRange(resolved) : null,
    stackHints: {
      language: manifest?.stack?.language,
      packageManager: manifest?.stack?.packageManager,
      database: manifest?.stack?.database,
    },
    harnessDrift: present ? compareHarnessToTemplate(resolved) : null,
  };
}

/** The ecosystem defaults on the list a repo still has, else the `verify` pipeline. */
function ensureVerificationPlan(repoPath: string): void {
  if (hasVerificationStagesList(readCommittedStageRegistry(repoPath))) ensureEcosystemVerificationStages(repoPath);
  else ensureVerifyLine(repoPath);
}

/**
 * Stop before reading or writing a harness this version does not know. The
 * CLI and MCP call it for every operation on a repository's harness.
 */
export function assertSupportedHarness(repoPath: string): void {
  const newer = findNewerHarness(repoPath);
  if (newer) throw new HarUsageError(newerHarnessMessage(newer, getHarPackageVersion()));
}

export async function initHarness(options: InitHarnessOptions): Promise<InitHarnessResult> {
  const repoPath = path.resolve(options.repoPath);

  if (!fs.existsSync(repoPath)) {
    throw new Error(`Path not found: ${repoPath}`);
  }
  assertSupportedHarness(repoPath);

  const scaffold = scaffoldHarnessBoilerplate(repoPath, {
    force: options.force,
    profile: options.profile,
  });
  syncAgentSlotsToHarnessEnv(repoPath);
  // New repos get the `verify` pipeline (BE-3857); a scaffold that still lists
  // verificationStages gets the ecosystem defaults on that list.
  ensureVerificationPlan(repoPath);

  // ADR 0004 §2a: declare the repository in its common git dir (best-effort).
  ensureRepositoryWorkContext(repoPath);

  const validation = validateHarness(repoPath);
  let smoke: ValidationResult | undefined;
  if (options.smoke) {
    smoke = await smokeTestHarness(repoPath);
  }

  return {
    harnessDir: scaffold.harnessDir,
    validation,
    smoke,
  };
}

export async function maintainHarness(options: MaintainHarnessOptions): Promise<MaintainHarnessResult> {
  const repoPath = path.resolve(options.repoPath);
  const harnessDir = getHarnessDir(repoPath);

  if (!fs.existsSync(harnessDir)) {
    throw new Error('No .har/ found. Run "har onboard" first.');
  }
  assertSupportedHarness(repoPath);
  // Read before anything below stamps the manifest with this version.
  const upgradeSlots = upgradeSlotWarning(repoPath, readManifest(repoPath)?.cliVersion) ?? undefined;

  // Versioned migrations (#241): a pre-1.0 harness is detected on every
  // maintain. Plain maintain only plans + writes the MIGRATE prompt (compat
  // window — nothing changes); `--migrate` applies the mechanical steps with
  // backups under .har/migrate/backup/.
  let migration: MaintainMigrationInfo | undefined;
  const pending = pendingMigrations(repoPath);
  if (pending.length > 0 && !options.finalize) {
    const next = pending[0];
    if (options.migrate) {
      const applied = next.apply(repoPath);
      const prompt = buildMigrationPrompt(applied.plan, applied);
      const promptPath = writeMigrationPrompt(repoPath, prompt);
      migration = {
        migrationId: next.id,
        to: next.to,
        title: next.title,
        applied: true,
        plan: applied.plan,
        appliedResult: applied,
        promptPath,
        prompt,
      };
    } else {
      const plan = next.plan(repoPath);
      writeMigrationPlan(repoPath, plan);
      const prompt = buildMigrationPrompt(plan, null);
      const promptPath = writeMigrationPrompt(repoPath, prompt);
      migration = {
        migrationId: next.id,
        to: next.to,
        title: next.title,
        applied: false,
        plan,
        promptPath,
        prompt,
      };
    }
  }

  // #314: leftover managed/ejected lifecycle wrappers are not an entry point.
  // Safe on pre-1.0: vendored runtime bash is not managed-shim content.
  retireLifecycleShims(repoPath);

  // The verification plan is the project's: plain maintain never adds stages
  // to it. Only an explicitly applied shape migration registers the ecosystem
  // defaults the old verify.sh used to run inline. A repo that still lists
  // verificationStages moves to the `verify` pipeline (BE-3859):
  // the line runs the same stages and is required at full, as a full verify
  // already was. A repo with neither the list nor the line is told so; it
  // gets the (required) line only when asked (verifyLine). A pre-1.0 harness
  // waiting for --migrate is left as is.
  let verifyLine: MaintainHarnessResult['verifyLine'];
  let verifyLineMigration: VerifyLineMigration | undefined;
  if (migration?.applied) ensureVerificationPlan(repoPath);
  else if (pending.length === 0) {
    verifyLineMigration = migrateVerificationStagesToVerifyLine(repoPath);
    if (!hasVerificationStagesList(readCommittedStageRegistry(repoPath)) && !readVerifyLineProgram(repoPath)) {
      verifyLine = options.verifyLine && ensureVerifyLine(repoPath) ? 'created' : 'missing';
    }
  }
  // A plugin installed before its stage said `"reuse": false` gets the flag now.
  const marked = pending.length === 0 ? syncBundledPluginStageReuse(repoPath) : [];
  const stagesMarkedNoReuse = marked.length > 0 ? marked : undefined;
  // HAR runs its packaged stage runner; a stock copy an older HAR scaffolded
  // into .har/lib/ no longer runs and only goes stale (an edited one stays:
  // doctor reports it).
  const removedStaleRunner = removeStaleRunnerCopy(repoPath) ?? undefined;
  // Personal lines (.har/local/) must never be committed — older harnesses lack the rule.
  ensureHarLocalIgnored(repoPath);
  // A plain run writes manifest.json only when there is something to record:
  // a newer HAR, or a change this run made (#588). A drift check leaves no diff.
  if (readManifest(repoPath)?.cliVersion !== getHarPackageVersion() || migration?.applied || removedStaleRunner) {
    stampManifestWriter(repoPath);
  }
  let drift = compareHarnessToTemplate(repoPath);
  // Clean three-way merges of upstream template changes land in .har/ now
  // (finalize included, so its baseline never skips an unapplied delta).
  const mergedFiles = applyTemplateMerges(repoPath, drift);
  if (mergedFiles.length > 0) drift = compareHarnessToTemplate(repoPath);
  const validation = validateHarness(repoPath);

  if (options.finalize) {
    if (!validation.pass) {
      throw new Error('Cannot finalize: harness validation has errors. Fix them first.');
    }
    syncAgentSlotsToHarnessEnv(repoPath);
    finalizeAgentsMdInstructionFiles(repoPath);
    // Without --summary the recorded summary and createdAt are kept (#560).
    finalizeHarness(repoPath, options.summary);
    removeMaintainBundle(repoPath);
    // Migration artifacts (backups, plan, prompt) are kept until the harness
    // is actually on the 1.0 shape — finalize on a still-pre-1.0 harness must
    // not destroy the only copy of the vendored scripts.
    if (pendingMigrations(repoPath).length === 0) {
      removeMigrationArtifacts(repoPath);
    }
    return {
      validation,
      drift: compareHarnessToTemplate(repoPath),
      doctor: runDoctor(repoPath),
      removedStaleRunner,
      mergedFiles,
      upgradeSlots,
      verifyLine,
      stagesMarkedNoReuse,
      verifyLineMigration,
    };
  }

  const bundle = buildMaintainBundle(repoPath, validation, drift, mergedFiles);

  return {
    validation,
    drift,
    doctor: runDoctor(repoPath),
    bundle,
    migration,
    removedStaleRunner,
    mergedFiles,
    upgradeSlots,
    verifyLine,
    stagesMarkedNoReuse,
    verifyLineMigration,
  };
}

export function addPlugin(
  repoPath: string,
  pluginId: PluginId,
  options: ApplyPluginOptions = {},
): ApplyPluginResult {
  return applyPlugin(repoPath, pluginId, options);
}

/** @deprecated Use addPlugin */
export function addStageTemplate(
  repoPath: string,
  pluginId: PluginId,
  options: ApplyPluginOptions = {},
): ApplyPluginResult {
  return addPlugin(repoPath, pluginId, options);
}
