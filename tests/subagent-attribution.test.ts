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

import { IngestV2RecordSchema, ingestV2RecordKey } from '../packages/schemas/src/index';
import { buildSegmentRecord } from '../src/core/ingest-publish';
import {
  launchingAgentContext,
  listSessionBindings,
  recordLaunchBinding,
  type LaunchingAgent,
} from '../src/core/session-bindings';
import {
  automaticWorkUnitId,
  endSlotOccupancySegments,
  listSessionContexts,
  readSessionContextFile,
  recordLaunchSegment,
  sessionContextFile,
  type AgentSessionRef,
} from '../src/core/session-context';
import { buildMissionControlDestination, writeDestinations } from '../src/core/telemetry-destinations';
import { launchEnvironment } from '../src/core/run-service';
import { createWorkAttempt, findWorkUnit, upsertWorkUnit } from '../src/core/work-units';
import type { SessionContext } from '../src/harness/schema';

/** ADR 0004 section 2b: each Claude Code subagent is attributed like its own session. */

const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');
const SLOT_1 = '11111111-1111-4111-8111-111111111111';
const SLOT_2 = '22222222-2222-4222-8222-222222222222';
const SESSION = { agentTool: 'claude_code', sessionId: 'parent-session-1' };
const SUB_A: AgentSessionRef = { ...SESSION, subagentId: 'a1b2c3d4e5f60718' };
const SUB_B: AgentSessionRef = { ...SESSION, subagentId: 'b9c8d7e6f5a40312' };
const ENV = { CLAUDE_CODE_SESSION_ID: SESSION.sessionId };
const SESSION_VARS = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CURSOR_CONVERSATION_ID'];

let tmp: string;
let home: string;
const saved = Object.fromEntries(
  [
    ...SESSION_VARS,
    'HAR_SESSIONS_DIR',
    'HAR_TELEMETRY',
    'HAR_AGENT_HOME',
    'HAR_INGEST_QUEUE_DIR',
    'HAR_DESTINATIONS_DIR',
    'HAR_CONTROL_API_URL',
    'HAR_OTEL_HOOKS_HOME',
    'HAR_SUBAGENT_ID',
  ].map((name) => [name, process.env[name]]),
);

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function newRepo(name: string, remote: string): string {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo);
  fs.cpSync(path.join(FIXTURE, '.har'), path.join(repo, '.har'), { recursive: true });
  for (const dir of ['runs', 'slots', 'work-units', 'work-attempts', 'validation-bindings', 'session-bindings', 'artifacts']) {
    fs.rmSync(path.join(repo, '.har', dir), { recursive: true, force: true });
  }
  fs.appendFileSync(path.join(repo, '.har', 'harness.env'), '\nHAR_FACTORY_PROOF=off\n');
  sh(repo, 'git init -q -b main');
  sh(repo, `git remote add origin ${remote}`);
  sh(repo, 'git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init');
  return repo;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-subagent-attr-'));
  home = path.join(tmp, 'home');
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

// ---------------------------------------------------------------------------
// Which context launched: what HAR's PreToolUse hook passed, nothing else

