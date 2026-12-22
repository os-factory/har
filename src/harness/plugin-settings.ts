import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { resolveTemplatesDir } from '../utils/paths';
import { findManifestPath } from './bundle-resolve';
import { readPluginLedger } from './plugin-ledger';
import { LOCAL_PLUGINS_DIR, listBundledPluginIds, listLocalPluginIds, PLUGIN_BUNDLE_CONFIG } from './plugin-resolve';
import { HarnessEnvSettingSchema, type HarnessEnvSetting } from './schema';

const ManifestSettingsSchema = z.object({ settings: z.array(HarnessEnvSettingSchema).optional() });

function readManifestSettings(dir: string): HarnessEnvSetting[] {
  const manifestPath = findManifestPath(dir, PLUGIN_BUNDLE_CONFIG);
  if (!manifestPath) return [];
  try {
    const parsed = ManifestSettingsSchema.safeParse(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
    return parsed.success ? (parsed.data.settings ?? []) : [];
  } catch {
    return [];
  }
}

/** The harness.env keys every bundled plugin declares in its manifest's `settings` (#780). */
export function bundledPluginEnvSettings(): HarnessEnvSetting[] {
  const root = path.join(resolveTemplatesDir(), PLUGIN_BUNDLE_CONFIG.templatesSubdir);
  return listBundledPluginIds().flatMap((id) => readManifestSettings(path.join(root, id)));
}

/**
 * The plugin keys harness.env accepts in a repository (#780): every bundled
 * plugin's, whether installed or not (a team may set them before adding the
 * plugin), the repository's own plugins under `.har/plugins/`, and the ones
 * recorded in `.har/plugins.json` when a path, npm or git plugin was installed.
 */
export function pluginEnvSettings(repoPath?: string): HarnessEnvSetting[] {
  const settings = bundledPluginEnvSettings();
  if (repoPath === undefined) return settings;
  for (const id of listLocalPluginIds(repoPath)) {
    settings.push(...readManifestSettings(path.resolve(repoPath, LOCAL_PLUGINS_DIR, id)));
  }
  for (const plugin of readPluginLedger(repoPath)?.plugins ?? []) {
    settings.push(...(plugin.settings ?? []));
  }
  return settings;
}
