import * as fs from 'fs';
import * as path from 'path';
import type { HarnessProfile } from './generator';
import { readHarnessEnv } from './env';
import {
  HARNESS_GITIGNORE_FILE,
  harnessFileForTemplate,
  isExpectedHarnessOnlyFile,
  templateFileForHarness,
} from './gitignore-template';
import {
  computeFileChecksum,
  findSessionWorktreeOwner,
  getHarnessDir,
  readManifest,
} from './manifest';
import { detectAgentSlotEnvMismatch } from './stages';
import { composeProfileTemplateMap, readComposedTemplateContent } from './profiles';
import { substituteTemplateTokens } from './template-tokens';
import { writeFileSafe } from '../utils/file-ops';
import { threeWayMerge } from '../utils/merge-file';

/**
 * `.har/.base/` holds the rendered stock templates recorded at init/finalize —
 * the content `templateChecksums` describes. Maintain merges old-stock →
 * new-stock onto the repo's file instead of diffing the repo against stock.
 * Keyed by template path (`gitignore.template`, never a live `.gitignore`).
 * Gitignored (local to the machine that finalized; a clone without it falls
 * back to the two-way diff); outside `fileChecksums` and drift's extra scan.
 */
export const TEMPLATE_BASE_DIR = '.base';

const CLI_EXPECTED_ABSENT = new Set([
  'ecosystem.agent.template.cjs',
  'env.template',
  'attach.sh',
]);

export type DriftFileStatus =
  | 'unchanged'
  | 'user-adapted'
  | 'upstream-updated'
  /** Upstream delta merges cleanly onto the installed file; maintain applies it. */
  | 'merged'
  | 'conflict';

/** Per-file cross product of the two drift signals (#237). */
export interface DriftFileEntry {
  file: string;
  status: DriftFileStatus;
  /** Signal 1 — installed file differs from fileChecksums recorded at last finalize. */
  userEdited: boolean;
  /**
   * Signal 2 — bundled template differs from templateChecksums recorded at last
   * finalize. `null` = no template baseline in the manifest (pre-#237 finalize);
   * upstream updates cannot be detected until the next `maintain --finalize`.
   */
  upstreamUpdated: boolean | null;
  /**
   * The installed file is not the bundled template, whatever the baselines say:
   * a finalized adaptation is `unchanged` yet still differs (#588).
   */
  differsFromTemplate: boolean;
  /**
   * Upstream moved but no stored base (`.har/.base/`) matches the recorded
   * template checksum (finalized by an older HAR): status is the legacy
   * two-way comparison. The next finalize records the base.
   */
  noMergeBase?: boolean;
}

export interface HarnessDriftResult {
  /** Two-signal detail for every template-tracked file present in .har/. */
  files: DriftFileEntry[];
  missing: string[];
  /** User edited since last finalize; template unchanged. Informational, not an action. */
  userAdapted: string[];
  /** Template updated since last finalize; user did not touch the file. */
  upstreamUpdated: string[];
  /** Upstream delta merges cleanly onto the installed file (3-way, via `.har/.base/`). */
  merged: string[];
  /** Both signals fired — needs a real merge. */
  conflict: string[];
  /** Upstream-affected files compared two-way: no stored template base. */
  noMergeBase: string[];
  extra: string[];
  unchanged: string[];
  /**
   * User-owned files never compared to upstream templates: on an ejected
   * harness (#239), the vendored runtime belongs to the user and reports no
   * drift. Lifecycle wrappers are not generated (#314).
   */
  ownedByUser: string[];
  /** Port-allocation knobs from harness.env that the bundled template expects. */
  missingPortVars: string[];
  /** stages.json agentSlots disagree with HARNESS_AGENT_SLOT_* in harness.env. */
  agentSlotMismatch: {
    stages: { min: number; max: number };
    env: { min: number; max: number };
  } | null;
}

const APP_PORT_VARS = [
  'HARNESS_FE_BASE_PORT',
  'HARNESS_API_BASE_PORT',
  'HARNESS_PORT_STEP',
] as const;

/** Lanes each compose service needs in HARNESS_INFRA_PORT_LANES (1.0 contract). */
const INFRA_PORT_LANES_BY_SERVICE: Record<string, readonly string[]> = {
  db: ['db'],
  minio: ['minio', 'minio-console'],
  mailpit: ['mailpit-web', 'mailpit-smtp'],
  'headless-browser': ['browser'],
};

