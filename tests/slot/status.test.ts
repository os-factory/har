import * as crypto from 'crypto';
import * as fs from 'fs';
import { spawnSync } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { collectEnvironmentStatus, renderEnvironmentStatusText, slotBase, slotLocation } from '../../src/core/slot-status';
import { createRun, finishRun } from '../../src/core/runs';
import { writeSlotRegistry } from '../../src/core/slot-registry';
import type { HarSlotMode } from '../../src/harness/schema';

function makeRepo(): string {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-slot-status-'));
  const harDir = path.join(repoPath, '.har');
  fs.mkdirSync(harDir, { recursive: true });
  fs.writeFileSync(
    path.join(harDir, 'manifest.json'),
    JSON.stringify({ version: '1', generatorVersion: '0.1.0', profile: 'cli' }),
  );
  fs.writeFileSync(
    path.join(harDir, 'stages.json'),
    JSON.stringify({
      version: '1',
      agentSlots: { min: 1, max: 2 },
      stages: [],
    }),
  );
  fs.writeFileSync(
    path.join(harDir, 'harness.env'),
    'export HARNESS_PROJECT_NAME="test-project"\nexport HARNESS_AGENT_SLOT_MIN=1\nexport HARNESS_AGENT_SLOT_MAX=2\n',
  );
  return repoPath;
}

function writeSession(
  repoPath: string,
  input: { workDir: string; createdAt: string; mode?: HarSlotMode },
): void {
  const mode = input.mode ?? 'worktree';
  writeSlotRegistry(repoPath, {
    agentId: 1,
    projectName: 'test-project',
    mode,
    workDir: input.workDir,
    worktreePath: mode === 'worktree' ? input.workDir : undefined,
    suffix: mode === 'worktree' ? 'new2' : undefined,
    createdAt: input.createdAt,
    status: 'active',
    notifyControl: false,
  });
}

/** A finished run record, as finishRun leaves it on disk. */
function writeRun(
  repoPath: string,
  input: {
    stageId: string;
    startedAt: string;
    workDir: string;
    status?: 'pass' | 'fail';
    buildPass?: boolean;
  },
): string {
  const runId = crypto.randomUUID();
  const status = input.status ?? 'pass';
  const relativePath = path.join(input.startedAt.slice(0, 10), `${runId}.json`);
  const file = path.join(repoPath, '.har', 'runs', relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      runId,
      repoPath,
      stageId: input.stageId,
      kind: input.stageId,
      agentId: 1,
      status,
      startedAt: input.startedAt,
      finishedAt: input.startedAt,
      trigger: 'cli',
      relativePath,
      workDir: input.workDir,
      result: {
        status,
        data:
          input.buildPass === undefined
            ? undefined
            : {
                verification: {
                  stages: [{ name: 'build', pass: input.buildPass }],
                },
              },
      },
    }),
  );
  return runId;
}

