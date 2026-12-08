import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  getEnvironmentStatus,
  launchEnvironment,
  runStage,
  teardownEnvironment,
} from '../src/core/run-service';
import { createWorkAttempt, findWorkUnit, upsertWorkUnit, decideWorkUnitOutcome } from '../src/core/work-units';
import { getSlotRegistryPath } from '../src/core/slot-registry';
import * as ingestPublish from '../src/core/ingest-publish';
import { IngestV2RecordSchema } from '../packages/schemas/src/index';


// #234: launch/teardown/setup/verify/agent ops run in the package runtime.
// Stub the pipelines: these suites assert the run-service surface (records,
// triggers, work units), not the runtime internals (covered in tests/runtime-*).
jest.mock('../src/runtime', () => {
  const actual = jest.requireActual('../src/runtime');
  return {
    ...actual,
    launchSession: jest.fn(async () => ({ code: 0 })),
    teardownSession: jest.fn(async (options: { agentId: number; out?: (line: string) => void }) => {
      options.out?.(`==> Tearing down agent ${options.agentId}...`);
      return { code: 0 };
    }),
    runSetupInfra: jest.fn(async () => ({ code: 0 })),
    runAgentOp: jest.fn(
      async (options: { agentId: number; command: string; out?: (line: string) => void }) => {
        options.out?.(
          options.command === 'logs'
            ? `log line for agent ${options.agentId}`
            : `Agent ${options.agentId} running`,
        );
        return { code: 0 };
      },
    ),
    buildVerifyPlan: jest.fn((_repo: string, agentId: number) => ({
      shellCommand:
        "echo '" +
        JSON.stringify({ status: 'pass', agent_id: agentId, total_ms: 10, stages: [{ name: 'smoke', pass: true }] }) +
        "'",
      cwd: process.cwd(),
      env: process.env,
    })),
  };
});

const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');

function makeTempRepo(): string {
  const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'har-surface-bugs-'));
  fs.cpSync(path.join(FIXTURE, '.har'), path.join(tempRepo, '.har'), { recursive: true });
  // Other suites run stages against the fixture directly and leave run/slot
  // records behind — drop that transient state so assertions see only ours.
  for (const dir of ['runs', 'slots', 'work-units', 'work-attempts', 'validation-bindings']) {
    fs.rmSync(path.join(tempRepo, '.har', dir), { recursive: true, force: true });
  }
  return tempRepo;
}

function readRunRecords(repoPath: string): Array<Record<string, unknown>> {
  const runsDir = path.join(repoPath, '.har', 'runs');
  const records: Array<Record<string, unknown>> = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.json')) {
        records.push(JSON.parse(fs.readFileSync(full, 'utf8')));
      }
    }
  };
  walk(runsDir);
  return records;
}

function writeSlotRegistryEntry(
  repoPath: string,
  agentId: number,
  extra: Record<string, unknown> = {},
): void {
  const file = getSlotRegistryPath(repoPath, agentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      agentId,
      projectName: 'minimal',
      mode: 'root',
      workDir: repoPath,
      createdAt: new Date().toISOString(),
      status: 'active',
      ...extra,
    }),
  );
}

describe('MCP launch trigger parity (#228)', () => {
  it('records trigger:"mcp" when launch is invoked from MCP', async () => {
    const tempRepo = makeTempRepo();
    const result = await launchEnvironment({
      repoPath: tempRepo,
      agentId: 1,
      capture: true,
      trigger: 'mcp',
    });
    expect(result.code).toBe(0);
    const launches = readRunRecords(tempRepo).filter((r) => r.kind === 'launch');
    expect(launches.length).toBeGreaterThan(0);
    expect(launches.every((r) => r.trigger === 'mcp')).toBe(true);
  }, 20_000);

  it('defaults to trigger:"cli" when no trigger is given', async () => {
    const tempRepo = makeTempRepo();
    const result = await launchEnvironment({ repoPath: tempRepo, agentId: 1, capture: true });
    expect(result.code).toBe(0);
    const launches = readRunRecords(tempRepo).filter((r) => r.kind === 'launch');
    expect(launches.length).toBeGreaterThan(0);
    expect(launches.every((r) => r.trigger === 'cli')).toBe(true);
  }, 20_000);
});

