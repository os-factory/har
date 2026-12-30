import { readVerifyLineProgram } from '../src/harness/verify-line';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { detectPlugins, listWorkspacePackages, matchPluginDetect } from '../src/harness/plugin-detect';
import { comparePluginToTemplate } from '../src/harness/plugin-drift';
import { readPluginLedger } from '../src/harness/plugin-ledger';
import {
  applyPlugin,
  isHarnessOwnedPluginFile,
  listPluginIds,
  PluginDetectSchema,
  readPluginManifest,
} from '../src/harness/plugins';

let repo: string;

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'har-plugin-detect-'));
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

function write(rel: string, content = ''): void {
  const file = path.join(repo, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe('plugin detect rules (#661)', () => {
  it('every bundled plugin manifest with a detect rule parses', () => {
    // readPluginManifest validates detect; a plugin without one is never added on its own.
    const withDetect = listPluginIds().filter((id) => readPluginManifest(id).detect !== undefined);
    expect(withDetect).toEqual(expect.arrayContaining(['playwright', 'gitleaks', 'semgrep', 'trivy']));
  });

  it('rejects absolute or escaping paths and empty rules', () => {
    expect(PluginDetectSchema.safeParse({ paths: ['/etc/passwd'] }).success).toBe(false);
    expect(PluginDetectSchema.safeParse({ paths: ['../other/repo'] }).success).toBe(false);
    expect(PluginDetectSchema.safeParse({}).success).toBe(false);
    expect(PluginDetectSchema.safeParse({ paths: ['.semgrep'] }).success).toBe(true);
  });

  it('matches files, directories and package.json dependencies, and reports each', () => {
    write('.semgrep/rules.yml');
    write('package.json', JSON.stringify({ devDependencies: { cypress: '^13.0.0' } }));
    expect(matchPluginDetect(repo, { paths: ['.semgrep', '.semgrep.yml'] })).toEqual(['.semgrep']);
    expect(matchPluginDetect(repo, { packageDependencies: ['cypress', 'playwright'] })).toEqual([
      'cypress in package.json',
    ]);
  });

  it('matches a file whose text matches a contents pattern', () => {
    const rule = { contents: [{ path: '.npmrc', pattern: '^\\s*registry\\s*=\\s*https://npm\\.cloudsmith\\.io/' }] };
    expect(PluginDetectSchema.safeParse(rule).success).toBe(true);
    expect(PluginDetectSchema.safeParse({ contents: [{ path: '.npmrc', pattern: '(' }] }).success).toBe(false);
    expect(matchPluginDetect(repo, rule)).toEqual([]);
    write('.npmrc', '@acme:registry=https://npm.cloudsmith.io/acme/private/\n');
    expect(matchPluginDetect(repo, rule)).toEqual([]);
    write('.npmrc', 'save-exact=true\nregistry=https://npm.cloudsmith.io/acme/npm/\n');
    expect(matchPluginDetect(repo, rule)).toEqual(['.npmrc']);
    expect(detectPlugins(repo).map((plugin) => plugin.id)).toContain('cloudsmith');
  });

  it('detects a tool that only an npm workspace package depends on', () => {
    write('package.json', JSON.stringify({ private: true, workspaces: ['apps/*'] }));
    write('apps/web/package.json', JSON.stringify({ devDependencies: { '@wdio/cli': '^9.0.0' } }));
    write('apps/api/package.json', JSON.stringify({ dependencies: { express: '^5.0.0' } }));
    expect(listWorkspacePackages(repo)).toEqual(['apps/api', 'apps/web']);
    expect(detectPlugins(repo).find((plugin) => plugin.id === 'webdriverio')?.reasons).toEqual([
      '@wdio/cli in apps/web/package.json',
    ]);
  });

  it('reads pnpm-workspace.yaml and checks config files in each workspace package, skipping excluded ones', () => {
    write('package.json', JSON.stringify({ private: true }));
    write('pnpm-workspace.yaml', "packages:\n  - 'example-project/*'\n  - '!example-project/legacy'\n");
    write('example-project/react-app/package.json', '{}');
    write('example-project/react-app/playwright.config.ts');
    write('example-project/legacy/package.json', JSON.stringify({ devDependencies: { cypress: '^13.0.0' } }));
    write('example-project/no-package/cypress.config.ts');
    expect(listWorkspacePackages(repo)).toEqual(['example-project/react-app']);
    expect(matchPluginDetect(repo, { paths: ['playwright.config.ts'], packageDependencies: ['cypress'] })).toEqual([
      'example-project/react-app/playwright.config.ts',
    ]);
  });

  it('reads the Yarn workspaces object and ** patterns, and never walks node_modules', () => {
    write('package.json', JSON.stringify({ workspaces: { packages: ['./packages/**'] } }));
    write('packages/ui/button/package.json', JSON.stringify({ devDependencies: { cypress: '^13.0.0' } }));
    write('packages/node_modules/dep/package.json', JSON.stringify({ devDependencies: { cypress: '^13.0.0' } }));
    write('tools/script/package.json', JSON.stringify({ devDependencies: { cypress: '^13.0.0' } }));
    expect(listWorkspacePackages(repo)).toEqual(['packages/ui/button']);
    expect(matchPluginDetect(repo, { packageDependencies: ['cypress'] })).toEqual([
      'cypress in packages/ui/button/package.json',
    ]);
  });

  it('finds nothing in an empty repository, even with an unreadable package.json', () => {
    write('package.json', '{ not json');
    expect(detectPlugins(repo)).toEqual([]);
  });

  it('detects the tools a repository uses, with the stages they add', () => {
    write('playwright.config.ts');
    write('.gitleaks.toml');
    write('trivy.yaml');
    const detected = detectPlugins(repo);
    expect(detected.map((plugin) => plugin.id).sort()).toEqual(['gitleaks', 'playwright', 'trivy']);
    expect(detected.find((plugin) => plugin.id === 'playwright')).toEqual({
      id: 'playwright',
      stageIds: ['browser-e2e'],
      reasons: ['playwright.config.ts'],
    });
  });

  it('skips a plugin the harness already has', () => {
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    write('.gitleaks.toml');
    expect(detectPlugins(repo).map((plugin) => plugin.id)).toEqual(['gitleaks']);
    applyPlugin(repo, 'gitleaks', { existingTool: true });
    expect(detectPlugins(repo)).toEqual([]);
  });
});

describe('applyPlugin existingTool (#661)', () => {
  it('installs only the .har/ side and keeps the repository setup untouched', () => {
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    const pkg = JSON.stringify({ name: 'app', devDependencies: { '@playwright/test': '^1.50.0' } });
    write('package.json', pkg);
    write('playwright.config.ts', 'export default {};\n');

    const result = applyPlugin(repo, 'playwright', { existingTool: true, skipCi: false });

    expect(result.filesWritten.every(isHarnessOwnedPluginFile)).toBe(true);
    expect(result.filesWritten).toEqual(
      expect.arrayContaining(['.har/stages/browser-e2e.sh', '.har/stages/PLAYWRIGHT.md']),
    );
    expect(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).toBe(pkg);
    expect(fs.existsSync(path.join(repo, 'playwright.config.js'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'tests'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.github', 'workflows', 'playwright.yml'))).toBe(false);
    // BE-3857: the stage joins the `verify` line (no verificationStages list).
    expect(readVerifyLineProgram(repo)?.gate.stages.map((stage) => stage.id)).toContain('browser-e2e');
  });

  it('records the mode, so drift never asks for the tool files it left out', () => {
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    write('package.json', JSON.stringify({ name: 'app' }));
    applyPlugin(repo, 'playwright', { existingTool: true });

    expect(readPluginLedger(repo)?.plugins.find((entry) => entry.id === 'playwright')?.existingTool).toBe(true);
    const drift = comparePluginToTemplate(repo, 'playwright');
    expect(drift.missing).toEqual([]);
    expect(drift.unchanged).toEqual(['.har/stages/PLAYWRIGHT.md', '.har/stages/browser-e2e.sh']);
  });

  it('tells HAR-owned files from the tool files', () => {
    expect(isHarnessOwnedPluginFile('.har/stages/x.sh')).toBe(true);
    expect(isHarnessOwnedPluginFile('./.har/stages/x.sh')).toBe(true);
    expect(isHarnessOwnedPluginFile('.harness/x')).toBe(false);
    expect(isHarnessOwnedPluginFile('playwright.config.js')).toBe(false);
  });
});

describe('sonarcloud plugin: SonarQube in Maven and Gradle builds (BE-4083)', () => {
  const detect = () => readPluginManifest('sonarcloud').detect!;

  it('detects the Sonar settings in pom.xml, build.gradle and build.gradle.kts', () => {
    write('pom.xml', '<project><properties><sonar.projectKey>app</sonar.projectKey></properties></project>');
    write('build.gradle.kts', 'plugins { id("org.sonarqube") version "7.3.0.8198" }');
    expect(matchPluginDetect(repo, detect())).toEqual(['pom.xml', 'build.gradle.kts']);
  });

  it('does not detect a build without Sonar settings', () => {
    write('pom.xml', '<project><artifactId>app</artifactId></project>');
    write('build.gradle', 'plugins { id "java" }');
    expect(matchPluginDetect(repo, detect())).toEqual([]);
  });

  it('writes no starter sonar-project.properties when the build already configures Sonar', () => {
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    write('build.gradle', 'plugins { id "org.sonarqube" version "6.0.0.5145" }');
    const result = applyPlugin(repo, 'sonarcloud');
    expect(result.filesWritten).not.toContain('sonar-project.properties');
    expect(fs.existsSync(path.join(repo, 'sonar-project.properties'))).toBe(false);
  });

  it('writes no starter sonar-project.properties when a workspace package already configures Sonar', () => {
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    write('package.json', JSON.stringify({ private: true, workspaces: ['apps/*'] }));
    write('apps/web/package.json', '{}');
    write('apps/web/sonar-project.properties', 'sonar.projectKey=web\n');
    const result = applyPlugin(repo, 'sonarcloud');
    expect(result.filesWritten).not.toContain('sonar-project.properties');
    expect(fs.existsSync(path.join(repo, 'sonar-project.properties'))).toBe(false);
  });

  it('writes the starter sonar-project.properties when nothing configures Sonar yet', () => {
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    expect(applyPlugin(repo, 'sonarcloud').filesWritten).toContain('sonar-project.properties');
  });

  it('installs from its product name, sonarqube, under its id', () => {
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'cli' });
    expect(applyPlugin(repo, 'sonarqube').pluginId).toBe('sonarcloud');
    expect(readPluginLedger(repo)?.plugins.map((entry) => entry.id)).toContain('sonarcloud');
  });
});