describe('slot status', () => {
  it('collectEnvironmentStatus returns slots for configured range', () => {
    const repoPath = makeRepo();
    writeSession(repoPath, {
      workDir: repoPath,
      mode: 'root',
      createdAt: new Date(Date.now() - 1000).toISOString(),
    });

    createRun({ repoPath, trigger: 'mcp' }, { stageId: 'verify', agentId: 1 });

    const status = collectEnvironmentStatus(repoPath);
    expect(status.slots.length).toBe(2);
    expect(status.slots[0].agentId).toBe(1);
    expect(status.slots[0].harnessUsage).toBe('mcp');
  });

  it('shows the repo, and whether a slot is the main checkout or a worktree', () => {
    const repoPath = makeRepo();
    for (const args of [
      ['init', '-q', '-b', 'feat/x'],
      ['remote', 'add', 'origin', 'https://me:secret@github.com/os-factory/har.git'],
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'],
    ]) spawnSync('git', args, { cwd: repoPath });
    writeSession(repoPath, { workDir: repoPath, mode: 'root', createdAt: new Date().toISOString() });
    const text = renderEnvironmentStatusText(collectEnvironmentStatus(repoPath));
    expect(text).toContain('Repo: os-factory/har\n');
    expect(text).toContain('branch:      feat/x');
    expect(text).toContain('location:    main checkout\n');
    expect(text).not.toContain('secret');

    const slot = { agentId: 1, active: true, harnessUsage: 'cli' as const, branch: 'main-1a2b', baseBranch: 'main' };
    expect(slotLocation({ ...slot, mode: 'worktree' })).toBe('worktree');
    expect(slotBase({ ...slot, mode: 'worktree' })).toBe('main');
    expect(slotLocation({ ...slot, worktreePath: '/w' })).toBe('worktree');
    expect(slotLocation({ ...slot, mode: 'external' })).toBe('external worktree');
    expect(slotBase({ ...slot, mode: 'root' })).toBeUndefined();
  });

  describe('running stage', () => {
    const started = (repoPath: string) =>
      createRun({ repoPath, trigger: 'cli' }, { stageId: 'verify', kind: 'verify', agentId: 1 });
    const running = (repoPath: string) => collectEnvironmentStatus(repoPath).slots[0].running;
    const writeProgress = (repoPath: string, pid: number) => {
      fs.mkdirSync(path.join(repoPath, '.har', 'logs'), { recursive: true });
      fs.writeFileSync(
        path.join(repoPath, '.har', 'logs', 'verify-agent-1.json'),
        JSON.stringify({ pid, stage: 'lint', done: 2, total: 5 }),
      );
    };

    it('is the unfinished run, until it finishes', () => {
      const repoPath = makeRepo();
      const run = started(repoPath);
      expect(running(repoPath)).toEqual({ stageId: 'verify', startedAt: run.startedAt });
      finishRun(repoPath, run.runId, { status: 'pass' });
      expect(running(repoPath)).toBeUndefined();
    });

    it('carries verify progress only while the runner is alive', () => {
      const repoPath = makeRepo();
      const run = started(repoPath);
      writeProgress(repoPath, process.pid);
      expect(running(repoPath)).toMatchObject({ step: 'lint', done: 2, total: 5 });
      writeProgress(repoPath, spawnSync('true').pid);
      expect(running(repoPath)).toEqual({ stageId: 'verify', startedAt: run.startedAt });
    });

    it('drops an unfinished run left by a killed process', () => {
      const repoPath = makeRepo();
      started(repoPath);
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
      try {
        expect(running(repoPath)).toBeUndefined();
        writeProgress(repoPath, process.pid);
        expect(running(repoPath)).toMatchObject({ step: 'lint' });
      } finally {
        jest.restoreAllMocks();
      }
    });
  });

  describe('last run of the current session only (#601)', () => {
    const previousDir = '/worktrees/project-har-agent-1-old1';
    const currentDir = '/worktrees/project-har-agent-1-new2';

    function repoWithPreviousSession(): string {
      const repoPath = makeRepo();
      writeRun(repoPath, {
        stageId: 'launch',
        startedAt: '2026-09-01T09:00:00.000Z',
        workDir: previousDir,
      });
      writeRun(repoPath, {
        stageId: 'verify',
        startedAt: '2026-09-01T10:00:00.000Z',
        workDir: previousDir,
        buildPass: true,
      });
      writeRun(repoPath, {
        stageId: 'teardown',
        startedAt: '2026-09-01T11:00:00.000Z',
        workDir: previousDir,
      });
      return repoPath;
    }

    it('a freshly launched slot shows no verify from the previous session', () => {
      const repoPath = repoWithPreviousSession();
      // The launch run starts a few seconds before the session is recorded.
      const launchId = writeRun(repoPath, {
        stageId: 'launch',
        startedAt: '2026-09-02T08:00:00.000Z',
        workDir: currentDir,
      });
      writeSession(repoPath, {
        workDir: currentDir,
        createdAt: '2026-09-02T08:00:05.000Z',
      });

      const status = collectEnvironmentStatus(repoPath);
      const slot = status.slots[0];
      expect(slot.lastVerifyStatus).toBeUndefined();
      expect(slot.lastBuildPass).toBeUndefined();
      expect(slot.lastRunId).toBe(launchId);
      expect(slot.lastRunAt).toBe('2026-09-02T08:00:00.000Z');
      expect(renderEnvironmentStatusText(status)).not.toContain('last verify');
    });

    it('shows the verify run once the new session has one', () => {
      const repoPath = repoWithPreviousSession();
      writeSession(repoPath, {
        workDir: currentDir,
        createdAt: '2026-09-02T08:00:05.000Z',
      });
      const verifyId = writeRun(repoPath, {
        stageId: 'verify',
        startedAt: '2026-09-02T09:00:00.000Z',
        workDir: currentDir,
        status: 'fail',
        buildPass: false,
      });

      const status = collectEnvironmentStatus(repoPath);
      const slot = status.slots[0];
      expect(slot.lastVerifyStatus).toBe('fail');
      expect(slot.lastBuildPass).toBe(false);
      expect(slot.lastRunId).toBe(verifyId);
      expect(renderEnvironmentStatusText(status)).toContain('last verify: fail');
    });

    it('a root-mode session ignores runs from before it started in the same dir', () => {
      const repoPath = makeRepo();
      writeRun(repoPath, {
        stageId: 'verify',
        startedAt: '2026-09-01T10:00:00.000Z',
        workDir: repoPath,
        buildPass: true,
      });
      writeSession(repoPath, {
        workDir: repoPath,
        mode: 'root',
        createdAt: '2026-09-02T08:00:00.000Z',
      });

      const slot = collectEnvironmentStatus(repoPath).slots[0];
      expect(slot.lastVerifyStatus).toBeUndefined();
      expect(slot.lastRunId).toBeUndefined();
    });

    it('a slot with no session record attributes no run', () => {
      const repoPath = repoWithPreviousSession();

      const slot = collectEnvironmentStatus(repoPath).slots[0];
      expect(slot.lastVerifyStatus).toBeUndefined();
      expect(slot.lastBuildPass).toBeUndefined();
      expect(slot.lastRunId).toBeUndefined();
      expect(slot.harnessUsage).toBe('none');
    });
  });
});