describe('status execution (#228, #233)', () => {
  // The fixture agent-cli.sh rejects extra args, so a duplicated
  // `status status` invocation fails this test (guards {agentId} substitution).
  it('runs the registered status stage via run-stage without a duplicated subcommand arg', async () => {
    const tempRepo = makeTempRepo();
    const result = await runStage({ repoPath: tempRepo, stageId: 'status', agentId: 1, capture: true });
    const stdout = result.logs?.find((log) => log.stream === 'stdout')?.content ?? '';
    expect(stdout).toContain('Agent 1 running');
    expect(stdout).not.toContain('unexpected extra args');
    expect(result.status).toBe('pass');
  }, 20_000);

  it('status is a structured pure read: text rendered from the collector, no run records', async () => {
    const tempRepo = makeTempRepo();
    const result = await getEnvironmentStatus({ repoPath: tempRepo, agentId: 1, capture: true });
    expect(result.code).toBe(0);
    expect(result.status.slots).toHaveLength(1);
    expect(result.status.slots[0].agentId).toBe(1);
    expect(result.stdout).toContain('Agent 1');
    expect(readRunRecords(tempRepo)).toHaveLength(0);
  }, 20_000);
});

describe('teardown closes the open work attempt (#228)', () => {
  const attemptId = '00000000-0000-4000-8000-000000000228';

  it('marks an undecided work unit abandoned on teardown', async () => {
    const tempRepo = makeTempRepo();
    upsertWorkUnit(tempRepo, { workUnitId: 'gh-228', source: 'github' });
    createWorkAttempt(tempRepo, { attemptId, workUnitId: 'gh-228', agentId: 1 });
    writeSlotRegistryEntry(tempRepo, 1, { workUnitId: 'gh-228', attemptId });

    const result = await teardownEnvironment({ repoPath: tempRepo, agentId: 1, capture: true });
    expect(result.code).toBe(0);

    const workUnit = findWorkUnit(tempRepo, 'gh-228');
    expect(workUnit?.outcome?.decision).toBe('abandoned');
    expect(workUnit?.outcome?.attemptId).toBe(attemptId);
  }, 20_000);

  it('publishes the abandoned outcome in the WorkUnit record it sends on teardown', async () => {
    const tempRepo = makeTempRepo();
    upsertWorkUnit(tempRepo, { workUnitId: 'gh-228-sent', source: 'github' });
    createWorkAttempt(tempRepo, { attemptId, workUnitId: 'gh-228-sent', agentId: 1 });
    writeSlotRegistryEntry(tempRepo, 1, { workUnitId: 'gh-228-sent', attemptId });

    // What would leave the machine, captured when teardown publishes.
    const sent: unknown[] = [];
    const publish = jest.spyOn(ingestPublish, 'publishSlotRecords').mockImplementation(async (input) => {
      sent.push(...(ingestPublish.slotRecordsBatch(input).records ?? []));
      return { queued: [] };
    });
    try {
      const result = await teardownEnvironment({ repoPath: tempRepo, agentId: 1, capture: true });
      expect(result.code).toBe(0);
    } finally {
      publish.mockRestore();
    }

    const workUnit = sent.find((record) => (record as { type?: string }).type === 'WorkUnit');
    expect(workUnit).toMatchObject({
      workUnitId: 'gh-228-sent',
      outcome: { decision: 'abandoned', attemptId, reason: 'Session torn down without completion.' },
    });
  }, 20_000);

  it('sends a completed outcome in the WorkUnit record, and null once a relaunch reopens the unit', () => {
    const tempRepo = makeTempRepo();
    upsertWorkUnit(tempRepo, { workUnitId: 'gh-228-wire', source: 'github' });
    const outcome = {
      decision: 'completed' as const,
      decidedAt: '2026-12-08T10:00:00.000Z',
      attemptId,
      validationId: '00000000-0000-4000-8000-00000000beef',
      treeHash: 'b'.repeat(40),
    };
    decideWorkUnitOutcome(tempRepo, 'gh-228-wire', outcome);

    const completed = IngestV2RecordSchema.parse(ingestPublish.buildWorkUnitRecord(tempRepo, 'gh-228-wire', null));
    expect(completed).toMatchObject({ type: 'WorkUnit', outcome });

    upsertWorkUnit(tempRepo, { workUnitId: 'gh-228-wire' });
    const reopened = IngestV2RecordSchema.parse(ingestPublish.buildWorkUnitRecord(tempRepo, 'gh-228-wire', null));
    expect(reopened).toMatchObject({ type: 'WorkUnit', outcome: null });
  });

  it('does not overwrite an already-completed outcome', async () => {
    const tempRepo = makeTempRepo();
    upsertWorkUnit(tempRepo, { workUnitId: 'gh-228-done', source: 'github' });
    createWorkAttempt(tempRepo, { attemptId, workUnitId: 'gh-228-done', agentId: 1 });
    decideWorkUnitOutcome(tempRepo, 'gh-228-done', {
      decision: 'completed',
      decidedAt: new Date().toISOString(),
      attemptId,
      validationId: '00000000-0000-4000-8000-00000000dead',
      treeHash: 'a'.repeat(40),
    });
    writeSlotRegistryEntry(tempRepo, 1, { workUnitId: 'gh-228-done', attemptId });

    const result = await teardownEnvironment({ repoPath: tempRepo, agentId: 1, capture: true });
    expect(result.code).toBe(0);

    const workUnit = findWorkUnit(tempRepo, 'gh-228-done');
    expect(workUnit?.outcome?.decision).toBe('completed');
  }, 20_000);
});

