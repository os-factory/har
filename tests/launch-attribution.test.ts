import * as crypto from 'crypto';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../src/core/control-notify', () => ({
  notifyControlSync: jest.fn(),
}));

jest.mock('../src/runtime', () => {
  const actual = jest.requireActual('../src/runtime');
  const fsMod = jest.requireActual('fs');
  const pathMod = jest.requireActual('path');
  return {
    ...actual,
    launchSession: jest.fn(
      async (options: { repoPath: string; agentId: number; workUnitId?: string; attemptId?: string }) => {
        const file = pathMod.join(options.repoPath, '.har', 'slots', `agent-${options.agentId}.json`);
        fsMod.mkdirSync(pathMod.dirname(file), { recursive: true });
        fsMod.writeFileSync(
          file,
          JSON.stringify({
            version: 1,
            agentId: options.agentId,
            projectName: 'minimal',
            mode: 'root',
            workDir: options.repoPath,
            branch: `main-abcd-har-agent-${options.agentId}-x1y2`,
            createdAt: '2026-11-12T10:00:00.000Z',
            status: 'active',
            workUnitId: options.workUnitId,
            attemptId: options.attemptId,
          }),
        );
        return { code: 0 };
      },
    ),
  };
});

import { IngestV2RecordSchema } from '../packages/schemas/src/index';
import {
  automaticWorkUnitId,
  automaticWorkUnitTitle,
  readSessionContextFile,
  recordLaunchSegment,
  sessionContextFile,
} from '../src/core/session-context';
import {
  automaticAttemptRecordsBatch,
  buildWorkUnitRecord,
  publishAutomaticAttemptRecords,
} from '../src/core/ingest-publish';
import { buildMissionControlDestination, writeDestinations } from '../src/core/telemetry-destinations';
import { launchTelemetryState } from '../src/core/otel-hooks';
import { describeLaunchTelemetry, launchEnvironment } from '../src/core/run-service';
import { bindWorkUnit } from '../src/core/work-bind';
import {
  addSessionWorkUnitChild,
  createWorkAttempt,
  decideWorkUnitOutcome,
  findWorkAttempt,
  findWorkUnit,
  listWorkAttempts,
  markWorkAttemptEnded,
  upsertWorkUnit,
} from '../src/core/work-units';
import type { SessionContext } from '../src/harness/schema';

/** ADR 0004 section 2a: the launch rule, the automatic attempt of an orchestrating session, launchedBy and telemetry. */

const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');
const SLOT_1 = '11111111-1111-4111-8111-111111111111';
const SLOT_2 = '22222222-2222-4222-8222-222222222222';
const SLOT_3 = '33333333-3333-4333-8333-333333333333';
const ORCHESTRATOR = { agentTool: 'claude_code', sessionId: 'orchestrator-1' };
const ENV = { CLAUDE_CODE_SESSION_ID: ORCHESTRATOR.sessionId };
const SESSION_VARS = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CURSOR_CONVERSATION_ID'];

let tmp: string;
let repo: string;
let home: string;
const saved = Object.fromEntries(
  [...SESSION_VARS, 'HAR_SESSIONS_DIR', 'HAR_TELEMETRY', 'HAR_AGENT_HOME'].map((name) => [name, process.env[name]]),
);

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-launch-attr-'));
  repo = path.join(tmp, 'repo');
  home = path.join(tmp, 'home');
  fs.mkdirSync(repo);
  fs.cpSync(path.join(FIXTURE, '.har'), path.join(repo, '.har'), { recursive: true });
  for (const name of ['runs', 'slots', 'work-units', 'work-attempts', 'validation-bindings', 'session-bindings', 'artifacts']) {
    fs.rmSync(path.join(repo, '.har', name), { recursive: true, force: true });
  }
  fs.appendFileSync(path.join(repo, '.har', 'harness.env'), '\nHAR_FACTORY_PROOF=off\n');
  sh(repo, 'git init -q -b main');
  sh(repo, 'git remote add origin https://github.com/acme/widgets.git');
  sh(repo, 'git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init');
  process.env.HAR_SESSIONS_DIR = path.join(home, '.har', 'sessions');
  process.env.HAR_AGENT_HOME = path.join(tmp, 'agent-home');
  for (const name of SESSION_VARS) delete process.env[name];
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function slot(agentId: number, attemptId?: string, workUnitId?: string) {
  if (attemptId && workUnitId) {
    upsertWorkUnit(repo, { workUnitId, source: 'github' });
    createWorkAttempt(repo, { attemptId, workUnitId, agentId, createdAt: '2026-11-12T10:00:00.000Z' });
  }
  return { agentId, attemptId, workUnitId, branch: `main-abcd-har-agent-${agentId}-x1y2`, workDir: repo };
}

