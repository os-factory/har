import * as fs from 'fs';
import * as path from 'path';

/**
 * Bundled plugins read from disk, so a test that covers every plugin needs no
 * edit when a plugin is added (#780). Manifests are read raw.
 */
export const PLUGINS_DIR = path.join(__dirname, '..', '..', 'src', 'templates', 'plugins');

export interface RawPluginManifest {
  id: string;
  stages?: Array<{ id: string; kind?: string; script?: string; tier?: string }>;
  files?: Array<{ src: string; dest: string; executable?: boolean; skipFlag?: string }>;
  settings?: Array<string | { key: string; values: string[] }>;
  detect?: unknown;
}

export function bundledPluginManifests(): RawPluginManifest[] {
  return fs
    .readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(PLUGINS_DIR, entry.name, 'template.manifest.json'))
    .filter((file) => fs.existsSync(file))
    .map((file) => JSON.parse(fs.readFileSync(file, 'utf8')) as RawPluginManifest)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Repo-relative paths of every bundled plugin's stage scripts, e.g. `src/templates/plugins/zap/.har/stages/dast.sh`. */
export function bundledPluginStageScripts(): string[] {
  return bundledPluginManifests().flatMap((manifest) =>
    (manifest.stages ?? [])
      .filter((stage) => stage.script?.endsWith('.sh'))
      .map((stage) => `src/templates/plugins/${manifest.id}/.har/${stage.script}`),
  );
}

/** Every file in a plugin bundle, recursively. */
export function bundleFiles(pluginId: string): string[] {
  const root = path.join(PLUGINS_DIR, pluginId);
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
  return walk(root);
}
