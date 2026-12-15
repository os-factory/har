import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { getHarnessDir, readManifest } from '../harness/manifest';
import { hqLoginDefaults } from './hq-upgrade';
import { getActivePortalConnection } from './portal-targets';
import { REMOVED_ENV_VARS } from './removed-env-vars';

/**
 * What `har env maintain` tells a repository last maintained by HAR 1.x: a
 * short 2.0 announcement and only the breaking changes that apply to it. The
 * full list is the upgrade guide.
 */

export const UPGRADE_GUIDE_URL = 'https://harproject.dev/docs/guides/upgrading-to-2-0/';

export interface PreviousHarnessVersion {
  /** `cliVersion` in `.har/manifest.json` before this run stamped it. */
  cliVersion?: string;
  /** Last maintained by HAR 1.x (or by a HAR that did not record its version). */
  from1x: boolean;
}

/** Read before `maintainHarness` stamps the manifest with this CLI's version. */
export function readPreviousHarnessVersion(repoPath: string): PreviousHarnessVersion {
  const cliVersion = readManifest(repoPath)?.cliVersion;
  const major = cliVersion ? Number.parseInt(cliVersion, 10) : Number.NaN;
  return {
    ...(cliVersion ? { cliVersion } : {}),
    from1x: !Number.isFinite(major) || major < 2,
  };
}

export const ANNOUNCEMENT_LINES = [
  'New: Factory Commits proofs (an attestation of each full verify, kept as a git note), the Work-Unit trailer',
  'that ties commits to the work they belong to, usage per request from the agents’ own hooks, and verification pipelines.',
  'Verify changed: every stage has a 30-minute time limit (timeoutMs in stages.json, HARNESS_STAGE_TIMEOUT_MS),',
  'a stage killed by a signal fails instead of passing, and stages run with stdin closed.',
] as const;

/** Flags removed in 2.0 that a script or CI job may still pass. */
const REMOVED_FLAGS: ReadonlyArray<{ pattern: RegExp; label: string; instead: string }> = [
  {
    pattern: /\bcontrol\s+sync\b[^\n]*--(?:full|cloud)\b/,
    label: 'har control sync --full / --cloud',
    instead: 'removed: har control sync now sends registration and slots to local Mission Control only',
  },
];

/** Files where a 1.x setup typically names a removed variable or flag. */
function candidateFiles(repoPath: string): string[] {
  const files = [
    path.join(getHarnessDir(repoPath), 'harness.env'),
    path.join(repoPath, 'package.json'),
    path.join(repoPath, 'Makefile'),
  ];
  const workflows = path.join(repoPath, '.github', 'workflows');
  try {
    for (const name of fs.readdirSync(workflows)) {
      if (/\.ya?ml$/.test(name)) files.push(path.join(workflows, name));
    }
  } catch {
    // no workflows
  }
  return files.filter((file) => fs.existsSync(file));
}

const STALE_RUNNER_TODO = 'stale-runner';

/** The checklist item of a change, read after maintain ran (it may have fixed it). */
export function breakingChangeTodo(repoPath: string, change: BreakingChange): string | undefined {
  if (change.todo !== STALE_RUNNER_TODO) return change.todo;
  return fs.existsSync(path.join(getHarnessDir(repoPath), 'lib', 'verify-runner.mjs'))
    ? 'Review .har/lib/verify-runner.mjs: it was edited, so maintain kept it, and HAR 2.0 no longer runs it (har env doctor)'
    : 'Commit the deletion of .har/lib/verify-runner.mjs';
}

export interface BreakingChange {
  /** One line for the announcement. */
  line: string;
  /** One checklist item, when the user has something to do. */
  todo?: string;
}

/**
 * The 2.0 breaking changes that apply to this repository (and this machine's
 * Kerno login). Read-only; call it before `maintainHarness` changes `.har/`.
 */
export function detectBreakingChanges(repoPath: string, env: NodeJS.ProcessEnv = process.env): BreakingChange[] {
  const changes: BreakingChange[] = [];
  if (fs.existsSync(path.join(getHarnessDir(repoPath), 'lib', 'verify-runner.mjs'))) {
    changes.push({
      line: '.har/lib/verify-runner.mjs: HAR 2.0 runs its packaged stage runner; maintain deletes the stock copy',
      todo: STALE_RUNNER_TODO,
    });
  }
  const ciFiles: string[] = [];
  const firstRemoved = changes.length;
  for (const file of candidateFiles(repoPath)) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const relative = path.relative(repoPath, file);
    for (const removed of REMOVED_ENV_VARS) {
      if (!new RegExp(`\\b${removed.name}\\b`).test(text)) continue;
      changes.push({ line: `${relative}: ${removed.name} is removed and ignored; use ${removed.instead}` });
      if (!ciFiles.includes(relative)) ciFiles.push(relative);
    }
    for (const removed of REMOVED_FLAGS) {
      if (!removed.pattern.test(text)) continue;
      changes.push({ line: `${relative}: ${removed.label} ${removed.instead}` });
      if (!ciFiles.includes(relative)) ciFiles.push(relative);
    }
  }
  const setNow = REMOVED_ENV_VARS.filter((removed) => env[removed.name] !== undefined);
  if (setNow.length > 0) {
    changes.push({
      line: `Set in this environment and ignored by 2.0: ${setNow.map((removed) => removed.name).join(', ')}`,
      todo: `Remove ${setNow.map((removed) => removed.name).join(', ')} from your shell profile or CI (${setNow
        .map((removed) => `${removed.name}: ${removed.instead}`)
        .join('; ')})`,
    });
  }
  if (ciFiles.length > 0) {
    changes[firstRemoved] = {
      ...changes[firstRemoved],
      todo: `Update ${ciFiles.join(', ')}: they use variables or flags HAR 2.0 removed`,
    };
  }
  try {
    if (hqLoginDefaults() && !getActivePortalConnection()) {
      changes.push({
        line: 'Kerno: 2.0 sends only the repositories you choose, so the upgrade logged this machine out',
        todo: 'Log in to Kerno again and pick repositories: har kerno connect',
      });
    }
  } catch {
    // no Kerno state to read
  }
  changes.push({
    line: 'Proofs are opt-in: nothing is attested or written as a note unless you turn them on below',
  });
  return changes;
}

/** `.har/` (and AGENTS.md) files this run left changed in git, for the checklist. */
export function changedHarnessPaths(repoPath: string): string[] {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--', '.har', 'AGENTS.md'], {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split('\n')
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}
