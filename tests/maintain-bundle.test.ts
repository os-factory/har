import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildInitAdaptationPrompt,
  buildMaintainAdaptationPrompt,
} from '../src/harness/adaptation-prompt';
import { maintainHarness } from '../src/core/harness';
import { compareHarnessToTemplate } from '../src/harness/drift';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import {
  buildMaintainBundle,
  MAINTAIN_DIR,
  removeMaintainBundle,
} from '../src/harness/maintain-bundle';
import { validateHarness } from '../src/harness/validator';
import { readManifest } from '../src/harness/manifest';
import { getHarPackageVersion } from '../src/core/package-version';

describe('maintain bundle', () => {
  it('does not treat retired lifecycle wrappers as missing (#314)', () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-no-shim-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    expect(fs.existsSync(path.join(repoPath, '.har', 'launch.sh'))).toBe(false);
    const drift = compareHarnessToTemplate(repoPath);
    const validation = validateHarness(repoPath);
    expect(validation.pass).toBe(true);
    expect(drift.missing).not.toContain('launch.sh');
    expect(drift.missing).not.toContain('verify.sh');

    const { report } = buildMaintainBundle(repoPath, validation, drift);
    expect(report.actions.some((a) => a.file === 'launch.sh')).toBe(false);
  });

  it('creates templates for missing required files', () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-missing-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    fs.unlinkSync(path.join(repoPath, '.har', 'README.md'));

    const drift = compareHarnessToTemplate(repoPath);
    const validation = validateHarness(repoPath);
    expect(validation.pass).toBe(false);

    const { bundleDir, report } = buildMaintainBundle(repoPath, validation, drift);

    expect(report.actions.some((a) => a.file === 'README.md' && a.kind === 'missing')).toBe(
      true,
    );
    expect(fs.existsSync(path.join(bundleDir, 'templates', 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(bundleDir, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(bundleDir, 'drift-report.json'))).toBe(true);
    expect(fs.existsSync(path.join(bundleDir, 'validation.json'))).toBe(true);
  });

  it('reports user edits as adapted (no action) — two-signal drift (#237)', () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-drift-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    const readmePath = path.join(repoPath, '.har', 'README.md');
    fs.writeFileSync(readmePath, fs.readFileSync(readmePath, 'utf8') + '\n# drift marker\n');

    const drift = compareHarnessToTemplate(repoPath);
    const validation = validateHarness(repoPath);
    const { report } = buildMaintainBundle(repoPath, validation, drift);

    // User edited, template unchanged → informational, never a drift action.
    expect(report.actions.find((a) => a.file === 'README.md')).toBeUndefined();
    expect(report.adapted).toContain('README.md');
  });

  it('creates diffs for upstream-updated and conflict files — two-signal drift (#237)', () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-upstream-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    // Simulate "template moved since finalize" by rewinding the recorded
    // template baseline for README.md (upstream-updated) and harness.env
    // (conflict: baseline rewound AND user edit).
    const manifestPath = path.join(repoPath, '.har', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.templateChecksums['README.md'] = '0000000000000000';
    manifest.templateChecksums['harness.env'] = '0000000000000000';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    const envPath = path.join(repoPath, '.har', 'harness.env');
    fs.writeFileSync(envPath, fs.readFileSync(envPath, 'utf8') + '\n# local edit\n');

    const drift = compareHarnessToTemplate(repoPath);
    expect(drift.upstreamUpdated).toContain('README.md');
    expect(drift.conflict).toContain('harness.env');

    const validation = validateHarness(repoPath);
    const { bundleDir, report } = buildMaintainBundle(repoPath, validation, drift);

    expect(report.actions.find((a) => a.file === 'README.md')?.kind).toBe('upstream-updated');
    expect(report.actions.find((a) => a.file === 'harness.env')?.kind).toBe('conflict');
    expect(fs.existsSync(path.join(bundleDir, 'installed', 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(bundleDir, 'templates', 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(bundleDir, 'diffs', 'harness.env.diff'))).toBe(true);
    const diff = fs.readFileSync(path.join(bundleDir, 'diffs', 'harness.env.diff'), 'utf8');
    expect(diff).toContain('local edit');
  });

  it('calls only retired HAR scaffolds stale and keeps project-owned helpers (#564)', () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-stale-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    fs.writeFileSync(path.join(repoPath, '.har', 'agent-cli.sh'), '#!/bin/bash\necho retired\n');
    fs.writeFileSync(path.join(repoPath, '.har', 'readiness.sh'), '#!/bin/bash\necho ready\n');
    const helperDir = path.join(repoPath, '.har', 'stages', 'lib');
    fs.mkdirSync(helperDir, { recursive: true });
    fs.writeFileSync(path.join(helperDir, 'helpers.sh'), '#!/bin/bash\necho helper\n');

    const drift = compareHarnessToTemplate(repoPath);
    const validation = validateHarness(repoPath);
    const { bundleDir, report } = buildMaintainBundle(repoPath, validation, drift);
    const prompt = buildMaintainAdaptationPrompt(repoPath, report);

    expect(report.stale.map((s) => s.file)).toEqual(['agent-cli.sh']);
    expect(report.stale[0]?.hint).not.toMatch(/project-owned helper/i);
    expect(report.projectOwned.map((s) => s.file)).toContain('readiness.sh');
    expect(report.projectOwned.map((s) => s.file)).not.toContain('stages/lib/helpers.sh');
    expect(drift.extra).not.toContain('stages/lib/helpers.sh');
    expect(prompt).toContain('agent-cli.sh');
    expect(prompt).toContain('### Project-owned files (keep)');
    expect(prompt).toContain('readiness.sh');
    expect(prompt).not.toContain('stages/lib/helpers.sh');
    expect(prompt).not.toContain('./.har/*.sh');
    expect(prompt).not.toMatch(/Legacy harness script/);
    expect(fs.readFileSync(path.join(bundleDir, 'stale', 'MANIFEST.md'), 'utf8')).toContain(
      'agent-cli.sh',
    );
    expect(fs.readFileSync(path.join(bundleDir, 'stale', 'MANIFEST.md'), 'utf8')).not.toContain(
      'readiness.sh',
    );
  });

  it('maintainHarness builds bundle even when a required config file is missing', async () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-harness-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    // README.md is part of the required config surface (#235/#301); wrappers are not.
    fs.unlinkSync(path.join(repoPath, '.har', 'README.md'));

    const result = await maintainHarness({ repoPath, finalize: false });

    expect(result.validation.pass).toBe(false);
    expect(result.bundle).toBeDefined();
    expect(fs.existsSync(path.join(repoPath, '.har', MAINTAIN_DIR, 'templates', 'README.md'))).toBe(
      true,
    );
  });

  it('stamps manifest.cliVersion on maintain (#344)', async () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-cli-version-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    const manifestPath = path.join(repoPath, '.har', 'manifest.json');
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    raw.cliVersion = '0.1.0';
    fs.writeFileSync(manifestPath, JSON.stringify(raw, null, 2) + '\n');

    await maintainHarness({ repoPath, finalize: false });

    expect(readManifest(repoPath)?.cliVersion).toBe(getHarPackageVersion());
  });

  it('a plain maintain on a current harness does not rewrite manifest.json (#588)', async () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-no-stamp-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    const manifestPath = path.join(repoPath, '.har', 'manifest.json');
    const before = fs.readFileSync(manifestPath, 'utf8');

    await maintainHarness({ repoPath, finalize: false });

    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(before);
  });

  it('finalize without a summary keeps the summary, createdAt and other fields (#560)', async () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-keep-summary-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    await maintainHarness({ repoPath, finalize: true, summary: 'Adapted for this repo' });
    const manifestPath = path.join(repoPath, '.har', 'manifest.json');
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    raw.createdAt = '2026-01-01T00:00:00.000Z';
    raw.stack = { language: 'typescript' };
    fs.writeFileSync(manifestPath, JSON.stringify(raw, null, 2) + '\n');

    await maintainHarness({ repoPath, finalize: true });

    const manifest = readManifest(repoPath);
    expect(manifest?.adaptationSummary).toBe('Adapted for this repo');
    expect(manifest?.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(manifest?.stack).toEqual({ language: 'typescript' });
  });

  it('finalize without a summary replaces the scaffold summary, so the harness reads as adapted', async () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-scaffold-summary-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    await maintainHarness({ repoPath, finalize: true });

    expect(readManifest(repoPath)?.adaptationSummary).toBe(
      'Manual adaptation finalized via har env maintain --finalize',
    );
  });

  it('finalize removes the maintenance bundle', async () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-finalize-'));
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    await maintainHarness({ repoPath, finalize: false });
    expect(fs.existsSync(path.join(repoPath, '.har', MAINTAIN_DIR))).toBe(true);

    await maintainHarness({
      repoPath,
      finalize: true,
      summary: 'test finalize',
    });
    expect(fs.existsSync(path.join(repoPath, '.har', MAINTAIN_DIR))).toBe(false);
  });

  it('removeMaintainBundle deletes the directory', () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-maintain-rm-'));
    fs.mkdirSync(path.join(repoPath, '.har', MAINTAIN_DIR), { recursive: true });
    fs.writeFileSync(path.join(repoPath, '.har', MAINTAIN_DIR, 'README.md'), 'temp');

    removeMaintainBundle(repoPath);
    expect(fs.existsSync(path.join(repoPath, '.har', MAINTAIN_DIR))).toBe(false);
  });
});