function orchestratorContext(): SessionContext | undefined {
  return readSessionContextFile(sessionContextFile(ORCHESTRATOR, home)!);
}

function launch(session: ReturnType<typeof slot>, at: string, env: Record<string, string> = ENV, orchestrator = true) {
  return recordLaunchSegment({ harnessRoot: repo, session, env, at, home, telemetry: 'enabled', orchestrator });
}

describe('automatic work unit title', () => {
  it('names the agent, then at most three units in link order and a count of the rest', () => {
    expect(automaticWorkUnitTitle('claude_code')).toBe('Claude Code session');
    expect(automaticWorkUnitTitle('codex', ['ENG-1'])).toBe('Codex session · ENG-1');
    expect(automaticWorkUnitTitle('cursor', ['ENG-2', 'ENG-1'])).toBe('Cursor session · ENG-2, ENG-1');
    expect(automaticWorkUnitTitle('other_agent', ['A', 'B', 'C', 'D'])).toBe('other_agent session · A, B, C +1');
  });

  it('lists fewer units when long ids would overflow the title', () => {
    const long = (n: number) => `${n}${'x'.repeat(127)}`;
    const title = automaticWorkUnitTitle('claude_code', [long(1), long(2), long(3)]);
    expect(title).toBe(`Claude Code session · ${long(1)} +2`);
    expect(title.length).toBeLessThanOrEqual(256);
  });
});