const INFRA_PORT_VARS_BY_SERVICE: Record<string, readonly string[]> = {
  db: [
    'HARNESS_DB_PORT_DEFAULT',
    'HARNESS_DB_PORT_SCAN_START',
    'HARNESS_DB_PORT_SCAN_END',
  ],
  minio: [
    'HARNESS_MINIO_PORT_DEFAULT',
    'HARNESS_MINIO_PORT_SCAN_START',
    'HARNESS_MINIO_PORT_SCAN_END',
    'HARNESS_MINIO_CONSOLE_PORT_DEFAULT',
    'HARNESS_MINIO_CONSOLE_PORT_SCAN_START',
    'HARNESS_MINIO_CONSOLE_PORT_SCAN_END',
  ],
  mailpit: [
    'HARNESS_MAILPIT_WEB_PORT_DEFAULT',
    'HARNESS_MAILPIT_WEB_PORT_SCAN_START',
    'HARNESS_MAILPIT_WEB_PORT_SCAN_END',
    'HARNESS_MAILPIT_SMTP_PORT_DEFAULT',
    'HARNESS_MAILPIT_SMTP_PORT_SCAN_START',
    'HARNESS_MAILPIT_SMTP_PORT_SCAN_END',
  ],
  'headless-browser': [
    'HARNESS_BROWSER_PORT_DEFAULT',
    'HARNESS_BROWSER_PORT_SCAN_START',
    'HARNESS_BROWSER_PORT_SCAN_END',
  ],
};

/** Returns harness.env export names missing for the profile and enabled infra services. */
export function missingPortDocumentationVars(
  profile: HarnessProfile,
  env: Record<string, string>,
): string[] {
  const missing: string[] = [];

  if (profile === 'default') {
    for (const key of APP_PORT_VARS) {
      if (!(key in env)) missing.push(key);
    }
  }

  if (profile === 'cli' && !('HARNESS_PORT_STEP' in env)) {
    missing.push('HARNESS_PORT_STEP');
  }

  const services = (env.HARNESS_INFRA_SERVICES ?? '').trim().split(/\s+/).filter(Boolean);
  const declaredLanes = new Set(
    (env.HARNESS_INFRA_PORT_LANES ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((entry) => entry.split('=')[0]),
  );
  for (const service of services) {
    const lanes = INFRA_PORT_LANES_BY_SERVICE[service];
    if (lanes && lanes.every((lane) => declaredLanes.has(lane))) continue;
    const vars = INFRA_PORT_VARS_BY_SERVICE[service];
    if (!vars) continue;
    if (vars.some((key) => !(key in env))) {
      // Neither a lane declaration nor the legacy triplets — report the lane
      // entries the 1.0 contract expects in HARNESS_INFRA_PORT_LANES.
      missing.push(...(lanes ?? []).map((lane) => `HARNESS_INFRA_PORT_LANES:${lane}`));
    }
  }

  return [...new Set(missing)];
}

const substituteProjectName = substituteTemplateTokens;

/**
 * The checkout a harness was generated in: the launching checkout when
 * `repoPath` is a HAR slot's worktree, else `repoPath`. A slot's worktree has
 * another directory name (`main-aa71-har-agent-1-…`) and no `.har/.base/`
 * (ignored), so drift read from it would report every templated file as
 * changed upstream, with no base to merge from.
 */
function generatedCheckout(resolvedRepoPath: string): string {
  return findSessionWorktreeOwner(resolvedRepoPath)?.harnessRoot ?? resolvedRepoPath;
}

function projectNameFor(resolvedRepoPath: string): string {
  return path.basename(generatedCheckout(resolvedRepoPath)).toLowerCase().replace(/[^a-z0-9]/g, '_');
}

interface RenderedTemplate {
  templateFile: string;
  harnessFile: string;
  content: string;
}

/**
 * Composed bundled templates with generation-time tokens rendered
 * (__PROJECT_NAME__, __HAR_VERSION__) for every file — what the generator
 * writes, so recorded baselines, drift and the maintain bundle all agree.
 */
function renderTemplates(repoPath: string, profile: HarnessProfile): RenderedTemplate[] {
  const projectName = projectNameFor(path.resolve(repoPath));
  return [...composeProfileTemplateMap(profile)].map(([templateFile, entry]) => ({
    templateFile,
    harnessFile: harnessFileForTemplate(templateFile),
    content: substituteProjectName(readComposedTemplateContent(entry), projectName),
  }));
}

/** Rendered bundled template for an installed `.har/` file name. */
export function readRenderedTemplate(
  repoPath: string,
  profile: HarnessProfile,
  harnessFile: string,
): string {
  const found = renderTemplates(repoPath, profile).find((t) => t.harnessFile === harnessFile);
  if (!found) {
    throw new Error(`Template file not found in composed ${profile} profile: ${harnessFile}`);
  }
  return found.content;
}

/**
 * Checksums of the composed bundled templates, keyed by installed file name
 * (same key space as manifest fileChecksums). Recorded into the manifest at
 * init/finalize as the baseline for the upstream-updated signal.
 */
export function computeTemplateChecksums(
  repoPath: string,
  profile: HarnessProfile,
): Record<string, string> {
  const checksums: Record<string, string> = {};
  for (const t of renderTemplates(repoPath, profile)) {
    checksums[t.harnessFile] = computeFileChecksum(t.content);
  }
  return checksums;
}

/**
 * Record the upstream baseline: write the rendered stock templates to
 * `.har/.base/` and return their checksums for `manifest.templateChecksums`.
 */
export function recordTemplateBaseline(
  repoPath: string,
  profile: HarnessProfile,
): Record<string, string> {
  const baseDir = path.join(getHarnessDir(path.resolve(repoPath)), TEMPLATE_BASE_DIR);
  fs.rmSync(baseDir, { recursive: true, force: true });
  const checksums: Record<string, string> = {};
  for (const t of renderTemplates(repoPath, profile)) {
    writeFileSafe(path.join(baseDir, t.templateFile), t.content);
    checksums[t.harnessFile] = computeFileChecksum(t.content);
  }
  return checksums;
}

/** Keep the first copy of every non-blank line; collapse the blank runs left behind. */
function dedupeLines(content: string): string {
  const seen = new Set<string>();
  const kept = content.split('\n').filter((line) => {
    if (line.trim() === '') return true;
    if (seen.has(line)) return false;
    seen.add(line);
    return true;
  });
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '\n');
}