describe('adaptation prompts with maintain bundle', () => {
  it('maintain prompt references the maintenance bundle', () => {
    const maintainPrompt = buildMaintainAdaptationPrompt('/tmp/app');
    expect(maintainPrompt).toContain('.har/maintain/');
    expect(maintainPrompt).toContain('Do **not** read files from the globally installed har package');
    expect(maintainPrompt).not.toContain('{{MAINTAIN_BUNDLE_SECTION}}');
    expect(maintainPrompt).not.toContain('./.har/*.sh');
    expect(maintainPrompt).not.toContain('agent-cli.sh');
    expect(maintainPrompt).toContain('.har/stages/lib/');
    // Platform upgrades are the migration registry now (#241), not prose.
    expect(maintainPrompt).toContain('migration registry');
    expect(maintainPrompt).toContain('MIGRATE-PROMPT.md');
    expect(maintainPrompt).not.toContain('Generator 0.5.0');
    expect(maintainPrompt).toContain('AGENTS.md');
  });

  it('maintain prompt includes dynamic drift actions from bundle report', () => {
    const initPrompt = buildInitAdaptationPrompt('/tmp/app', 'default');
    const maintainPrompt = buildMaintainAdaptationPrompt('/tmp/app', {
      generatedAt: '2026-07-09T12:00:00.000Z',
      profile: 'default',
      actions: [
        {
          file: 'launch.sh',
          kind: 'missing',
          template: 'maintain/templates/provision-toolchain.sh',
          hint: 'Add this file.',
        },
      ],
      adapted: [],
      merged: [],
      noMergeBase: [],
      pluginDrift: [],
      pluginActions: [],
      stale: [{ file: 'agent-cli.sh', hint: 'Leftover scaffold.' }],
      projectOwned: [{ file: 'stages/lib/helpers.sh', hint: 'Project-owned — keep it.' }],
      missingPortVars: ['HARNESS_DB_PORT_DEFAULT'],
      agentSlotMismatch: null,
      instructionFiles: [
        {
          kind: 'migrate_legacy_agent_md',
          path: 'AGENT.md',
          message: 'Legacy AGENT.md found — migrate into AGENTS.md.',
        },
      ],
      validation: {
        pass: false,
        errors: [{ file: 'launch.sh', message: 'Required file missing', severity: 'error' }],
        warnings: [],
      },
    });

    expect(maintainPrompt).not.toEqual(initPrompt);
    expect(maintainPrompt).toContain('launch.sh');
    expect(maintainPrompt).toContain('agent-cli.sh');
    expect(maintainPrompt).toContain('### Project-owned files (keep)');
    expect(maintainPrompt).toContain('stages/lib/helpers.sh');
    const keepAt = maintainPrompt.indexOf('### Project-owned files (keep)');
    const staleAt = maintainPrompt.indexOf('### Stale files');
    expect(maintainPrompt.slice(staleAt, keepAt)).not.toContain('stages/lib/helpers.sh');
    expect(maintainPrompt).toContain('HARNESS_DB_PORT_DEFAULT');
    expect(maintainPrompt).toContain('Validation blockers');
    expect(maintainPrompt).toContain('Agent instruction files');
    expect(maintainPrompt).toContain('AGENT.md');
    expect(maintainPrompt).toContain('migration registry');
  });
});