describe('launch rule', () => {
  it('a session with no live segment moves into the slot it launched (unchanged)', () => {
    const result = launch(slot(1, SLOT_1, 'W-1'), '2026-11-12T10:00:00.000Z');
    expect(result.action).toBe('launch');
    expect(orchestratorContext()!.segments).toEqual([
      expect.objectContaining({ to: null, reason: 'launch', attributes: expect.objectContaining({ 'factory.attempt.id': SLOT_1 }) }),
    ]);
  });

  it('a second launch while it works in a slot: the session orchestrates and moves to its automatic attempt', () => {
    launch(slot(1, SLOT_1, 'W-1'), '2026-11-12T10:00:00.000Z');
    const result = launch(slot(2, SLOT_2, 'W-2'), '2026-11-12T11:00:00.000Z');
    expect(result.action).toBe('orchestrator');
    if (result.action !== 'orchestrator') return;

    const digest = crypto.createHash('sha256').update('claude_code:orchestrator-1').digest('hex');
    expect(result.automatic.workUnitId).toBe(`session-${digest.slice(0, 16)}`);
    expect(automaticWorkUnitId(ORCHESTRATOR)).toBe(result.automatic.workUnitId);
    expect(result.previousAttemptId).toBe(SLOT_1);
    expect(findWorkUnit(repo, result.automatic.workUnitId)).toMatchObject({
      source: 'session',
      title: 'Claude Code session',
    });
    expect(findWorkAttempt(repo, result.automatic.attemptId)).toMatchObject({
      workUnitId: result.automatic.workUnitId,
      agentId: null,
      launchedBy: ORCHESTRATOR,
      telemetry: 'enabled',
      createdAt: '2026-11-12T11:00:00.000Z',
    });

    // The slot 1 segment closes at the instant the automatic one opens; nothing for slot 2.
    expect(orchestratorContext()!.segments.map((s) => [s.from, s.to, s.reason, s.attributes])).toEqual([
      ['2026-11-12T10:00:00.000Z', '2026-11-12T11:00:00.000Z', 'launch', expect.objectContaining({ 'factory.attempt.id': SLOT_1 })],
      [
        '2026-11-12T11:00:00.000Z',
        null,
        'orchestrator',
        {
          'factory.work_unit.id': result.automatic.workUnitId,
          'factory.work_unit.source': 'session',
          'factory.attempt.id': result.automatic.attemptId,
          'vcs.repository.url.full': 'https://github.com/acme/widgets.git',
        },
      ],
    ]);

    // The automatic unit, attempt and both segments are valid ingest records.
    const batch = automaticAttemptRecordsBatch({
      harnessRoot: repo,
      workUnitId: result.automatic.workUnitId,
      attemptId: result.automatic.attemptId,
      repositoryUrl: 'https://github.com/acme/widgets.git',
      previousAttemptId: SLOT_1,
    });
    const records = (batch.records ?? []).map((record) => IngestV2RecordSchema.parse(record));
    expect(records.map((record) => record.type)).toEqual(['WorkUnit', 'Attempt', 'SessionSegment', 'SessionSegment']);
    expect(records[1]).toMatchObject({
      slotId: null,
      branch: null,
      baseCommit: null,
      launchedBy: ORCHESTRATOR,
      telemetry: 'enabled',
    });
  });

  it('a third launch leaves the session on its automatic attempt, which is reused', () => {
    launch(slot(1, SLOT_1, 'W-1'), '2026-11-12T10:00:00.000Z');
    const second = launch(slot(2, SLOT_2, 'W-2'), '2026-11-12T11:00:00.000Z');
    const third = launch(slot(3, SLOT_3, 'W-3'), '2026-11-12T12:00:00.000Z');
    expect(third.action).toBe('automatic');
    expect(orchestratorContext()!.segments).toHaveLength(2);
    const automaticId = second.action === 'orchestrator' ? second.automatic.workUnitId : '';
    expect(listWorkAttempts(repo).filter((attempt) => attempt.workUnitId === automaticId)).toHaveLength(1);
  });

  it('with the orchestrator rule off, a second launch releases the session: slot segment closed, none opened', () => {
    launch(slot(1, SLOT_1, 'W-1'), '2026-11-12T10:00:00.000Z', ENV, false);
    const second = launch(slot(2, SLOT_2, 'W-2'), '2026-11-12T11:00:00.000Z', ENV, false);
    expect(second).toEqual({ action: 'released', agent: ORCHESTRATOR, previousAttemptId: SLOT_1 });
    expect(orchestratorContext()!.segments.map((s) => [s.from, s.to])).toEqual([
      ['2026-11-12T10:00:00.000Z', '2026-11-12T11:00:00.000Z'],
    ]);
    expect(findWorkUnit(repo, automaticWorkUnitId(ORCHESTRATOR))).toBeUndefined();
    // Nothing open any more: the next launch moves it into that slot, as a first launch does.
    expect(launch(slot(3, SLOT_3, 'W-3'), '2026-11-12T12:00:00.000Z', ENV, false).action).toBe('launch');
  });

  it('launching a slot without a work unit changes no segment', () => {
    expect(launch(slot(1), '2026-11-12T10:00:00.000Z').action).toBe('none');
    expect(orchestratorContext()).toBeUndefined();
    launch(slot(2, SLOT_2, 'W-2'), '2026-11-12T11:00:00.000Z');
    expect(launch(slot(3), '2026-11-12T12:00:00.000Z').action).toBe('none');
    expect(orchestratorContext()!.segments).toHaveLength(1);
  });

  it('no detected session: nothing written', () => {
    expect(launch(slot(1, SLOT_1, 'W-1'), '2026-11-12T10:00:00.000Z', {}).action).toBe('none');
    expect(fs.existsSync(path.join(home, '.har', 'sessions'))).toBe(false);
  });

  it('a slot ended before the next launch still counts (ADR 0004 section 2b): the session orchestrates', () => {
    launch(slot(1, SLOT_1, 'W-1'), '2026-11-12T10:00:00.000Z');
    markWorkAttemptEnded(repo, SLOT_1, '2026-11-12T10:30:00.000Z');
    const second = launch(slot(2, SLOT_2, 'W-2'), '2026-11-12T11:00:00.000Z');
    expect(second.action).toBe('orchestrator');
    expect(second.sessionLaunches).toEqual([expect.objectContaining({ attemptId: SLOT_1, workUnitId: 'W-1' })]);
    expect(orchestratorContext()!.segments.map((s) => s.reason)).toEqual(['launch', 'orchestrator']);
  });

  it('with the orchestrator rule off, a slot ended before the next launch does not hold the session back', () => {
    launch(slot(1, SLOT_1, 'W-1'), '2026-11-12T10:00:00.000Z', ENV, false);
    markWorkAttemptEnded(repo, SLOT_1, '2026-11-12T10:30:00.000Z');
    expect(launch(slot(2, SLOT_2, 'W-2'), '2026-11-12T11:00:00.000Z', ENV, false).action).toBe('launch');
  });

  it('work-bind from the orchestrator inside a slot joins that slot, as any session does', () => {
    launch(slot(1, SLOT_1, 'W-1'), '2026-11-12T10:00:00.000Z');
    const moved = launch(slot(2, SLOT_2, 'W-2'), '2026-11-12T11:00:00.000Z');
    // Bind slot 2's own unit again from the orchestrator: it is not under slot 2's attempt, so it joins.
    fs.mkdirSync(path.join(repo, '.har', 'slots'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.har', 'slots', 'agent-2.json'),
      JSON.stringify({
        version: 1,
        projectName: 'minimal',
        mode: 'root',
        createdAt: '2026-11-12T10:00:00.000Z',
        status: 'active',
        ...slot(2),
        attemptId: SLOT_2,
        workUnitId: 'W-2',
      }),
    );
    const bound = bindWorkUnit({ repoPath: repo, agentId: 2, workUnitId: 'W-2', env: ENV, now: '2026-11-12T12:00:00.000Z' });
    expect(bound.notices.join('\n')).toContain('now works under attempt');
    expect(orchestratorContext()!.segments.at(-1)).toMatchObject({
      reason: 'join',
      to: null,
      attributes: expect.objectContaining({ 'factory.attempt.id': SLOT_2 }),
    });
    // Its next launch sends it back to the same automatic attempt.
    const next = launch(slot(3, SLOT_3, 'W-3'), '2026-11-12T13:00:00.000Z');
    expect(next.action).toBe('orchestrator');
    if (next.action === 'orchestrator' && moved.action === 'orchestrator') {
      expect(next.automatic).toEqual({ ...moved.automatic, created: false });
    }
  });
});

describe('launchedBy and telemetry on the Attempt', () => {
  function registerHook(): void {
    const file = path.join(process.env.HAR_AGENT_HOME!, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: '/x/otel-hook --provider claude-code' }] }] } }),
    );
  }

  it('telemetry: unknown without a session, disabled without otel-hook or with telemetry off, else enabled', () => {
    process.env.HAR_TELEMETRY = 'on';
    expect(launchTelemetryState(null)).toBe('unknown');
    expect(launchTelemetryState({ agentTool: 'claude_code' })).toBe('disabled');
    registerHook();
    expect(launchTelemetryState({ agentTool: 'claude_code' })).toBe('enabled');
    expect(launchTelemetryState({ agentTool: 'codex' })).toBe('disabled');
    process.env.HAR_TELEMETRY = 'off';
    expect(launchTelemetryState({ agentTool: 'claude_code' })).toBe('disabled');
  });

  describe('the orchestrator rule needs a receiver that stores slotless attempts and an otel-hook that reads work contexts', () => {
    const MC = 'http://mc.test:3847';
    const realFetch = global.fetch;
    let posted: Array<{ url: string; body: unknown }>;

    function installHook(version: string): void {
      const pkgDir = path.join(process.env.HAR_OTEL_HOOKS_HOME!, 'node_modules', '@osfactory', 'otel-hook');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@osfactory/otel-hook', version }));
    }

    function receiver(slotlessAttempts: boolean | undefined): void {
      posted = [];
      global.fetch = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/v2/capabilities')) {
          return new Response(
            JSON.stringify({
              contractVersion: '2',
              signals: ['traces'],
              recordTypes: ['WorkUnit', 'Attempt', 'SessionSegment'],
              proofs: true,
              evidence: true,
              ...(slotlessAttempts === undefined ? {} : { slotlessAttempts }),
            }),
            { status: 200 },
          );
        }
        if (init?.body) posted.push({ url, body: JSON.parse(String(init.body)) });
        return new Response('{}', { status: 200 });
      }) as typeof fetch;
    }

    function sentAttempts(): Array<{ slotId: string | null }> {
      return posted
        .filter((call) => call.url.endsWith('/v2/records'))
        .flatMap((call) => (call.body as { records: Array<{ type: string; slotId: string | null }> }).records)
        .filter((record) => record.type === 'Attempt');
    }

    beforeEach(() => {
      for (const name of ['HAR_INGEST_QUEUE_DIR', 'HAR_DESTINATIONS_DIR', 'HAR_CONTROL_API_URL', 'HAR_OTEL_HOOKS_HOME']) {
        saved[name] ??= process.env[name];
      }
      process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
      process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
      process.env.HAR_CONTROL_API_URL = MC;
      process.env.HAR_OTEL_HOOKS_HOME = path.join(tmp, 'otel-hooks');
      writeDestinations({ version: 2, destinations: [buildMissionControlDestination()] });
      process.env.HAR_TELEMETRY = 'on';
      registerHook();
      process.env.CLAUDE_CODE_SESSION_ID = ORCHESTRATOR.sessionId;
    });

    afterEach(() => {
      global.fetch = realFetch;
    });

    async function twoLaunches() {
      const first = await launchEnvironment({ repoPath: repo, agentId: 1, capture: true, workUnitId: 'W-1' });
      expect(first.code).toBe(0);
      expect(findWorkAttempt(repo, first.attemptId!)).toMatchObject({ launchedBy: ORCHESTRATOR, telemetry: 'enabled' });
      const second = await launchEnvironment({ repoPath: repo, agentId: 2, capture: true, workUnitId: 'W-2' });
      expect(second.code).toBe(0);
      return second;
    }

    function expectReleased(): void {
      expect(orchestratorContext()!.segments).toHaveLength(1);
      expect(orchestratorContext()!.segments[0].to).not.toBeNull();
      expect(findWorkUnit(repo, automaticWorkUnitId(ORCHESTRATOR))).toBeUndefined();
      expect(sentAttempts().every((attempt) => attempt.slotId !== null)).toBe(true);
    }

    it('both new: the session moves to its automatic attempt, sent with no slot', async () => {
      installHook('0.16.0');
      receiver(true);
      const second = await twoLaunches();
      expect(second.warnings).toEqual(expect.arrayContaining([expect.stringContaining(automaticWorkUnitId(ORCHESTRATOR))]));
      expect(orchestratorContext()!.segments.at(-1)).toMatchObject({ reason: 'orchestrator', to: null });
      expect(sentAttempts()).toEqual(expect.arrayContaining([expect.objectContaining({ slotId: null })]));
    });

    it('old receiver, new otel-hook: released, no slotless attempt created or sent', async () => {
      installHook('0.16.0');
      receiver(undefined);
      await twoLaunches();
      expectReleased();
    });

    it('new receiver, old otel-hook: released', async () => {
      installHook('0.15.1');
      receiver(true);
      await twoLaunches();
      expectReleased();
    });

    it('both old: released', async () => {
      installHook('0.15.1');
      receiver(false);
      await twoLaunches();
      expectReleased();
    });

    function sentWorkUnits(): Array<{ workUnitId: string; parentWorkUnitId: string | null }> {
      return posted
        .filter((call) => call.url.endsWith('/v2/records'))
        .flatMap((call) => (call.body as { records: Array<{ type: string; workUnitId: string; parentWorkUnitId: string | null }> }).records)
        .filter((record) => record.type === 'WorkUnit');
    }

    describe('the work units of an orchestrating session are linked under its automatic unit', () => {
      beforeEach(() => {
        installHook('0.16.0');
        receiver(true);
      });

      it('the new slot and the slot it holds get the automatic unit as parent; the held one is republished', async () => {
        const automaticId = automaticWorkUnitId(ORCHESTRATOR);
        const first = await launchEnvironment({ repoPath: repo, agentId: 1, capture: true, workUnitId: 'ENG-1' });
        expect(findWorkUnit(repo, 'ENG-1')!.parentWorkUnitId).toBeUndefined();
        expect(first.warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining('linked under')]));
        posted = [];

        const second = await launchEnvironment({ repoPath: repo, agentId: 2, capture: true, workUnitId: 'ENG-2' });
        expect(second.code).toBe(0);
        expect(findWorkUnit(repo, 'ENG-1')!.parentWorkUnitId).toBe(automaticId);
        expect(findWorkUnit(repo, 'ENG-2')!.parentWorkUnitId).toBe(automaticId);
        expect(findWorkUnit(repo, automaticId)!.parentWorkUnitId).toBeUndefined();
        expect(second.warnings).toEqual(
          expect.arrayContaining([
            `This agent session already works in another slot, so it stays out of slot 2: its own work is booked on work unit ${automaticId}; ENG-1 and ENG-2 are linked under it. An agent started in the slot is attributed to the slot by its work context.`,
          ]),
        );
        // The automatic unit names the units it launched, in link order (the held one first).
        expect(findWorkUnit(repo, automaticId)!.title).toBe('Claude Code session · ENG-1, ENG-2');
        const sent = sentWorkUnits();
        expect(sent).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ workUnitId: 'ENG-1', parentWorkUnitId: automaticId }),
            expect.objectContaining({ workUnitId: 'ENG-2', parentWorkUnitId: automaticId }),
            expect.objectContaining({ workUnitId: automaticId, title: 'Claude Code session · ENG-1, ENG-2' }),
          ]),
        );
        for (const record of sent) IngestV2RecordSchema.parse(record);

        // Stored locally: a later publish (an outcome at complete) still carries it.
        decideWorkUnitOutcome(repo, 'ENG-1', { decision: 'abandoned', decidedAt: '2026-11-12T12:00:00.000Z' });
        expect(buildWorkUnitRecord(repo, 'ENG-1', null)).toMatchObject({
          parentWorkUnitId: automaticId,
          outcome: expect.objectContaining({ decision: 'abandoned' }),
        });
      });

      it('an explicit --parent-work-id on the new slot wins; the held slot is still linked', async () => {
        const automaticId = automaticWorkUnitId(ORCHESTRATOR);
        await launchEnvironment({ repoPath: repo, agentId: 1, capture: true, workUnitId: 'ENG-1' });
        const second = await launchEnvironment({
          repoPath: repo,
          agentId: 2,
          capture: true,
          workUnitId: 'ENG-2',
          parentWorkUnitId: 'ENG-100',
        });
        expect(findWorkUnit(repo, 'ENG-2')!.parentWorkUnitId).toBe('ENG-100');
        expect(findWorkUnit(repo, 'ENG-1')!.parentWorkUnitId).toBe(automaticId);
        expect(second.warnings).toEqual(expect.arrayContaining([expect.stringContaining(`${automaticId}; ENG-1 is linked under it.`)]));
      });

      it('a held slot whose unit already has a parent keeps it and is not republished', async () => {
        const automaticId = automaticWorkUnitId(ORCHESTRATOR);
        await launchEnvironment({ repoPath: repo, agentId: 1, capture: true, workUnitId: 'ENG-1', parentWorkUnitId: 'ENG-100' });
        posted = [];
        const second = await launchEnvironment({ repoPath: repo, agentId: 2, capture: true, workUnitId: 'ENG-2' });
        expect(findWorkUnit(repo, 'ENG-1')!.parentWorkUnitId).toBe('ENG-100');
        expect(findWorkUnit(repo, 'ENG-2')!.parentWorkUnitId).toBe(automaticId);
        expect(sentWorkUnits().map((unit) => unit.workUnitId)).not.toContain('ENG-1');
        // A unit it did not link is not named.
        expect(findWorkUnit(repo, automaticId)!.title).toBe('Claude Code session · ENG-2');
        expect(second.warnings).toEqual(expect.arrayContaining([expect.stringContaining(`${automaticId}; ENG-2 is linked under it.`)]));
      });

      it('a further slot of a session already on its automatic attempt is linked too', async () => {
        const automaticId = automaticWorkUnitId(ORCHESTRATOR);
        await launchEnvironment({ repoPath: repo, agentId: 1, capture: true, workUnitId: 'ENG-1' });
        await launchEnvironment({ repoPath: repo, agentId: 2, capture: true, workUnitId: 'ENG-2' });
        const third = await launchEnvironment({ repoPath: repo, agentId: 3, capture: true, workUnitId: 'ENG-3' });
        expect(findWorkUnit(repo, 'ENG-3')!.parentWorkUnitId).toBe(automaticId);
        expect(third.warnings).toEqual(
          expect.arrayContaining([
            `This agent session already orchestrates other slots, so it stays out of slot 3: its own work stays booked on work unit ${automaticId}; ENG-3 is linked under it.`,
          ]),
        );
        // The automatic unit is retitled and republished with the new unit.
        expect(sentWorkUnits()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ workUnitId: automaticId, title: 'Claude Code session · ENG-1, ENG-2, ENG-3' }),
          ]),
        );
      });

      it('names at most three units, then counts the rest; a ticket-backed parent is never retitled', async () => {
        const automaticId = automaticWorkUnitId(ORCHESTRATOR);
        for (const [agentId, id] of [[1, 'ENG-1'], [2, 'ENG-2'], [3, 'ENG-3'], [4, 'ENG-4'], [5, 'ENG-5']] as const) {
          await launchEnvironment({ repoPath: repo, agentId, capture: true, workUnitId: id });
        }
        expect(findWorkUnit(repo, automaticId)).toMatchObject({
          title: 'Claude Code session · ENG-1, ENG-2, ENG-3 +2',
          childWorkUnitIds: ['ENG-1', 'ENG-2', 'ENG-3', 'ENG-4', 'ENG-5'],
        });

        upsertWorkUnit(repo, { workUnitId: 'ENG-100', source: 'github', title: 'Ticket title' });
        expect(addSessionWorkUnitChild(repo, 'ENG-100', 'ENG-6', () => 'renamed')).toBeUndefined();
        expect(findWorkUnit(repo, 'ENG-100')!.title).toBe('Ticket title');
      });

      it('released (orchestrator rule off) and session-less launches link nothing', async () => {
        installHook('0.15.1');
        await launchEnvironment({ repoPath: repo, agentId: 1, capture: true, workUnitId: 'ENG-1' });
        await launchEnvironment({ repoPath: repo, agentId: 2, capture: true, workUnitId: 'ENG-2' });
        delete process.env.CLAUDE_CODE_SESSION_ID;
        await launchEnvironment({ repoPath: repo, agentId: 3, capture: true, workUnitId: 'ENG-3' });
        for (const id of ['ENG-1', 'ENG-2', 'ENG-3']) expect(findWorkUnit(repo, id)!.parentWorkUnitId).toBeUndefined();
      });
    });

    it('a receiver that never said it stores slotless attempts is never sent one', async () => {
      receiver(undefined);
      const attempt = await (async () => {
        const id = '44444444-4444-4444-8444-444444444444';
        upsertWorkUnit(repo, { workUnitId: 'session-0123456789abcdef', source: 'session' });
        createWorkAttempt(repo, { attemptId: id, workUnitId: 'session-0123456789abcdef', agentId: null });
        return id;
      })();
      await publishAutomaticAttemptRecords({
        harnessRoot: repo,
        workUnitId: 'session-0123456789abcdef',
        attemptId: attempt,
        repositoryUrl: 'https://github.com/acme/widgets.git',
      });
      expect(posted.length).toBeGreaterThan(0);
      expect(sentAttempts()).toEqual([]);
    });
  });

  it('no session detected: launchedBy null, telemetry unknown, and no notice (a terminal launch is normal)', async () => {
    const result = await launchEnvironment({ repoPath: repo, agentId: 1, capture: true, workUnitId: 'W-1' });
    expect(result.code).toBe(0);
    expect(findWorkAttempt(repo, result.attemptId!)).toMatchObject({ launchedBy: null, telemetry: 'unknown' });
    expect(result.warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringMatching(/no cost/)]));
    expect(describeLaunchTelemetry(null, 'unknown')).toBeUndefined();
  });

  it('a session whose agent tool has no otel-hook gets a no-cost notice', () => {
    expect(describeLaunchTelemetry({ agentTool: 'codex' }, 'disabled')).toMatch(/codex.*no cost/);
    expect(describeLaunchTelemetry({ agentTool: 'codex' }, 'enabled')).toBeUndefined();
  });
});
