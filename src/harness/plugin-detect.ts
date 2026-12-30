import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  listPluginIds,
  normalizePluginStages,
  readPluginManifest,
  type PluginDetect,
  type PluginId,
  type PluginManifest,
} from './plugins';
import { readPluginLedger } from './plugin-ledger';
import { readStageRegistry } from './stages';
import { harnessExists } from './parser';

/**
 * Plugin auto-detection (#661): each plugin declares in its manifest how to
 * tell that its tool is already in use (`detect`), and onboarding adds the
 * plugins that match to the verification pipeline instead of asking.
 */

export interface DetectedPlugin {
  id: PluginId;
  /** Stage ids the plugin registers. */
  stageIds: string[];
  /** What matched, e.g. `playwright.config.ts`, `@playwright/test in package.json`. */
  reasons: string[];
}

const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** A folder with a package.json that detection reads: the repo root (`rel` is '') or a workspace package. */
export interface DetectPackage {
  rel: string;
  dependencies: Set<string>;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  } catch {
    // Missing, or not JSON: nothing to read.
    return undefined;
  }
}

function readDependencies(pkg: Record<string, unknown> | undefined): Set<string> {
  const names = new Set<string>();
  for (const section of DEPENDENCY_SECTIONS) {
    const deps = pkg?.[section];
    if (deps && typeof deps === 'object') {
      for (const name of Object.keys(deps)) names.add(name);
    }
  }
  return names;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** Workspace patterns: `workspaces` in package.json (npm, Yarn, Bun) and `packages` in pnpm-workspace.yaml. */
function readWorkspacePatterns(repoPath: string, rootPkg: Record<string, unknown> | undefined): string[] {
  const workspaces = rootPkg?.workspaces;
  const patterns = Array.isArray(workspaces)
    ? strings(workspaces)
    : strings((workspaces as { packages?: unknown } | undefined)?.packages);
  try {
    const pnpm = yaml.load(fs.readFileSync(path.join(repoPath, 'pnpm-workspace.yaml'), 'utf8')) as {
      packages?: unknown;
    } | null;
    patterns.push(...strings(pnpm?.packages));
  } catch {
    // No pnpm-workspace.yaml, or not YAML.
  }
  return patterns;
}

const WALK_SKIP = new Set(['node_modules', '.git', '.har']);
const MAX_WORKSPACE_DEPTH = 6;

function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      re += pattern[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += pattern[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/**
 * The workspace packages a monorepo declares: folders with a package.json that
 * match its workspace patterns, as repo-relative paths. `*` and `**` are
 * supported, and `!pattern` excludes.
 */
export function listWorkspacePackages(repoPath: string, rootPkg = readJson(path.join(repoPath, 'package.json'))): string[] {
  const patterns = readWorkspacePatterns(repoPath, rootPkg).map((p) => p.trim().replace(/^\.\//, '').replace(/\/+$/, ''));
  const include = patterns.filter((p) => p && !p.startsWith('!'));
  const exclude = patterns.filter((p) => p.startsWith('!')).map((p) => globToRegExp(p.slice(1).replace(/^\.\//, '')));
  const found = new Set<string>();
  for (const pattern of include) {
    const segments = pattern.split('/');
    const literal = segments.findIndex((seg) => /[*?]/.test(seg));
    const base = literal === -1 ? pattern : segments.slice(0, literal).join('/');
    const depth = literal === -1 ? 0 : pattern.includes('**') ? MAX_WORKSPACE_DEPTH : segments.length - literal;
    const match = globToRegExp(pattern);
    const walk = (rel: string, left: number): void => {
      if (match.test(rel) && !exclude.some((re) => re.test(rel)) && fs.existsSync(path.join(repoPath, rel, 'package.json'))) {
        found.add(rel);
      }
      if (left <= 0) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(repoPath, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isDirectory() && !WALK_SKIP.has(e.name) && !e.name.startsWith('.')) walk(rel ? `${rel}/${e.name}` : e.name, left - 1);
      }
    };
    if (!base.split('/').includes('..')) walk(base, depth);
  }
  found.delete('');
  return [...found].sort();
}

/** The repo root and its workspace packages, each with its package.json dependencies. */
export function readDetectPackages(repoPath: string): DetectPackage[] {
  const rootPkg = readJson(path.join(repoPath, 'package.json'));
  return [
    { rel: '', dependencies: readDependencies(rootPkg) },
    ...listWorkspacePackages(repoPath, rootPkg).map((rel) => ({
      rel,
      dependencies: readDependencies(readJson(path.join(repoPath, rel, 'package.json'))),
    })),
  ];
}

/**
 * What in `repoPath` matches a plugin's `detect` rule; empty when nothing does.
 * Each rule is checked at the repo root and in every workspace package, so a
 * monorepo that uses the tool in one package matches too.
 */
export function matchPluginDetect(
  repoPath: string,
  detect: PluginDetect,
  packages: DetectPackage[] = readDetectPackages(repoPath),
): string[] {
  const reasons: string[] = [];
  for (const { rel: dir, dependencies } of packages) {
    const at = (rel: string) => (dir ? `${dir}/${rel}` : rel);
    for (const rel of detect.paths ?? []) {
      if (fs.existsSync(path.join(repoPath, at(rel)))) reasons.push(at(rel));
    }
    for (const name of detect.packageDependencies ?? []) {
      if (dependencies.has(name)) reasons.push(`${name} in ${at('package.json')}`);
    }
    for (const { path: rel, pattern } of detect.contents ?? []) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(repoPath, at(rel)), 'utf8');
      } catch {
        continue;
      }
      if (new RegExp(pattern, 'm').test(text)) reasons.push(at(rel));
    }
  }
  return reasons;
}

/** A detected plugin's reasons for one line: a monorepo can match in many packages. */
export function describeDetectReasons(reasons: string[], max = 3): string {
  return reasons.length > max ? `${reasons.slice(0, max).join(', ')} and ${reasons.length - max} more` : reasons.join(', ');
}

/** Whether the plugin is already in this harness: recorded in the ledger, or its stages registered. */
export function isPluginInstalled(repoPath: string, manifest: PluginManifest): boolean {
  if (!harnessExists(repoPath)) return false;
  if (readPluginLedger(repoPath)?.plugins.some((entry) => entry.id === manifest.id)) return true;
  try {
    const registered = new Set(readStageRegistry(repoPath).stages.map((stage) => stage.id));
    return normalizePluginStages(manifest).some((stage) => registered.has(stage.id));
  } catch {
    return false;
  }
}

/**
 * Bundled plugins whose tool this repository already uses, and that the
 * harness does not have yet. Reads files only; never runs anything.
 */
export function detectPlugins(repoPath: string): DetectedPlugin[] {
  const resolved = path.resolve(repoPath);
  const packages = readDetectPackages(resolved);
  const detected: DetectedPlugin[] = [];
  for (const id of listPluginIds()) {
    let manifest: PluginManifest;
    try {
      manifest = readPluginManifest(id);
    } catch {
      continue;
    }
    if (!manifest.detect) continue;
    const reasons = matchPluginDetect(resolved, manifest.detect, packages);
    if (reasons.length === 0 || isPluginInstalled(resolved, manifest)) continue;
    detected.push({ id, stageIds: normalizePluginStages(manifest).map((stage) => stage.id), reasons });
  }
  return detected;
}