/**
 * Merge the upstream delta (base → template) onto the installed file. An
 * ignore file is a set of lines: overlapping additions (the repo's own entries
 * and upstream's, both appended at the end) keep both sides, each line once.
 */
function mergeTemplateUpdate(harnessFile: string, installed: string, base: string, template: string) {
  if (harnessFile !== HARNESS_GITIGNORE_FILE) return threeWayMerge(installed, base, template);
  const merged = threeWayMerge(installed, base, template, { union: true });
  return merged && { conflict: false, content: dedupeLines(merged.content) };
}

/** Stored stock template for `harnessFile`, only when it is the one `recordedChecksum` describes. */
export function readTemplateBase(
  repoPath: string,
  harnessFile: string,
  recordedChecksum: string | undefined,
): string | null {
  if (recordedChecksum === undefined) return null;
  // The checkout's own base, else (a slot's worktree has none) the launching checkout's.
  const resolved = path.resolve(repoPath);
  for (const root of new Set([resolved, generatedCheckout(resolved)])) {
    const basePath = path.join(getHarnessDir(root), TEMPLATE_BASE_DIR, templateFileForHarness(harnessFile));
    if (!fs.existsSync(basePath)) continue;
    const content = fs.readFileSync(basePath, 'utf8');
    if (computeFileChecksum(content) === recordedChecksum) return content;
  }
  return null;
}

/**
 * Write every clean upstream merge (`merged` drift) into `.har/`. Returns the
 * files written. Baselines move only at the next finalize.
 */
export function applyTemplateMerges(repoPath: string, drift: HarnessDriftResult): string[] {
  if (drift.merged.length === 0) return [];
  const resolved = path.resolve(repoPath);
  const manifest = readManifest(resolved);
  const profile: HarnessProfile = manifest?.profile ?? 'default';
  const templates = new Map(renderTemplates(resolved, profile).map((t) => [t.harnessFile, t.content]));
  const applied: string[] = [];
  for (const file of drift.merged) {
    const harnessPath = path.join(getHarnessDir(resolved), file);
    const base = readTemplateBase(resolved, file, manifest?.templateChecksums?.[file]);
    const template = templates.get(file);
    if (base === null || template === undefined) continue;
    const merge = mergeTemplateUpdate(file, fs.readFileSync(harnessPath, 'utf8'), base, template);
    if (!merge || merge.conflict) continue;
    fs.writeFileSync(harnessPath, merge.content);
    applied.push(file);
  }
  return applied;
}

