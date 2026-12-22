import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import {
  applyPlugin,
  listPluginIds,
  primaryStageId,
  readPluginManifest,
  syncBundledPluginStageReuse,
} from '../src/harness/plugins';
import { collectPluginSessionNotes, readPluginLedger } from '../src/harness/plugin-ledger';
import { readProfileManifest } from '../src/harness/profiles';
import {
  harnessAllocatesAppPorts,
  harnessUsesPm2,
  harnessUsesSimulator,
} from '../src/harness/capabilities';
import { readStageRegistry } from '../src/harness/stages';
import { readManifest } from '../src/harness/manifest';
import { getHarPackageVersion } from '../src/core/package-version';

function makeTempRepo(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
}

import { findPhantomVerificationStageIds } from '../src/harness/verification';
import { readVerifyLineProgram } from '../src/harness/verify-line';

/** The verify line's gate as `stage@station` (BE-3857: plugins join the line, not a list). */
function verifyGate(repoPath: string): string[] {
  return readVerifyLineProgram(repoPath)?.gate.stages.map((stage) => `${stage.id}@${stage.fromStation}`) ?? [];
}

describe('plugins', () => {
  it('applies playwright plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-playwright');
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
    );

    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'playwright', { skipCi: true });

    expect(result.pluginId).toBe('playwright');
    expect(result.stageId).toBe('browser-e2e');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'browser-e2e.sh'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, 'playwright.config.js'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, 'tests', 'frontend', 'smoke.spec.js'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, 'tests', 'api', 'health.spec.js'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, 'tests', 'a11y', 'smoke.spec.js'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.github', 'workflows', 'playwright.yml'))).toBe(false);

    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'browser-e2e.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'browser-e2e')).toMatchObject({
      id: 'browser-e2e',
      kind: 'test',
      script: 'stages/browser-e2e.sh',
    });
    // A bare scaffold has neither a list nor the line: the plugin creates the line first.
    expect(registry.verificationStages).toBeUndefined();
    expect(verifyGate(repoPath)).toEqual([
      'typecheck@quick',
      'unit-tests@full',
      'lint@full',
      'readiness@full',
      'browser-e2e@full',
    ]);

    const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.scripts['test:e2e']).toBe('playwright test');
    expect(pkg.devDependencies['@playwright/test']).toBe('^1.64.1');
  });

  it('stamps manifest.cliVersion when applying a plugin (#344)', () => {
    const repoPath = makeTempRepo('har-plugin-cli-version');
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
    );
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    const manifestPath = path.join(repoPath, '.har', 'manifest.json');
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    raw.cliVersion = '0.1.0';
    fs.writeFileSync(manifestPath, JSON.stringify(raw, null, 2) + '\n');

    applyPlugin(repoPath, 'playwright', { skipCi: true });

    expect(readManifest(repoPath)?.cliVersion).toBe(getHarPackageVersion());
  });

  it('applies rocketsim plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-rocketsim');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'ios' });

    const result = applyPlugin(repoPath, 'rocketsim');

    expect(result.pluginId).toBe('rocketsim');
    expect(result.stageId).toBe('rocketsim-flows');
    expect(result.docsPath).toBe('.har/stages/ROCKETSIM.md');
    expect(result.nextSteps.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'rocketsim-flows.sh'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, 'flows', 'example-smoke.sh'))).toBe(true);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'rocketsim-flows')).toMatchObject({
      id: 'rocketsim-flows',
      kind: 'test',
      script: 'stages/rocketsim-flows.sh',
    });
    expect(verifyGate(repoPath).map((entry) => entry.split('@')[0])).toContain('rocketsim-flows');

    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
    const verify = registry.stages.find((s) => s.id === 'verify');
    expect(verify?.description).not.toContain('browser-e2e');
  });

  it('applies gitleaks plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-gitleaks');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'gitleaks', { skipCi: true });

    expect(result.pluginId).toBe('gitleaks');
    expect(result.stageId).toBe('secrets-scan');
    expect(result.docsPath).toBe('.har/stages/GITLEAKS.md');
    expect(result.nextSteps.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'secrets-scan.sh'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'GITLEAKS.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.gitleaks.toml'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.github', 'workflows', 'gitleaks.yml'))).toBe(false);

    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'secrets-scan.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'secrets-scan')).toMatchObject({
      id: 'secrets-scan',
      kind: 'test',
      script: 'stages/secrets-scan.sh',
    });
    expect(verifyGate(repoPath).map((entry) => entry.split('@')[0])).toContain('secrets-scan');

    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies trivy plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-trivy');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'trivy', { skipCi: true });

    expect(result.pluginId).toBe('trivy');
    expect(result.stageId).toBe('vuln-scan');
    expect(result.docsPath).toBe('.har/stages/TRIVY.md');
    expect(result.nextSteps.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'vuln-scan.sh'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.trivyignore'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.github', 'workflows', 'trivy.yml'))).toBe(false);

    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'vuln-scan.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'vuln-scan')).toMatchObject({
      id: 'vuln-scan',
      kind: 'test',
      script: 'stages/vuln-scan.sh',
    });
    expect(verifyGate(repoPath).map((entry) => entry.split('@')[0])).toContain('vuln-scan');

    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies semgrep plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-semgrep');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'semgrep', { skipCi: true });

    expect(result.pluginId).toBe('semgrep');
    expect(result.stageId).toBe('sast');
    expect(result.docsPath).toBe('.har/stages/SEMGREP.md');
    expect(result.nextSteps.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'sast.sh'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'SEMGREP.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.github', 'workflows', 'semgrep.yml'))).toBe(false);

    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'sast.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'sast')).toMatchObject({
      id: 'sast',
      kind: 'test',
      script: 'stages/sast.sh',
    });
    expect(verifyGate(repoPath).map((entry) => entry.split('@')[0])).toContain('sast');

    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies sonarcloud plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-sonarcloud');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'sonarcloud', { skipCi: true });

    expect(result.pluginId).toBe('sonarcloud');
    expect(result.stageId).toBe('code-quality');
    expect(result.docsPath).toBe('.har/stages/SONARCLOUD.md');
    expect(result.nextSteps.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'code-quality.sh'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'SONARCLOUD.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, 'sonar-project.properties'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.github', 'workflows', 'sonarcloud.yml'))).toBe(false);

    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'code-quality.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'code-quality')).toMatchObject({
      id: 'code-quality',
      kind: 'test',
      script: 'stages/code-quality.sh',
    });
    expect(registry.verificationStages).toBeUndefined();
    expect(verifyGate(repoPath)).toContain('code-quality@full');

    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies hadolint plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-hadolint');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'hadolint', { skipCi: true });

    expect(result.pluginId).toBe('hadolint');
    expect(result.stageId).toBe('dockerfile-lint');
    expect(result.docsPath).toBe('.har/stages/HADOLINT.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'HADOLINT.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.hadolint.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.github', 'workflows', 'hadolint.yml'))).toBe(false);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'dockerfile-lint.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'dockerfile-lint')).toMatchObject({
      id: 'dockerfile-lint',
      kind: 'test',
      script: 'stages/dockerfile-lint.sh',
    });
    expect(verifyGate(repoPath)).toContain('dockerfile-lint@quick');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies shellcheck plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-shellcheck');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'shellcheck', { skipCi: true });

    expect(result.pluginId).toBe('shellcheck');
    expect(result.stageId).toBe('shell-lint');
    expect(result.docsPath).toBe('.har/stages/SHELLCHECK.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'SHELLCHECK.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'shell-lint.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'shell-lint')).toMatchObject({
      id: 'shell-lint',
      kind: 'test',
      script: 'stages/shell-lint.sh',
    });
    expect(verifyGate(repoPath)).toContain('shell-lint@quick');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies zizmor plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-zizmor');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'zizmor', { skipCi: true });

    expect(result.pluginId).toBe('zizmor');
    expect(result.stageId).toBe('actions-security');
    expect(result.docsPath).toBe('.har/stages/ZIZMOR.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'ZIZMOR.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'actions-security.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'actions-security')).toMatchObject({
      id: 'actions-security',
      kind: 'test',
      script: 'stages/actions-security.sh',
    });
    expect(verifyGate(repoPath)).toContain('actions-security@quick');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies nuclei plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-nuclei');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'nuclei', { skipCi: true });

    expect(result.pluginId).toBe('nuclei');
    expect(result.stageId).toBe('nuclei-scan');
    expect(result.docsPath).toBe('.har/stages/NUCLEI.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'NUCLEI.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.nuclei', 'config.yaml'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'nuclei-scan.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'nuclei-scan')).toMatchObject({
      id: 'nuclei-scan',
      kind: 'test',
      script: 'stages/nuclei-scan.sh',
    });
    expect(verifyGate(repoPath)).toContain('nuclei-scan@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies osv-scanner plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-osv-scanner');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'osv-scanner', { skipCi: true });

    expect(result.pluginId).toBe('osv-scanner');
    expect(result.stageId).toBe('dependency-scan');
    expect(result.docsPath).toBe('.har/stages/OSV-SCANNER.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'OSV-SCANNER.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'dependency-scan.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'dependency-scan')).toMatchObject({
      id: 'dependency-scan',
      kind: 'test',
      script: 'stages/dependency-scan.sh',
    });
    expect(verifyGate(repoPath)).toContain('dependency-scan@quick');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies codeql plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-codeql');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'codeql', { skipCi: true });

    expect(result.pluginId).toBe('codeql');
    expect(result.stageId).toBe('code-scan');
    expect(result.docsPath).toBe('.har/stages/CODEQL.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'CODEQL.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'code-scan.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'code-scan')).toMatchObject({
      id: 'code-scan',
      kind: 'test',
      script: 'stages/code-scan.sh',
    });
    expect(verifyGate(repoPath)).toContain('code-scan@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies axe plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-axe');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'axe', { skipCi: true });

    expect(result.pluginId).toBe('axe');
    expect(result.stageId).toBe('a11y');
    expect(result.docsPath).toBe('.har/stages/AXE.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'AXE.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'a11y-scan.cjs'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'a11y.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'a11y')).toMatchObject({
      id: 'a11y',
      kind: 'test',
      script: 'stages/a11y.sh',
    });
    expect(verifyGate(repoPath)).toContain('a11y@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(repoPath, '.har', 'plugins.json'), 'utf8')).plugins.map((p: { id: string }) => p.id)).toContain('axe');
  });

  it('applies zap plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-zap');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'zap', { skipCi: true });

    expect(result.pluginId).toBe('zap');
    expect(result.stageId).toBe('dast');
    expect(result.docsPath).toBe('.har/stages/ZAP.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'ZAP.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.zap', 'rules.tsv'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'dast.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'dast')).toMatchObject({
      id: 'dast',
      kind: 'test',
      script: 'stages/dast.sh',
    });
    expect(verifyGate(repoPath)).toContain('dast@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies bandit plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-bandit');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'bandit', { skipCi: true });

    expect(result.pluginId).toBe('bandit');
    expect(result.stageId).toBe('python-sast');
    expect(result.docsPath).toBe('.har/stages/BANDIT.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'BANDIT.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'python-sast.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'python-sast')).toMatchObject({
      id: 'python-sast',
      kind: 'test',
      script: 'stages/python-sast.sh',
    });
    expect(verifyGate(repoPath)).toContain('python-sast@quick');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies brakeman plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-brakeman');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'brakeman', { skipCi: true });

    expect(result.pluginId).toBe('brakeman');
    expect(result.stageId).toBe('rails-sast');
    expect(result.docsPath).toBe('.har/stages/BRAKEMAN.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'BRAKEMAN.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'rails-sast.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'rails-sast')).toMatchObject({
      id: 'rails-sast',
      kind: 'test',
      script: 'stages/rails-sast.sh',
    });
    expect(verifyGate(repoPath)).toContain('rails-sast@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies opengrep plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-opengrep');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'opengrep', { skipCi: true });

    expect(result.pluginId).toBe('opengrep');
    expect(result.stageId).toBe('opengrep-scan');
    expect(result.docsPath).toBe('.har/stages/OPENGREP.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'OPENGREP.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'opengrep-scan.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'opengrep-scan')).toMatchObject({
      id: 'opengrep-scan',
      kind: 'test',
      script: 'stages/opengrep-scan.sh',
    });
    expect(verifyGate(repoPath)).toContain('opengrep-scan@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies checkov plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-checkov');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'checkov', { skipCi: true });

    expect(result.pluginId).toBe('checkov');
    expect(result.stageId).toBe('iac-scan');
    expect(result.docsPath).toBe('.har/stages/CHECKOV.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'CHECKOV.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'iac-scan.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'iac-scan')).toMatchObject({
      id: 'iac-scan',
      kind: 'test',
      script: 'stages/iac-scan.sh',
    });
    expect(verifyGate(repoPath)).toContain('iac-scan@quick');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies grype plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-grype');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'grype', { skipCi: true });

    expect(result.pluginId).toBe('grype');
    expect(result.stageId).toBe('grype-scan');
    expect(result.docsPath).toBe('.har/stages/GRYPE.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'GRYPE.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'grype-scan.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'grype-scan')).toMatchObject({
      id: 'grype-scan',
      kind: 'test',
      script: 'stages/grype-scan.sh',
    });
    expect(verifyGate(repoPath)).toContain('grype-scan@quick');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies trufflehog plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-trufflehog');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'trufflehog', { skipCi: true });

    expect(result.pluginId).toBe('trufflehog');
    expect(result.stageId).toBe('secrets-trufflehog');
    expect(result.docsPath).toBe('.har/stages/TRUFFLEHOG.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'TRUFFLEHOG.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'secrets-trufflehog.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'secrets-trufflehog')).toMatchObject({
      id: 'secrets-trufflehog',
      kind: 'test',
      script: 'stages/secrets-trufflehog.sh',
    });
    expect(verifyGate(repoPath)).toContain('secrets-trufflehog@quick');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies wiz plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-wiz');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'wiz', { skipCi: true });

    expect(result.pluginId).toBe('wiz');
    expect(result.stageId).toBe('wiz-scan');
    expect(result.docsPath).toBe('.har/stages/WIZ.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'WIZ.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'wiz-scan.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'wiz-scan')).toMatchObject({
      id: 'wiz-scan',
      kind: 'test',
      script: 'stages/wiz-scan.sh',
    });
    expect(verifyGate(repoPath)).toContain('wiz-scan@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies snyk plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-snyk');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'snyk', { skipCi: true });

    expect(result.pluginId).toBe('snyk');
    expect(result.stageId).toBe('snyk-scan');
    expect(result.docsPath).toBe('.har/stages/SNYK.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'SNYK.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'snyk-scan.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'snyk-scan')).toMatchObject({
      id: 'snyk-scan',
      kind: 'test',
      script: 'stages/snyk-scan.sh',
    });
    expect(verifyGate(repoPath)).toContain('snyk-scan@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies gosec plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-gosec');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'gosec', { skipCi: true });

    expect(result.pluginId).toBe('gosec');
    expect(result.stageId).toBe('go-sast');
    expect(result.docsPath).toBe('.har/stages/GOSEC.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'GOSEC.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'go-sast.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'go-sast')).toMatchObject({
      id: 'go-sast',
      kind: 'test',
      script: 'stages/go-sast.sh',
    });
    expect(verifyGate(repoPath)).toContain('go-sast@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies actionlint plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-actionlint');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'actionlint', { skipCi: true });

    expect(result.pluginId).toBe('actionlint');
    expect(result.stageId).toBe('workflow-lint');
    expect(result.docsPath).toBe('.har/stages/ACTIONLINT.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'ACTIONLINT.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'workflow-lint.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'workflow-lint')).toMatchObject({
      id: 'workflow-lint',
      kind: 'test',
      script: 'stages/workflow-lint.sh',
    });
    expect(verifyGate(repoPath)).toContain('workflow-lint@quick');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies lighthouse plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-lighthouse');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'lighthouse', { skipCi: true });

    expect(result.pluginId).toBe('lighthouse');
    expect(result.stageId).toBe('web-audit');
    expect(result.docsPath).toBe('.har/stages/LIGHTHOUSE.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'LIGHTHOUSE.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'web-audit.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'web-audit')).toMatchObject({
      id: 'web-audit',
      kind: 'test',
      script: 'stages/web-audit.sh',
    });
    expect(verifyGate(repoPath)).toContain('web-audit@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies knip plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-knip');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'knip', { skipCi: true });

    expect(result.pluginId).toBe('knip');
    expect(result.stageId).toBe('unused-code');
    expect(result.docsPath).toBe('.har/stages/KNIP.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'KNIP.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'unused-code.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'unused-code')).toMatchObject({
      id: 'unused-code',
      kind: 'test',
      script: 'stages/unused-code.sh',
    });
    expect(verifyGate(repoPath)).toContain('unused-code@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('applies cloudsmith plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-cloudsmith');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'cloudsmith', { skipCi: true });

    expect(result.pluginId).toBe('cloudsmith');
    expect(result.stageId).toBe('package-policy');
    expect(result.docsPath).toBe('.har/stages/CLOUDSMITH.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'CLOUDSMITH.md'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'package-policy.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'package-policy')).toMatchObject({
      id: 'package-policy',
      kind: 'test',
      script: 'stages/package-policy.sh',
    });
    expect(verifyGate(repoPath)).toContain('package-policy@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);
  });

  it('sonarcloud keeps an existing sonar-project.properties', () => {
    const repoPath = makeTempRepo('har-sonarcloud-existing');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    const props = path.join(repoPath, 'sonar-project.properties');
    fs.writeFileSync(props, 'sonar.organization=acme\nsonar.projectKey=acme_app\n');

    applyPlugin(repoPath, 'sonarcloud', { skipCi: true });

    expect(fs.readFileSync(props, 'utf8')).toBe('sonar.organization=acme\nsonar.projectKey=acme_app\n');
  });

  it('marks the stages of plugins installed before "reuse": false, and only those', () => {
    const repoPath = makeTempRepo('har-plugin-reuse-sync');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    applyPlugin(repoPath, 'ticket-review', { skipCi: true });
    applyPlugin(repoPath, 'sonarcloud', { skipCi: true });
    applyPlugin(repoPath, 'gitleaks', { skipCi: true });
    const registryPath = path.join(repoPath, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    // As an older HAR installed them: no reuse key; the team set code-quality to true on purpose.
    for (const stage of registry.stages) delete stage.reuse;
    registry.stages.find((stage: { id: string }) => stage.id === 'code-quality').reuse = true;
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n');

    expect(syncBundledPluginStageReuse(repoPath)).toEqual(['ticket-review']);
    const reuseOf = (id: string) => readStageRegistry(repoPath).stages.find((stage) => stage.id === id)?.reuse;
    expect(reuseOf('ticket-review')).toBe(false);
    expect(reuseOf('code-quality')).toBe(true);
    expect(reuseOf('secrets-scan')).toBeUndefined();
    // Nothing left to do the second time.
    expect(syncBundledPluginStageReuse(repoPath)).toEqual([]);
  });

  it('applies qodo plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-qodo');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'qodo', { skipCi: true });

    expect(result.pluginId).toBe('qodo');
    expect(result.stageId).toBe('local-review');
    expect(result.docsPath).toBe('.har/stages/QODO.md');
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'QODO.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'local-review.cjs'))).toBe(true);
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'local-review.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'local-review')).toMatchObject({
      id: 'local-review',
      kind: 'test',
      script: 'stages/local-review.sh',
      tier: 'full',
      reuse: false,
    });
    expect(verifyGate(repoPath)).toContain('local-review@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);

    const entry = readPluginLedger(repoPath)?.plugins.find((p) => p.id === 'qodo');
    expect(entry?.sessionNotes?.join('\n')).toMatch(/qodo login/);
    expect(entry?.sessionNotes?.join('\n')).not.toMatch(/\bPR\b|pull request/i);
  });

  it('applies ticket-review plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-ticket-review');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'ticket-review', { skipCi: true });

    expect(result.pluginId).toBe('ticket-review');
    expect(result.stageId).toBe('ticket-review');
    expect(result.docsPath).toBe('.har/stages/TICKET-REVIEW.md');
    for (const file of ['ticket-review.sh', 'ticket-review.cjs', 'TICKET-REVIEW.md']) {
      expect(fs.existsSync(path.join(repoPath, '.har', 'stages', file))).toBe(true);
    }
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'ticket-review.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'ticket-review')).toMatchObject({
      id: 'ticket-review',
      kind: 'custom',
      script: 'stages/ticket-review.sh',
      tier: 'full',
      acceptsArgs: ['--refresh', '--confirm'],
    });
    expect(registry.verificationStages).toBeUndefined();
    expect(verifyGate(repoPath)).toContain('ticket-review@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);

    // Session notes are copied into the ledger so launch can show them.
    const entry = readPluginLedger(repoPath)?.plugins.find((p) => p.id === 'ticket-review');
    expect(entry?.sessionNotes?.length).toBeGreaterThan(0);
    const notes = collectPluginSessionNotes(repoPath);
    expect(notes).toEqual([{ pluginId: 'ticket-review', notes: entry?.sessionNotes }]);
    expect(notes[0].notes.join('\n')).toMatch(/har env run-stage <slot> ticket-review/);
    expect(notes[0].notes.join('\n')).not.toMatch(/\bPR\b|pull request/i);
    expect(collectPluginSessionNotes(repoPath, 3)[0].notes.join('\n')).toMatch(/har env run-stage 3 ticket-review/);
  });

  it('applies coderabbit plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-coderabbit');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, 'coderabbit', { skipCi: true });

    expect(result.pluginId).toBe('coderabbit');
    expect(result.stageId).toBe('code-review');
    expect(result.docsPath).toBe('.har/stages/CODERABBIT.md');
    for (const file of ['code-review.sh', 'code-review.cjs', 'CODERABBIT.md']) {
      expect(fs.existsSync(path.join(repoPath, '.har', 'stages', file))).toBe(true);
    }
    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'code-review.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'code-review')).toMatchObject({
      id: 'code-review',
      kind: 'test',
      script: 'stages/code-review.sh',
      tier: 'full',
      reuse: false,
      timeoutMs: 1800000,
    });
    expect(verifyGate(repoPath)).toContain('code-review@full');
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);

    const entry = readPluginLedger(repoPath)?.plugins.find((p) => p.id === 'coderabbit');
    expect(entry).toMatchObject({ source: 'bundled', stageIds: ['code-review'] });
    // The stage runs CodeRabbit itself: nothing for the agent to do at launch.
    expect(collectPluginSessionNotes(repoPath)).toEqual([]);
  });

  it('a bundled install whose ledger entry predates sessionNotes reads them from the bundled manifest', () => {
    const repoPath = makeTempRepo('har-old-notes');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    applyPlugin(repoPath, 'ticket-review');
    const ledgerPath = path.join(repoPath, '.har', 'plugins.json');
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    const entry = ledger.plugins.find((p: { id: string }) => p.id === 'ticket-review');
    const bundled = entry.sessionNotes;
    delete entry.sessionNotes;
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger));

    expect(collectPluginSessionNotes(repoPath)).toEqual([{ pluginId: 'ticket-review', notes: bundled }]);

    // An explicit empty list in the ledger is kept as is.
    entry.sessionNotes = [];
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger));
    expect(collectPluginSessionNotes(repoPath)).toEqual([]);
  });

  it('plugins without sessionNotes add nothing to launch', () => {
    const repoPath = makeTempRepo('har-no-notes');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    applyPlugin(repoPath, 'semgrep', { skipCi: true });
    expect(collectPluginSessionNotes(repoPath)).toEqual([]);
  });

  it('applies cypress plugin to a scaffolded harness', () => {
    const repoPath = makeTempRepo('har-cypress');
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
    );
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'default' });

    const result = applyPlugin(repoPath, 'cypress', { skipCi: true });

    expect(result.pluginId).toBe('cypress');
    expect(result.stageId).toBe('cypress-e2e');
    expect(result.docsPath).toBe('.har/stages/CYPRESS.md');
    expect(result.nextSteps.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'cypress-e2e.sh'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'CYPRESS.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, 'cypress.config.js'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, 'cypress', 'e2e', 'smoke.cy.js'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, 'cypress', 'e2e', 'api.cy.js'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.github', 'workflows', 'cypress.yml'))).toBe(false);

    const stat = fs.statSync(path.join(repoPath, '.har', 'stages', 'cypress-e2e.sh'));
    expect(stat.mode & 0o111).not.toBe(0);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.find((s) => s.id === 'cypress-e2e')).toMatchObject({
      id: 'cypress-e2e',
      kind: 'test',
      script: 'stages/cypress-e2e.sh',
    });
    expect(verifyGate(repoPath)).toEqual(
      expect.arrayContaining([
        'typecheck@quick',
        'api-health@quick',
        'unit-tests@full',
        'lint@full',
        'readiness@full',
        'cypress-e2e@full',
      ]),
    );
    expect(findPhantomVerificationStageIds(registry)).toEqual([]);

    const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.scripts['test:cypress']).toBe('cypress run');
    expect(pkg.devDependencies.cypress).toBe('^16.1.1');

    const ledger = readPluginLedger(repoPath);
    expect(ledger?.plugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'cypress',
          source: 'bundled',
          stageIds: ['cypress-e2e'],
        }),
      ]),
    );
  });

  it('every shipped plugin manifest passes schema validation', () => {
    const ids = listPluginIds();
    expect(ids).toEqual(
      expect.arrayContaining(['playwright', 'rocketsim', 'gitleaks', 'trivy', 'osv-scanner', 'semgrep', 'sonarcloud', 'cypress', 'ticket-review', 'hadolint', 'shellcheck', 'codeql', 'wiz', 'snyk', 'gosec', 'knip', 'cloudsmith', 'zap', 'coderabbit', 'zizmor', 'nuclei', 'bandit', 'checkov', 'grype', 'trufflehog', 'brakeman', 'opengrep', 'actionlint', 'axe', 'lighthouse']),
    );

    for (const id of ids) {
      const manifest = readPluginManifest(id);
      expect(manifest.nextSteps.length).toBeGreaterThan(0);
      expect(manifest.docsPath).toMatch(/^\.har\//);
      expect(manifest.files.map((f) => f.dest)).toContain(manifest.docsPath);
      expect(manifest.verificationStages).toContain(primaryStageId(manifest));
    }
  });

  it('writes .har/plugins.json ledger on apply', () => {
    const repoPath = makeTempRepo('har-plugin-ledger');
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
    );
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    applyPlugin(repoPath, 'gitleaks', { skipCi: true });

    const ledger = readPluginLedger(repoPath);
    expect(ledger?.profile).toBe('cli');
    expect(ledger?.bundles).toEqual(expect.arrayContaining(['shared-kernel', 'runtime-cli']));
    expect(ledger?.plugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'gitleaks',
          source: 'bundled',
          stageIds: ['secrets-scan'],
        }),
      ]),
    );
  });

  it('applies a multi-stage plugin from a local path', () => {
    const pluginDir = makeTempRepo('har-multi-plugin-src');
    fs.writeFileSync(
      path.join(pluginDir, 'template.manifest.json'),
      JSON.stringify(
        {
          id: 'dual-check',
          verificationStages: ['check-a', 'check-b'],
          stages: [
            {
              id: 'check-a',
              kind: 'test',
              description: 'Check A',
              script: 'stages/check-a.sh',
              requiresAgentId: true,
            },
            {
              id: 'check-b',
              kind: 'test',
              description: 'Check B',
              script: 'stages/check-b.sh',
              requiresAgentId: true,
            },
          ],
          files: [
            { src: 'stages/check-a.sh', dest: '.har/stages/check-a.sh', executable: true },
            { src: 'stages/check-b.sh', dest: '.har/stages/check-b.sh', executable: true },
            { src: 'stages/DUAL.md', dest: '.har/stages/DUAL.md' },
          ],
          nextSteps: ['./.har/stages/check-a.sh 1'],
          docsPath: '.har/stages/DUAL.md',
        },
        null,
        2,
      ) + '\n',
    );
    fs.mkdirSync(path.join(pluginDir, 'stages'));
    for (const name of ['check-a.sh', 'check-b.sh']) {
      fs.writeFileSync(
        path.join(pluginDir, 'stages', name),
        '#!/usr/bin/env bash\necho "{}"\n',
      );
    }
    fs.writeFileSync(path.join(pluginDir, 'stages', 'DUAL.md'), '# Dual\n');

    const repoPath = makeTempRepo('har-multi-plugin-dst');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = applyPlugin(repoPath, pluginDir, { spec: pluginDir });
    expect(result.pluginId).toBe('dual-check');
    expect(result.source).toBe('path');
    expect(result.stageIds).toEqual(['check-a', 'check-b']);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'check-a.sh'))).toBe(true);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'check-b.sh'))).toBe(true);

    const registry = readStageRegistry(repoPath);
    expect(registry.stages.some((s) => s.id === 'check-a')).toBe(true);
    expect(registry.stages.some((s) => s.id === 'check-b')).toBe(true);
    expect(verifyGate(repoPath).map((entry) => entry.split('@')[0])).toEqual(
      expect.arrayContaining(['check-a', 'check-b']),
    );

    const ledger = readPluginLedger(repoPath);
    expect(ledger?.plugins.some((p) => p.id === 'dual-check' && p.source === 'path')).toBe(true);
  });

  it('composes profiles from ordered runtime bundles', () => {
    expect(readProfileManifest('default').bundles.map((b) => b.id)).toEqual([
      'shared-kernel',
      'pm2-runtime',
      'runtime-default',
    ]);
    expect(readProfileManifest('cli').bundles.map((b) => b.id)).toEqual([
      'shared-kernel',
      'runtime-cli',
    ]);
    expect(readProfileManifest('ios').bundles.map((b) => b.id)).toEqual([
      'shared-kernel',
      'runtime-ios',
    ]);

    const web = makeTempRepo('har-cap-web');
    scaffoldHarnessBoilerplate(web, { force: true, profile: 'default' });
    expect(harnessUsesPm2(web)).toBe(true);
    expect(harnessAllocatesAppPorts(web)).toBe(true);
    expect(harnessUsesSimulator(web)).toBe(false);
    expect(readPluginLedger(web)?.bundles).toEqual([
      'shared-kernel',
      'pm2-runtime',
      'runtime-default',
    ]);

    const cli = makeTempRepo('har-cap-cli');
    scaffoldHarnessBoilerplate(cli, { force: true, profile: 'cli' });
    expect(harnessUsesPm2(cli)).toBe(false);
    expect(fs.existsSync(path.join(cli, '.har', 'ecosystem.agent.template.cjs'))).toBe(false);

    const ios = makeTempRepo('har-cap-ios');
    scaffoldHarnessBoilerplate(ios, { force: true, profile: 'ios' });
    expect(harnessUsesSimulator(ios)).toBe(true);
    expect(harnessUsesPm2(ios)).toBe(false);
  });

  it('fails on second apply without force', () => {
    const repoPath = makeTempRepo('har-playwright-idempotent');
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
    );
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    applyPlugin(repoPath, 'playwright', { skipCi: true });

    expect(() => applyPlugin(repoPath, 'playwright')).toThrow(/already/);
  });

  it('does not scaffold CLAUDE.md during boilerplate copy (installed via instruction-files)', () => {
    const repoPath = makeTempRepo('har-claude-md');
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ name: 'my-app', version: '1.0.0' }, null, 2) + '\n',
    );
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    expect(fs.existsSync(path.join(repoPath, 'CLAUDE.md'))).toBe(false);
  });

  it('requires an existing harness', () => {
    const repoPath = makeTempRepo('har-no-harness');
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
    );

    expect(() => applyPlugin(repoPath, 'playwright')).toThrow(/har onboard/);
  });

  it('CLI add-plugin applies playwright plugin', () => {
    const repoPath = makeTempRepo('har-playwright-cli');
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
    );
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    execFileSync(
      process.execPath,
      [
        path.join(__dirname, '..', 'dist', 'index.js'),
        'env',
        'add-plugin',
        'playwright',
        '--repo',
        repoPath,
        '--skip-ci',
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    );

    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'browser-e2e.sh'))).toBe(true);
    const registry = readStageRegistry(repoPath);
    expect(registry.stages.some((s) => s.id === 'browser-e2e')).toBe(true);
  });

  it('CLI add-plugin skips CI workflow by default and copies it with --with-ci', () => {
    const workflowPath = ['.github', 'workflows', 'playwright.yml'];

    const defaultRepo = makeTempRepo('har-playwright-cli-noci');
    fs.writeFileSync(
      path.join(defaultRepo, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
    );
    scaffoldHarnessBoilerplate(defaultRepo, { force: true, profile: 'cli' });
    execFileSync(
      process.execPath,
      [
        path.join(__dirname, '..', 'dist', 'index.js'),
        'env',
        'add-plugin',
        'playwright',
        '--repo',
        defaultRepo,
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    );
    expect(fs.existsSync(path.join(defaultRepo, ...workflowPath))).toBe(false);

    const ciRepo = makeTempRepo('har-playwright-cli-withci');
    fs.writeFileSync(
      path.join(ciRepo, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
    );
    scaffoldHarnessBoilerplate(ciRepo, { force: true, profile: 'cli' });
    execFileSync(
      process.execPath,
      [
        path.join(__dirname, '..', 'dist', 'index.js'),
        'env',
        'add-plugin',
        'playwright',
        '--repo',
        ciRepo,
        '--with-ci',
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    );
    expect(fs.existsSync(path.join(ciRepo, ...workflowPath))).toBe(true);
  });

  it('CLI add-stage <plugin> still works as deprecated alias', () => {
    const repoPath = makeTempRepo('har-playwright-cli-alias');
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2) + '\n',
    );
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });

    const result = spawnSync(
      process.execPath,
      [
        path.join(__dirname, '..', 'dist', 'index.js'),
        'env',
        'add-stage',
        'playwright',
        '--repo',
        repoPath,
        '--skip-ci',
      ],
      { encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/deprecated/);
    expect(fs.existsSync(path.join(repoPath, '.har', 'stages', 'browser-e2e.sh'))).toBe(true);
  });
});
