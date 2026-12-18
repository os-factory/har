import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { maintainHarness } from '../src/core/harness';
import { writeSlotRegistry } from '../src/core/slot-registry';
import { handleMcpToolCall } from '../src/mcp/server';
import { compareHarnessToTemplate, TEMPLATE_BASE_DIR } from '../src/harness/drift';
import { finalizeHarness, scaffoldHarnessBoilerplate } from '../src/harness/generator';
import {
  computeFileChecksum,
  computeHarnessChecksums,
  readManifest,
  writeManifest,
} from '../src/harness/manifest';

/**
 * Upgrade from "template v1" to the bundled template (v2) without mocking the
 * package: v1 is the bundled README.md with one line changed, recorded as the
 * stored base and template checksum at the last finalize.
 */
describe('three-way template drift', () => {
  const tmpDirs: string[] = [];
  afterAll(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  const CUSTOM = '\n## Repo-specific notes\n\nOur compose stack adds pgvector and minio.\n';

  /**
   * Finalized harness whose README.md was customized (CUSTOM appended) while
   * the stock template was v1; returns the v2 line v1 lacked.
   */
  function finalizedOnV1(prefix: string, edit: (v1: string) => string = (v1) => v1 + CUSTOM) {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(repoPath);
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    finalizeHarness(repoPath, 'adapted');

    const harnessDir = path.join(repoPath, '.har');
    const basePath = path.join(harnessDir, TEMPLATE_BASE_DIR, 'README.md');
    const v2 = fs.readFileSync(basePath, 'utf8');
    const lines = v2.split('\n');
    const index = lines.findIndex((line, i) => i > 5 && line.trim().length > 20);
    const v2Line = lines[index];
    lines[index] = 'OLD STOCK LINE FROM TEMPLATE V1';
    const v1 = lines.join('\n');

    fs.writeFileSync(basePath, v1);
    fs.writeFileSync(path.join(harnessDir, 'README.md'), edit(v1));
    const manifest = readManifest(repoPath)!;
    writeManifest(repoPath, {
      ...manifest,
      fileChecksums: computeHarnessChecksums(harnessDir),
      templateChecksums: { ...manifest.templateChecksums, 'README.md': computeFileChecksum(v1) },
    });
    return { repoPath, v2Line, readme: path.join(harnessDir, 'README.md') };
  }

  it('init and finalize store the rendered stock templates outside fileChecksums', () => {
    const { repoPath } = finalizedOnV1('har-3way-base-');
    const manifest = readManifest(repoPath)!;
    expect(fs.existsSync(path.join(repoPath, '.har', TEMPLATE_BASE_DIR, 'gitignore.template'))).toBe(true);
    expect(Object.keys(manifest.fileChecksums ?? {}).some((f) => f.startsWith(TEMPLATE_BASE_DIR))).toBe(false);
    expect(compareHarnessToTemplate(repoPath).extra).not.toContain(TEMPLATE_BASE_DIR);
  });

  it('merges the v2 change into a customized file with zero conflicts', async () => {
    const { repoPath, v2Line, readme } = finalizedOnV1('har-3way-merge-');
    expect(compareHarnessToTemplate(repoPath).merged).toEqual(['README.md']);

    const result = await maintainHarness({ repoPath });

    expect(result.mergedFiles).toEqual(['README.md']);
    const merged = fs.readFileSync(readme, 'utf8');
    expect(merged).toContain(v2Line);
    expect(merged).not.toContain('OLD STOCK LINE FROM TEMPLATE V1');
    expect(merged).toContain(CUSTOM);
    expect(result.drift.conflict).toEqual([]);
    expect(result.bundle!.report.actions.filter((a) => a.file === 'README.md')).toEqual([]);
    expect(result.bundle!.report.merged).toEqual(['README.md']);
    expect(fs.readFileSync(path.join(result.bundle!.bundleDir, 'README.md'), 'utf8')).toContain(
      'Merged from upstream',
    );

    // Finalize records v2 as the base: nothing left to merge.
    await maintainHarness({ repoPath, finalize: true });
    const after = compareHarnessToTemplate(repoPath);
    expect(after.merged).toEqual([]);
    expect(after.conflict).toEqual([]);
    expect(after.files.find((f) => f.file === 'README.md')?.status).toBe('unchanged');
  });

  it('MCP har_maintain reports the files it merged (finalize too) and slots that outlived the upgrade', async () => {
    const { repoPath, v2Line, readme } = finalizedOnV1('har-3way-mcp-');
    // Harness last written by an older CLI, one slot still running.
    const manifestPath = path.join(repoPath, '.har', 'manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestPath, 'utf8')), cliVersion: '1.31.0' }, null, 2),
    );
    writeSlotRegistry(repoPath, {
      agentId: 1,
      projectName: 'fixture',
      mode: 'root',
      workDir: repoPath,
      status: 'active',
      notifyControl: false,
    });

    const response = await handleMcpToolCall('har_maintain', { repo: repoPath, finalize: true });
    const result = JSON.parse(response.content[0].text);

    expect(result.mergedFiles).toEqual(['README.md']);
    expect(fs.readFileSync(readme, 'utf8')).toContain(v2Line);
    expect(result.upgradeSlots).toMatchObject({ from: '1.31.0', slots: [{ agentId: 1, status: 'active' }] });
  });

  it('an overlapping edit stays a conflict whose diff is only the upstream delta', async () => {
    const { repoPath, v2Line, readme } = finalizedOnV1('har-3way-conflict-', (v1) =>
      v1.replace('OLD STOCK LINE FROM TEMPLATE V1', 'MY OWN WORDING') + CUSTOM,
    );

    const result = await maintainHarness({ repoPath });

    expect(result.mergedFiles).toEqual([]);
    expect(result.drift.conflict).toEqual(['README.md']);
    expect(fs.readFileSync(readme, 'utf8')).toContain('MY OWN WORDING');
    const diff = fs.readFileSync(
      path.join(result.bundle!.bundleDir, 'diffs', 'README.md.diff'),
      'utf8',
    );
    expect(diff).toContain('-OLD STOCK LINE FROM TEMPLATE V1');
    expect(diff).toContain(`+${v2Line}`);
    expect(diff).not.toContain('MY OWN WORDING');
    expect(diff).not.toContain('pgvector');
    expect(diff.split('\n').filter((l) => /^[-+][^-+]/.test(l))).toHaveLength(2);
  });

  it('.gitignore: new upstream entries merge even when both sides appended at the end (1.31 → 2.x)', async () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-3way-gitignore-'));
    tmpDirs.push(repoPath);
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    finalizeHarness(repoPath, 'adapted');
    const harnessDir = path.join(repoPath, '.har');
    const basePath = path.join(harnessDir, TEMPLATE_BASE_DIR, 'gitignore.template');
    const current = fs.readFileSync(basePath, 'utf8');
    // The 1.31.0 template: no line-gates/, session-bindings/ or trailing local/ block.
    const v131 = current
      .replace('line-gates/\n', '')
      .replace('session-bindings/\n', '')
      .replace(/\n# Personal verification pipelines[^\n]*\nlocal\/\n$/, '');
    expect(v131).not.toBe(current);
    fs.writeFileSync(basePath, v131);
    // The repo's own entries, then the local/ block ensureHarLocalIgnored appends.
    fs.writeFileSync(path.join(harnessDir, '.gitignore'), `${v131}\n# repo\nbuild-cache/\n`);
    const manifest = readManifest(repoPath)!;
    writeManifest(repoPath, {
      ...manifest,
      fileChecksums: computeHarnessChecksums(harnessDir),
      templateChecksums: { ...manifest.templateChecksums, '.gitignore': computeFileChecksum(v131) },
    });

    const result = await maintainHarness({ repoPath });

    expect(result.mergedFiles).toEqual(['.gitignore']);
    expect(result.drift.conflict).toEqual([]);
    const lines = fs.readFileSync(path.join(harnessDir, '.gitignore'), 'utf8').split('\n');
    for (const entry of ['line-gates/', 'session-bindings/', 'build-cache/']) {
      expect(lines).toContain(entry);
    }
    expect(lines.filter((line) => line === 'local/')).toHaveLength(1);
  });

  it('without a stored base falls back to the two-way diff and says so', async () => {
    const { repoPath, readme } = finalizedOnV1('har-3way-legacy-');
    fs.rmSync(path.join(repoPath, '.har', TEMPLATE_BASE_DIR), { recursive: true });
    const before = fs.readFileSync(readme, 'utf8');

    const result = await maintainHarness({ repoPath });

    expect(result.mergedFiles).toEqual([]);
    expect(fs.readFileSync(readme, 'utf8')).toBe(before);
    // Finalized file, template moved, no base: legacy upstream-updated.
    expect(result.drift.upstreamUpdated).toEqual(['README.md']);
    expect(result.drift.noMergeBase).toEqual(['README.md']);
    const report = result.bundle!.report;
    expect(report.noMergeBase).toEqual(['README.md']);
    const diff = fs.readFileSync(path.join(result.bundle!.bundleDir, 'diffs', 'README.md.diff'), 'utf8');
    // Two-way: the customization shows up as a removal.
    expect(diff).toContain('-Our compose stack adds pgvector and minio.');
    expect(fs.readFileSync(path.join(result.bundle!.bundleDir, 'README.md'), 'utf8')).toContain(
      'no stored template base',
    );

    // Finalize writes the base for the next upgrade.
    await maintainHarness({ repoPath, finalize: true });
    expect(fs.existsSync(path.join(repoPath, '.har', TEMPLATE_BASE_DIR, 'README.md'))).toBe(true);
    expect(compareHarnessToTemplate(repoPath).noMergeBase).toEqual([]);
  });

  it("reads drift in a slot's worktree as in the checkout that launched it", () => {
    // The worktree has another directory name and no .har/.base/ (ignored): drift
    // must still render the templates with the launching checkout's project name
    // and merge from its stored base, so nothing looks changed upstream.
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-3way-slot-')));
    tmpDirs.push(root);
    const repoPath = path.join(root, 'app');
    fs.mkdirSync(repoPath);
    const sh = (cwd: string, command: string) => execSync(command, { cwd, stdio: 'pipe' });
    sh(repoPath, 'git init -q -b main');
    sh(repoPath, 'git config user.email har@test.local');
    sh(repoPath, 'git config user.name har');
    scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
    finalizeHarness(repoPath, 'adapted');
    sh(repoPath, 'git add -A');
    sh(repoPath, 'git commit -q -m harness');
    const slot = path.join(root, 'main-aa71-har-agent-1-5m74');
    sh(repoPath, `git worktree add -q -b session ${slot}`);
    writeSlotRegistry(repoPath, {
      agentId: 1,
      projectName: 'app',
      mode: 'worktree',
      workDir: slot,
      worktreePath: slot,
      status: 'active',
      notifyControl: false,
    });
    expect(fs.existsSync(path.join(slot, '.har', TEMPLATE_BASE_DIR))).toBe(false);

    const inMain = compareHarnessToTemplate(repoPath);
    const inSlot = compareHarnessToTemplate(slot);

    expect(inSlot.upstreamUpdated).toEqual(inMain.upstreamUpdated);
    expect(inSlot.conflict).toEqual([]);
    expect(inSlot.noMergeBase).toEqual([]);
    expect(inSlot.files.filter((file) => file.upstreamUpdated).map((file) => file.file)).toEqual([]);
  });
});