export function compareHarnessToTemplate(repoPath: string): HarnessDriftResult {
  const resolved = path.resolve(repoPath);
  const manifest = readManifest(resolved);
  const profile: HarnessProfile = manifest?.profile ?? 'default';
  const harnessDir = getHarnessDir(resolved);
  // Composed bundle set (shared kernel → runtime bundle → overlay), including
  // subdirectory entries (stages/…) — drift recurses into .har/stages/ (#237).
  const rendered = new Map(renderTemplates(resolved, profile).map((t) => [t.templateFile, t.content]));
  const templateFiles = [...rendered.keys()].sort();
  const fileBaseline = manifest?.fileChecksums;
  const templateBaseline = manifest?.templateChecksums;

  const files: DriftFileEntry[] = [];
  const missing: string[] = [];
  const userAdapted: string[] = [];
  const upstreamUpdated: string[] = [];
  const merged: string[] = [];
  const conflict: string[] = [];
  const noMergeBase: string[] = [];
  const extra: string[] = [];
  const unchanged: string[] = [];
  const ownedByUser: string[] = [];
  // Ejected harness (#239 / #314): the vendored runtime is user-owned.
  // Lifecycle wrappers are not generated, so they are never in the template map.
  const ejected = manifest?.ejected === true;
  const userOwnedFiles = new Set<string>(ejected ? ['runtime/har.cjs', 'runtime/README.md'] : []);

  for (const file of templateFiles) {
    const harnessFile = harnessFileForTemplate(file);
    const harnessPath = path.join(harnessDir, harnessFile);
    if (userOwnedFiles.has(harnessFile) && fs.existsSync(harnessPath)) {
      ownedByUser.push(harnessFile);
      continue;
    }
    const templateContent = rendered.get(file)!;

    if (!fs.existsSync(harnessPath)) {
      missing.push(harnessFile);
      continue;
    }

    const installed = fs.readFileSync(harnessPath, 'utf8');
    const installedChecksum = computeFileChecksum(installed);
    const templateChecksum = computeFileChecksum(templateContent);
    const recordedFile = fileBaseline?.[harnessFile];
    const recordedTemplate = templateBaseline?.[harnessFile];

    // Signal 1 — user-edited since last finalize. Without a recorded file
    // checksum (no finalize yet), any divergence from the template counts.
    const userEdited =
      recordedFile !== undefined
        ? installedChecksum !== recordedFile
        : installedChecksum !== templateChecksum;

    // Signal 2 — upstream template moved since last finalize. Without a
    // recorded template baseline (pre-#237 manifest) upstream updates are
    // undetectable: report `null`, never guess — a finalize-blessed adaptation
    // must not resurface as drift noise.
    const upstream: boolean | null =
      recordedTemplate !== undefined ? templateChecksum !== recordedTemplate : null;

    let status: DriftFileStatus =
      userEdited && upstream
        ? 'conflict'
        : userEdited
          ? 'user-adapted'
          : upstream
            ? 'upstream-updated'
            : 'unchanged';

    // Three-way: merge only the upstream delta (stored base → new template)
    // onto the installed file, so a customized file is not a conflict whose
    // diff is the whole customization. Without a stored base: legacy two-way.
    let missingBase = false;
    if (upstream) {
      const base = readTemplateBase(resolved, harnessFile, recordedTemplate);
      const merge =
        base === null ? null : mergeTemplateUpdate(harnessFile, installed, base, templateContent);
      if (!merge) {
        missingBase = true;
      } else if (merge.conflict) {
        status = 'conflict';
      } else if (merge.content !== installed) {
        status = 'merged';
      } else {
        // The delta is already in the file — nothing to apply.
        status = userEdited ? 'user-adapted' : 'unchanged';
      }
    }

    files.push({
      file: harnessFile,
      status,
      userEdited,
      upstreamUpdated: upstream,
      differsFromTemplate: installedChecksum !== templateChecksum,
      ...(missingBase ? { noMergeBase: true } : {}),
    });
    if (missingBase) noMergeBase.push(harnessFile);
    if (status === 'unchanged') unchanged.push(harnessFile);
    else if (status === 'user-adapted') userAdapted.push(harnessFile);
    else if (status === 'upstream-updated') upstreamUpdated.push(harnessFile);
    else if (status === 'merged') merged.push(harnessFile);
    else conflict.push(harnessFile);
  }

  if (fs.existsSync(harnessDir)) {
    for (const file of fs.readdirSync(harnessDir)) {
      const full = path.join(harnessDir, file);
      // Directories are skipped, which also keeps `.har/hooks/` (#238) out of
      // drift entirely: hooks are user-owned, never compared to templates.
      if (!fs.statSync(full).isFile()) continue;
      if (
        file === 'manifest.json' ||
        // Installed-bundle ledgers: HAR-managed, never template files.
        file === 'plugins.json' ||
        file === 'lines.json' ||
        file.startsWith('ADAPT-PROMPT') ||
        file.startsWith('MIGRATE-PROMPT')
      ) {
        continue;
      }
      if (profile === 'cli' && CLI_EXPECTED_ABSENT.has(file)) {
        extra.push(file);
      } else if (isExpectedHarnessOnlyFile(file, templateFiles)) {
        continue;
      } else if (
        !templateFiles.includes(file) &&
        !templateFiles.includes(templateFileForHarness(file))
      ) {
        extra.push(file);
      }
    }
  }

  const harnessEnv = readHarnessEnv(resolved);
  const missingPortVars = missingPortDocumentationVars(profile, harnessEnv);
  const agentSlotMismatch = detectAgentSlotEnvMismatch(resolved);

  return {
    files,
    missing,
    userAdapted,
    upstreamUpdated,
    merged,
    conflict,
    noMergeBase,
    extra,
    unchanged,
    ownedByUser,
    missingPortVars,
    agentSlotMismatch,
  };
}
