import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyPlugin, listPluginIds, primaryStageId, readPluginManifest } from '../src/harness/plugins';
import { readPluginLedger } from '../src/harness/plugin-ledger';
import { readStageRegistry } from '../src/harness/stages';
import { findPhantomVerificationStageIds } from '../src/harness/verification';
import { readVerifyLineProgram } from '../src/harness/verify-line';
import { HARNESS_ENV_KNOWN_KEYS, harnessEnvSettingKey } from '../packages/schemas/src/harness-env';
import { bundledPluginManifests, bundleFiles } from './helpers/bundled-plugins';

/**
 * One table over every bundled plugin (#780): what each plugin registers is
 * read from its manifest, so adding a plugin adds its own row here without an
 * edit to this file. A plugin's own behaviour beyond installing (its stage
 * output, its samples) is checked by the plugin-ready pipeline and, when it
 * needs more, by a test file of its own (tests/<id>-plugin.test.ts).
 */

const manifests = bundledPluginManifests();
const allPluginSettings = manifests.flatMap((m) => (m.settings ?? []).map(harnessEnvSettingKey));

/** Older names a stage still reads as a fallback, never written to harness.env. */
const LEGACY_FALLBACKS = new Set(['HARNESS_HEALTH_PATH']);

function makeScaffoldedRepo(id: string): string {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), `har-plugin-${id}-`));
  // Plugins that add npm scripts or devDependencies merge into an existing package.json.
  fs.writeFileSync(path.join(repoPath, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '1.0.0' }, null, 2)}\n`);
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });
  return repoPath;
}

describe('bundled plugins (#780)', () => {
  it('discovers every plugin folder', () => {
    expect(listPluginIds()).toEqual(manifests.map((m) => m.id));
  });

  describe.each(manifests.map((m) => [m.id] as const))('%s', (id) => {
    const manifest = readPluginManifest(id);

    it('applies to a scaffolded harness as its manifest declares', () => {
      const repoPath = makeScaffoldedRepo(id);
      const result = applyPlugin(repoPath, id, { skipCi: true });

      expect(result.pluginId).toBe(id);
      expect(result.stageId).toBe(primaryStageId(manifest));
      expect(result.docsPath).toBe(manifest.docsPath);
      expect(result.nextSteps.length).toBeGreaterThan(0);

      for (const file of manifest.files) {
        const dest = path.join(repoPath, file.dest);
        if (file.skipFlag === 'skipCi') {
          expect(fs.existsSync(dest)).toBe(false);
          continue;
        }
        expect(fs.existsSync(dest)).toBe(true);
        if (file.executable) expect(fs.statSync(dest).mode & 0o111).not.toBe(0);
      }

      const registry = readStageRegistry(repoPath);
      const stages = (manifest.stages ?? []) as Array<{ id: string; kind: string; script?: string; tier?: string }>;
      for (const stage of stages) {
        expect(registry.stages.find((s) => s.id === stage.id)).toMatchObject({
          id: stage.id,
          kind: stage.kind,
          ...(stage.script ? { script: stage.script } : {}),
        });
      }
      const gate = readVerifyLineProgram(repoPath)?.gate.stages ?? [];
      for (const stageId of manifest.verificationStages) {
        const entry = gate.find((s) => s.id === stageId);
        expect(entry).toBeDefined();
        const tier = stages.find((s) => s.id === stageId)?.tier;
        if (tier) expect(entry?.fromStation).toBe(tier);
      }
      expect(findPhantomVerificationStageIds(registry)).toEqual([]);

      const entry = readPluginLedger(repoPath)?.plugins.find((p) => p.id === id);
      expect(entry).toMatchObject({ source: 'bundled', stageIds: expect.arrayContaining([primaryStageId(manifest)]) });
      expect(entry?.settings).toEqual(manifest.settings?.length ? manifest.settings : undefined);
    });

    it('declares every HARNESS_* setting its files name', () => {
      const files = bundleFiles(id).filter((f) => /\.(sh|cjs|mjs|js|md|json|ya?ml|toml)$/.test(f));
      const texts = files.map((f) => fs.readFileSync(f, 'utf8'));
      // A name a stage script assigns itself (HARNESS_DIR=...) is a local variable, not a setting.
      const assigned = new Set(
        texts.flatMap((text, i) =>
          files[i].endsWith('.sh') ? [...text.matchAll(/^\s*(?:local\s+)?(HARNESS_[A-Z0-9_]+)=/gm)].map((m) => m[1]) : [],
        ),
      );
      // Naming another plugin's setting (to compare with it, say) is fine: harness.env accepts it too.
      const declared = new Set([...HARNESS_ENV_KNOWN_KEYS, ...allPluginSettings, ...LEGACY_FALLBACKS]);
      const named = new Set(texts.flatMap((text) => text.match(/\bHARNESS_[A-Z0-9_]*[A-Z0-9]\b/g) ?? []));
      const undeclared = [...named].filter((key) => !assigned.has(key) && !declared.has(key)).sort();
      expect(undeclared).toEqual([]);
    });

    it('owns its settings: each one is named in its files and no other plugin declares it', () => {
      const own = (manifest.settings ?? []).map(harnessEnvSettingKey);
      const text = bundleFiles(id)
        .map((f) => fs.readFileSync(f, 'utf8'))
        .join('\n');
      expect(own.filter((key) => !text.includes(key))).toEqual([]);
      const others = new Set(
        manifests.filter((m) => m.id !== id).flatMap((m) => (m.settings ?? []).map(harnessEnvSettingKey)),
      );
      expect(own.filter((key) => others.has(key) || (HARNESS_ENV_KNOWN_KEYS as string[]).includes(key))).toEqual([]);
    });
  });
});
