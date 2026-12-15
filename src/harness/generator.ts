import * as fs from 'fs';
import * as path from 'path';
import { copyDirRecursive } from '../utils/file-ops';
import { info, success } from '../utils/logging';
import { ensureRootGitignorePatterns } from '../core/gitignore';
import { HARNESS_GITIGNORE_TEMPLATE, writeHarnessGitignore } from './gitignore-template';
import { recordTemplateBaseline } from './drift';
import {
  createManifest,
  writeManifest,
  DEFAULT_HAR_DIR,
  readManifest,
  SCAFFOLD_ADAPTATION_NOTE,
  updateManifest,
  computeHarnessChecksums,
  getHarnessDir,
  HARNESS_RUNTIME_VERSION,
} from './manifest';
import { ensurePluginLedgerScaffold } from './plugin-ledger';
import {
  HarnessProfile,
  composeProfileTemplateMap,
  readProfileManifest,
  renderProfileDoc,
  resolveProfileBundleDir,
} from './profiles';
import { validateHarnessEnvSource } from './schema';
import { syncAgentSlotsToHarnessEnv } from './stages';
import { retireLifecycleShims } from './lifecycle-shims';
import { substituteTemplateTokens } from './template-tokens';

export type { HarnessProfile };
export { HARNESS_PROFILES } from './profiles';

export { DEFAULT_HAR_DIR };

export interface ScaffoldOptions {
  force?: boolean;
  profile?: HarnessProfile;
}

export interface ScaffoldResult {
  harnessDir: string;
  projectName: string;
  bundles: string[];
}

/**
 * Scaffold `.har/` by composing ordered profile bundles (later overwrites earlier).
 * Profile manifests live under `templates/profiles/<id>/profile.manifest.json`.
 */
export function scaffoldHarnessBoilerplate(
  repoPath: string,
  options: ScaffoldOptions = {},
): ScaffoldResult {
  const harnessDir = path.join(repoPath, DEFAULT_HAR_DIR);
  const projectName = path.basename(repoPath).toLowerCase().replace(/[^a-z0-9]/g, '_');
  const profile = options.profile ?? 'default';
  const profileManifest = readProfileManifest(profile);
  const bundleIds = profileManifest.bundles.map((b) => b.id);

  if (fs.existsSync(harnessDir) && !options.force) {
    throw new Error(
      '.har/ already exists. Use --force to overwrite or run "har env maintain" to update in place.',
    );
  }

  if (options.force && fs.existsSync(harnessDir)) {
    fs.rmSync(harnessDir, { recursive: true, force: true });
  }

  fs.mkdirSync(harnessDir, { recursive: true });

  // Compose ordered bundles into .har/ (later layers win on file conflict)
  for (const bundle of profileManifest.bundles) {
    const bundleDir = resolveProfileBundleDir(bundle);
    copyDirRecursive(bundleDir, harnessDir);
  }

  // Assembled docs (#236): README.md is rendered from
  // shared sections + profile blocks, not copied from a bundle.
  for (const docName of Object.keys(profileManifest.docs)) {
    fs.writeFileSync(path.join(harnessDir, docName), renderProfileDoc(profile, docName));
  }

  const gitignoreSource = composeProfileTemplateMap(profile).get(HARNESS_GITIGNORE_TEMPLATE);
  if (gitignoreSource) {
    writeHarnessGitignore(harnessDir, path.dirname(gitignoreSource.sourcePath));
  }

  syncAgentSlotsToHarnessEnv(repoPath);

  // #314: lifecycle wrappers are not an entry point — drop any that a bundle
  // still copied, and strip stages.json commands that pointed at them.
  retireLifecycleShims(repoPath);

  const harnessEnvPath = path.join(harnessDir, 'harness.env');
  if (fs.existsSync(harnessEnvPath)) {
    let content = fs.readFileSync(harnessEnvPath, 'utf8');
    content = substituteTemplateTokens(content, projectName);
    fs.writeFileSync(harnessEnvPath, content);

    // The generated file must honor the 1.0 contract: pure KEY=value config
    // that validates against HarnessEnvSchema. A failure here is template
    // drift in the package itself, not a user error.
    const validation = validateHarnessEnvSource(content);
    if (!validation.ok) {
      const details = validation.issues
        .filter((i) => i.severity === 'error')
        .map((i) => (i.line !== undefined ? `line ${i.line}: ${i.message}` : i.message))
        .join('\n  ');
      throw new Error(`Generated harness.env violates HarnessEnvSchema:\n  ${details}`);
    }
  }

  const manifest = createManifest(
    repoPath,
    profile === 'cli'
      ? `CLI profile copied — ${SCAFFOLD_ADAPTATION_NOTE}`
      : profile === 'ios'
        ? `iOS profile copied — ${SCAFFOLD_ADAPTATION_NOTE}`
        : profile === 'light'
          ? `Light profile copied — ${SCAFFOLD_ADAPTATION_NOTE}`
        : `Boilerplate copied — ${SCAFFOLD_ADAPTATION_NOTE}`,
    undefined,
    profile,
    recordTemplateBaseline(repoPath, profile),
  );
  writeManifest(repoPath, manifest);

  ensurePluginLedgerScaffold(repoPath, { profile, bundles: bundleIds });

  // AGENTS.md is installed by handleInstructionFiles during init/onboard (always;
  // CLAUDE.md is never created or edited — Claude Code reads AGENTS.md directly).
  ensureRootGitignorePatterns(repoPath);

  success(`Copied harness boilerplate to .har/ (profile: ${profile})`);
  info(`Project name: ${projectName}`);
  info(`Bundles: ${bundleIds.join(' → ')}`);

  return { harnessDir, projectName, bundles: bundleIds };
}

/**
 * Record a finished adaptation in the manifest: new file and template
 * checksums (the drift baselines) and the current runtime version. Everything
 * else the manifest holds is kept: `createdAt`, the stack, recorded answers,
 * and the adaptation summary unless a new one is given (#560). A scaffold
 * summary is replaced by `defaultSummary`, so the harness reads as adapted.
 */
export function finalizeHarness(
  repoPath: string,
  adaptationSummary?: string,
  stack?: { language?: string; packageManager?: string; database?: string },
  defaultSummary = 'Manual adaptation finalized via har env maintain --finalize',
): void {
  const existing = readManifest(repoPath);
  const profile = existing?.profile ?? 'default';
  const templateChecksums = recordTemplateBaseline(repoPath, profile);
  if (!existing) {
    writeManifest(
      repoPath,
      createManifest(repoPath, adaptationSummary ?? defaultSummary, stack, undefined, templateChecksums),
    );
    success('Harness adaptation complete.');
    return;
  }
  const keptSummary =
    existing.adaptationSummary && !existing.adaptationSummary.endsWith(SCAFFOLD_ADAPTATION_NOTE)
      ? existing.adaptationSummary
      : undefined;
  writeManifest(repoPath, {
    ...updateManifest(existing, {
      adaptationSummary: adaptationSummary ?? keptSummary ?? defaultSummary,
      stack: stack ?? existing.stack,
      fileChecksums: computeHarnessChecksums(getHarnessDir(repoPath)),
      templateChecksums,
    }),
    runtimeVersion: HARNESS_RUNTIME_VERSION,
  });
  success('Harness adaptation complete.');
}