describe('which context of a session runs a launch', () => {
  it("a subagent id makes the launch the subagent's; none, or subagents off, the session's", () => {
    expect(launchingAgentContext(ENV, { subagents: true, subagentId: SUB_A.subagentId })).toEqual(SUB_A);
    expect(launchingAgentContext(ENV, { subagents: true })).toEqual(SESSION);
    expect(launchingAgentContext(ENV, { subagents: false, subagentId: SUB_A.subagentId })).toEqual(SESSION);
    // Only a Claude Code session has subagents here, and an id must be a safe path segment.
    expect(launchingAgentContext({ CODEX_THREAD_ID: 't-1' }, { subagents: true, subagentId: 'x' })).toEqual({
      agentTool: 'codex',
      sessionId: 't-1',
    });
    expect(launchingAgentContext(ENV, { subagents: true, subagentId: '../escape' })).toEqual(SESSION);
    expect(launchingAgentContext({}, { subagents: true, subagentId: SUB_A.subagentId })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Launch rule

function slot(repo: string, agentId: number, attemptId: string, workUnitId: string) {
  upsertWorkUnit(repo, { workUnitId, source: 'github' });
  createWorkAttempt(repo, { attemptId, workUnitId, agentId, createdAt: '2026-11-12T10:00:00.000Z' });
  return { agentId, attemptId, workUnitId, branch: `main-abcd-har-agent-${agentId}-x1y2`, workDir: repo };
}

function contextOf(agent: AgentSessionRef): SessionContext | undefined {
  return readSessionContextFile(sessionContextFile(agent, home)!);
}

function attemptsOf(agent: AgentSessionRef): Array<[string | undefined, boolean]> {
  return (contextOf(agent)?.segments ?? []).map((s) => [s.attributes['factory.attempt.id'], s.to === null]);
}

describe('launch rule for subagents', () => {
  it("a subagent's launch binds only the subagent: its own file and binding, none for its session", () => {
    const repo = newRepo('repo-x', 'https://github.com/acme/x.git');
    const session = slot(repo, 1, SLOT_1, 'X-1');
    const result = recordLaunchSegment({
      harnessRoot: repo,
      session,
      at: '2026-11-12T10:00:00.000Z',
      home,
      orchestrator: true,
      agent: SUB_A,
      subagents: true,
    });
    expect(result).toMatchObject({ action: 'launch', agent: SUB_A as LaunchingAgent });
    expect(result.parent).toBeUndefined();
    expect(contextOf(SUB_A)).toMatchObject({ subagentId: SUB_A.subagentId, sessionId: SESSION.sessionId });
    expect(attemptsOf(SUB_A)).toEqual([[SLOT_1, true]]);
    expect(contextOf(SESSION)).toBeUndefined();

    recordLaunchBinding({ harnessRoot: repo, session: { ...session, status: 'active' } as never, agent: SUB_A as LaunchingAgent });
    expect(listSessionBindings(repo)).toEqual([expect.objectContaining({ ...SUB_A, kind: 'launch', slotId: 1 })]);

    // Its segment record says whose it is, and keys apart from its session's at the same instant.
    const record = IngestV2RecordSchema.parse(buildSegmentRecord(contextOf(SUB_A)!, contextOf(SUB_A)!.segments[0]));
    expect(record).toMatchObject({ type: 'SessionSegment', subagentId: SUB_A.subagentId });
    const sessionCopy = IngestV2RecordSchema.parse({ ...record, subagentId: undefined });
    expect(ingestV2RecordKey(record)).not.toBe(ingestV2RecordKey(sessionCopy));

    // Teardown closes it like any session's.
    expect(listSessionContexts(home).map((entry) => entry.context.subagentId)).toEqual([SUB_A.subagentId]);
    endSlotOccupancySegments({ harnessRoot: repo, session, at: '2026-11-12T12:00:00.000Z', home });
    expect(attemptsOf(SUB_A)).toEqual([[SLOT_1, false]]);
  });

  it('two parallel subagents launching slot 1 in different repositories keep their own attribution', () => {
    const repoX = newRepo('repo-x', 'https://github.com/acme/x.git');
    const repoY = newRepo('repo-y', 'https://github.com/acme/y.git');
    const first = recordLaunchSegment({
      harnessRoot: repoX,
      session: slot(repoX, 1, SLOT_1, 'X-1'),
      at: '2026-11-12T10:00:00.000Z',
      home,
      orchestrator: true,
      agent: SUB_A,
      subagents: true,
    });
    const second = recordLaunchSegment({
      harnessRoot: repoY,
      session: slot(repoY, 1, SLOT_2, 'Y-1'),
      at: '2026-11-12T10:05:00.000Z',
      home,
      orchestrator: true,
      agent: SUB_B,
      subagents: true,
    });
    expect(first.action).toBe('launch');
    expect(second.action).toBe('launch');
    // B's launch closes nothing of A's.
    expect(attemptsOf(SUB_A)).toEqual([[SLOT_1, true]]);
    expect(attemptsOf(SUB_B)).toEqual([[SLOT_2, true]]);
    // Two live slots in one session: the session's own turns go to its automatic unit, in neither slot.
    expect(second.parent).toMatchObject({ action: 'orchestrator', agent: SESSION });
    expect(contextOf(SESSION)!.segments).toEqual([
      expect.objectContaining({
        reason: 'orchestrator',
        to: null,
        attributes: expect.objectContaining({ 'factory.work_unit.id': automaticWorkUnitId(SESSION) }),
      }),
    ]);
    expect(second.sessionLaunches).toEqual([
      { attemptId: SLOT_1, workUnitId: 'X-1', repositoryUrl: 'https://github.com/acme/x.git' },
    ]);
  });

  it('every launch over the session\'s lifetime counts: a slot completed before the next one still does', () => {
    const repo = newRepo('repo-x', 'https://github.com/acme/x.git');
    const first = slot(repo, 1, SLOT_1, 'X-1');
    recordLaunchSegment({ harnessRoot: repo, session: first, at: '2026-11-12T10:00:00.000Z', home, orchestrator: true, agent: SUB_A, subagents: true });
    endSlotOccupancySegments({ harnessRoot: repo, session: first, at: '2026-11-12T10:30:00.000Z', home });
    const second = recordLaunchSegment({
      harnessRoot: repo,
      session: slot(repo, 2, SLOT_2, 'X-2'),
      at: '2026-11-12T11:00:00.000Z',
      home,
      orchestrator: true,
      agent: SUB_B,
      subagents: true,
    });
    // The second subagent works in its slot; the session's own turns go to its automatic unit.
    expect(second.action).toBe('launch');
    expect(attemptsOf(SUB_B)).toEqual([[SLOT_2, true]]);
    expect(second.parent).toMatchObject({ action: 'orchestrator', agent: SESSION });
    expect(contextOf(SESSION)!.segments.map((s) => s.reason)).toEqual(['orchestrator']);
    expect(second.sessionLaunches).toEqual([
      { attemptId: SLOT_1, workUnitId: 'X-1', repositoryUrl: 'https://github.com/acme/x.git' },
    ]);
  });

  it('a new session id (Claude Code /clear) starts from none: it never joins the earlier session\'s automatic unit', () => {
    const repo = newRepo('repo-x', 'https://github.com/acme/x.git');
    recordLaunchSegment({ harnessRoot: repo, session: slot(repo, 1, SLOT_1, 'X-1'), at: '2026-11-12T10:00:00.000Z', home, orchestrator: true, agent: SUB_A, subagents: true });
    recordLaunchSegment({ harnessRoot: repo, session: slot(repo, 2, SLOT_2, 'X-2'), at: '2026-11-12T10:05:00.000Z', home, orchestrator: true, agent: SUB_B, subagents: true });
    expect(contextOf(SESSION)!.segments.map((s) => s.reason)).toEqual(['orchestrator']);

    const cleared: AgentSessionRef = { agentTool: 'claude_code', sessionId: 'parent-session-2' };
    const third = recordLaunchSegment({
      harnessRoot: repo,
      session: slot(repo, 3, '33333333-3333-4333-8333-333333333333', 'X-3'),
      at: '2026-11-12T11:00:00.000Z',
      home,
      orchestrator: true,
      agent: { ...cleared, subagentId: 'c0ffee0123456789' },
      subagents: true,
    });
    expect(third.action).toBe('launch');
    expect(third.parent).toBeUndefined();
    expect(third.sessionLaunches).toBeUndefined();
    expect(contextOf(cleared)).toBeUndefined();
    expect(findWorkUnit(repo, 'X-3')!.parentWorkUnitId).toBeUndefined();
    expect(automaticWorkUnitId(cleared)).not.toBe(automaticWorkUnitId(SESSION));
  });

  it('a session launching after one of its subagents did orchestrates instead of moving in', () => {
    const repo = newRepo('repo-x', 'https://github.com/acme/x.git');
    recordLaunchSegment({ harnessRoot: repo, session: slot(repo, 1, SLOT_1, 'X-1'), at: '2026-11-12T10:00:00.000Z', home, orchestrator: true, agent: SUB_A, subagents: true });
    const own = recordLaunchSegment({
      harnessRoot: repo,
      session: slot(repo, 2, SLOT_2, 'X-2'),
      at: '2026-11-12T11:00:00.000Z',
      home,
      orchestrator: true,
      agent: SESSION,
      subagents: true,
    });
    expect(own.action).toBe('orchestrator');
    expect(contextOf(SESSION)!.segments.map((s) => s.reason)).toEqual(['orchestrator']);
  });

  it('with subagents off, a subagent launch is its session\'s, exactly as before', () => {
    const repo = newRepo('repo-x', 'https://github.com/acme/x.git');
    const result = recordLaunchSegment({
      harnessRoot: repo,
      session: slot(repo, 1, SLOT_1, 'X-1'),
      at: '2026-11-12T10:00:00.000Z',
      home,
      orchestrator: true,
      agent: SUB_A,
    });
    expect(result).toMatchObject({ action: 'launch', agent: SESSION });
    expect(attemptsOf(SESSION)).toEqual([[SLOT_1, true]]);
    expect(fs.existsSync(path.join(home, '.har', 'sessions', 'claude_code', SESSION.sessionId))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// `har env launch` end to end, with the gate

describe('har env launch from a subagent', () => {
  const MC = 'http://mc.test:3847';
  const realFetch = global.fetch;
  let posted: Array<{ url: string; body: unknown }>;

  function installHook(version: string): void {
    const pkgDir = path.join(process.env.HAR_OTEL_HOOKS_HOME!, 'node_modules', '@osfactory', 'otel-hook');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@osfactory/otel-hook', version }));
  }

  function receiver(subagentSegments: boolean | undefined): void {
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
            slotlessAttempts: true,
            ...(subagentSegments === undefined ? {} : { subagentSegments }),
          }),
          { status: 200 },
        );
      }
      if (init?.body) posted.push({ url, body: JSON.parse(String(init.body)) });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
  }

  function sentSegments(): Array<{ sessionId: string; subagentId?: string; attemptId: string | null }> {
    return posted
      .filter((call) => call.url.endsWith('/v2/records'))
      .flatMap((call) => (call.body as { records: Array<{ type: string }> }).records)
      .filter((record) => record.type === 'SessionSegment') as never;
  }

  let repo: string;
  beforeEach(() => {
    repo = newRepo('repo', 'https://github.com/acme/widgets.git');
    process.env.HAR_INGEST_QUEUE_DIR = path.join(tmp, 'queue');
    process.env.HAR_DESTINATIONS_DIR = path.join(tmp, 'destinations');
    process.env.HAR_CONTROL_API_URL = MC;
    process.env.HAR_OTEL_HOOKS_HOME = path.join(tmp, 'otel-hooks');
    writeDestinations({ version: 2, destinations: [buildMissionControlDestination()] });
    process.env.HAR_TELEMETRY = 'on';
    const settings = path.join(process.env.HAR_AGENT_HOME!, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(
      settings,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: '/x/otel-hook --provider claude-code' }] }] } }),
    );
    process.env.CLAUDE_CODE_SESSION_ID = SESSION.sessionId;
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  it('with the subagent id from the hook and a new otel-hook: the subagent is bound, its session is not', async () => {
    installHook('0.21.0');
    receiver(true);
    const launched = await launchEnvironment({
      repoPath: repo,
      agentId: 1,
      capture: true,
      workUnitId: 'W-1',
      subagentId: SUB_A.subagentId,
    });
    expect(launched.code).toBe(0);
    expect(attemptsOf(SUB_A)).toEqual([[launched.attemptId, true]]);
    expect(contextOf(SESSION)).toBeUndefined();
    expect(listSessionBindings(repo)).toEqual([expect.objectContaining({ subagentId: SUB_A.subagentId })]);
    expect(findWorkUnit(repo, automaticWorkUnitId(SESSION))).toBeUndefined();
    // A receiver that stores subagent segments gets the subagent's.
    expect(sentSegments()).toEqual([expect.objectContaining({ sessionId: SESSION.sessionId, subagentId: SUB_A.subagentId })]);
  });

  it('a receiver that never said it stores subagent segments still gets the launch, never the subagent\'s segment', async () => {
    installHook('0.21.0');
    receiver(undefined);
    const launched = await launchEnvironment({
      repoPath: repo,
      agentId: 1,
      capture: true,
      workUnitId: 'W-1',
      subagentId: SUB_A.subagentId,
    });
    expect(launched.code).toBe(0);
    // Gated on otel-hook alone: the subagent is bound, and otel-hook stamps its records itself.
    expect(attemptsOf(SUB_A)).toEqual([[launched.attemptId, true]]);
    expect(contextOf(SESSION)).toBeUndefined();
    const records = posted
      .filter((call) => call.url.endsWith('/v2/records'))
      .flatMap((call) => (call.body as { records: Array<{ type: string }> }).records);
    expect(records.map((record) => record.type)).toEqual(expect.arrayContaining(['WorkUnit', 'Attempt']));
    // Left out, not sent as its session's: the session's segments on that receiver stay as they were.
    expect(sentSegments()).toEqual([]);
  });

  it('an otel-hook that does not read subagent files: the launch binds the session, as before', async () => {
    installHook('0.20.0');
    receiver(true);
    const launched = await launchEnvironment({
      repoPath: repo,
      agentId: 1,
      capture: true,
      workUnitId: 'W-1',
      subagentId: SUB_A.subagentId,
    });
    expect(launched.code).toBe(0);
    expect(attemptsOf(SESSION)).toEqual([[launched.attemptId, true]]);
    expect(contextOf(SUB_A)).toBeUndefined();
    expect(listSessionBindings(repo)).toEqual([expect.objectContaining({ ...SESSION, kind: 'launch' })]);
    expect(listSessionBindings(repo)[0].subagentId).toBeUndefined();
    expect(fs.existsSync(path.join(home, '.har', 'sessions', 'claude_code', SESSION.sessionId))).toBe(false);
  });

  it('no subagent id (the session itself, or no hook installed): the launch binds the session', async () => {
    installHook('0.21.0');
    receiver(true);
    const launched = await launchEnvironment({ repoPath: repo, agentId: 1, capture: true, workUnitId: 'W-1' });
    expect(launched.code).toBe(0);
    expect(attemptsOf(SESSION)).toEqual([[launched.attemptId, true]]);
    expect(listSessionBindings(repo)).toEqual([expect.objectContaining({ ...SESSION, kind: 'launch' })]);
    expect(sentSegments()).toEqual([expect.objectContaining({ sessionId: SESSION.sessionId })]);
    expect(sentSegments()[0].subagentId).toBeUndefined();
  });
});
