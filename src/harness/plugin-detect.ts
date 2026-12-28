import * as fs from 'fs';
import * as path from 'path';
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

function readRootDependencies(repoPath: string): Set<string> {
  const names = new Set<string>();
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8')) as Record<string, unknown>;
    for (const section of DEPENDENCY_SECTIONS) {
      const deps = pkg[section];
      if (deps && typeof deps === 'object') {
        for (const name of Object.keys(deps)) names.add(name);
      }
    }
  } catch {
    // No package.json, or not JSON: no dependency matches.
  }
  return names;
}

/** What in `repoPath` matches a plugin's `detect` rule; empty when nothing does. */
export function matchPluginDetect(repoPath: string, detect: PluginDetect, dependencies?: Set<string>): string[] {
  const reasons: string[] = [];
  for (const rel of detect.paths ?? []) {
    if (fs.existsSync(path.join(repoPath, rel))) reasons.push(rel);
  }
  if (detect.packageDependencies?.length) {
    const deps = dependencies ?? readRootDependencies(repoPath);
    for (const name of detect.packageDependencies) {
      if (deps.has(name)) reasons.push(`${name} in package.json`);
    }
  }
  for (const { path: rel, pattern } of detect.contents ?? []) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(repoPath, rel), 'utf8');
    } catch {
      continue;
    }
    if (new RegExp(pattern, 'm').test(text)) reasons.push(rel);
  }
  return reasons;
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
  const dependencies = readRootDependencies(resolved);
  const detected: DetectedPlugin[] = [];
  for (const id of listPluginIds()) {
    let manifest: PluginManifest;
    try {
      manifest = readPluginManifest(id);
    } catch {
      continue;
    }
    if (!manifest.detect) continue;
    const reasons = matchPluginDetect(resolved, manifest.detect, dependencies);
    if (reasons.length === 0 || isPluginInstalled(resolved, manifest)) continue;
    detected.push({ id, stageIds: normalizePluginStages(manifest).map((stage) => stage.id), reasons });
  }
  return detected;
}