describe('run-stage runs project stages in the launched slot', () => {
  function addStages(repoPath: string): void {
    const file = path.join(repoPath, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    const probe = 'printf "%s|%s|%s|%s" "$PWD" "${WORK_DIR:-}" "${SLOT_MARK:-}" "$AGENT_ID"';
    registry.stages.push(
      { id: 'probe-cmd', kind: 'test', command: `${probe} > probe-cmd.out`, requiresAgentId: true },
      { id: 'probe-script', kind: 'test', script: 'stages/probe.sh', requiresAgentId: true },
    );
    fs.writeFileSync(file, JSON.stringify(registry, null, 2));
    fs.writeFileSync(path.join(repoPath, '.har', 'stages', 'probe.sh'), `#!/usr/bin/env bash\n${probe} > probe-script.out\n`);
  }

  it('sources .env.agent.<id> and runs from the work dir, like verify', async () => {
    const tempRepo = makeTempRepo();
    addStages(tempRepo);
    const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-run-stage-slot-')));
    fs.writeFileSync(path.join(workDir, '.env.agent.1'), 'SLOT_MARK=from-env-file\n');
    writeSlotRegistryEntry(tempRepo, 1, { mode: 'worktree', workDir });

    for (const stageId of ['probe-cmd', 'probe-script']) {
      const result = await runStage({ repoPath: tempRepo, stageId, agentId: 1, capture: true });
      expect(result.status).toBe('pass');
      expect(fs.readFileSync(path.join(workDir, `${stageId}.out`), 'utf8')).toBe(
        `${workDir}|${workDir}|from-env-file|1`,
      );
      expect(fs.existsSync(path.join(tempRepo, `${stageId}.out`))).toBe(false);
    }
  }, 20_000);

  it('keeps running from the repo when the slot has no env file', async () => {
    const tempRepo = makeTempRepo();
    addStages(tempRepo);
    const result = await runStage({ repoPath: tempRepo, stageId: 'probe-cmd', agentId: 1, capture: true });
    expect(result.status).toBe('pass');
    const [cwd, , mark] = fs.readFileSync(path.join(tempRepo, 'probe-cmd.out'), 'utf8').split('|');
    expect(fs.realpathSync(cwd)).toBe(fs.realpathSync(tempRepo));
    expect(mark).toBe('');
  }, 20_000);
});
