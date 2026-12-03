import fs from 'fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { occupancyKeyForAttempt } from '@har/schemas';

/**
 * #565: `har env launch` records a provisional segment for the session that ran
 * it. Mission Control charges the launcher to the attempt only once the
 * launcher's own tool events target the slot's worktree; an orchestrator that
 * launches slots for other sessions keeps its usage, unattributed.
 */

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('@/lib/db', async () => {
  const path = await import('path');
  const { clientFor, pushSchema, tempDirectory } = await import('@/server/testing/sqlite-db');
  state.dir = tempDirectory('mc-launch-attribution-');
  const file = path.join(state.dir, 'control.db');
  pushSchema(file);
  return { prisma: clientFor(file) };
});

vi.mock('@/server/git-worktrees', () => ({
  WORKTREE_MISS_REFRESH_MS: 0,
  listLinkedWorktrees: () => ({ worktrees: [] }),
}));

import { prisma } from '@/lib/db';
import * as recordsRoute from '@/app/api/v2/records/route';
import { recordBindings, recordObservations } from '@/server/session-attribution';
import { attemptUsageOf, getWorkUnitView, type AttemptView } from '@/server/work-unit-view';

const REPOSITORY_ID = 'repo-launch';
const REPOSITORY_URL = 'https://github.com/acme/launch-attribution';
const attemptOf = (slot: number) => `56500000-0000-4000-8000-00000000000${slot}`;
const branchOf = (slot: number) => `main-5650-har-agent-${slot}-abcd`;
const at = (time: string) => `2026-11-12T${time}:00.000Z`;

async function post(records: unknown[]): Promise<void> {
  const response = await recordsRoute.POST(
    new Request('http://mission-control.test/api/v2/records', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ records }),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

/** A work unit and its attempt in `slot`, as `har env launch` sends them. */
async function slotAttempt(slot: number, startedAt: string, endedAt: string | null = null): Promise<void> {
  await post([
    { type: 'WorkUnit', workUnitId: `WU-${slot}`, repositoryUrl: REPOSITORY_URL, source: 'github', links: [] },
    {
      type: 'Attempt',
      attemptId: attemptOf(slot),
      workUnitId: `WU-${slot}`,
      repositoryUrl: REPOSITORY_URL,
      slotId: String(slot),
      branch: branchOf(slot),
      baseCommit: 'a'.repeat(40),
      startedAt,
      endedAt,
    },
  ]);
}

/** A session segment as the CLI sends it: provisional for a launch (`to` = `from`). */
async function segment(sessionId: string, slot: number, from: string, to: string | null, reason = 'launch'): Promise<void> {
  await post([
    {
      type: 'SessionSegment',
      agentTool: 'claude_code',
      sessionId,
      attemptId: attemptOf(slot),
      from,
      to,
      reason,
      attributes: {
        'factory.work_unit.id': `WU-${slot}`,
        'factory.attempt.id': attemptOf(slot),
        'factory.slot.id': String(slot),
        'vcs.repository.url.full': REPOSITORY_URL,
        'vcs.ref.head.name': branchOf(slot),
      },
    },
  ]);
}

/** One model request; `attemptId` when otel-hook stamped it or Mission Control placed it. */
async function request(
  sessionId: string,
  key: string,
  observedAt: string,
  tokens: number,
  options: { attemptId?: string; subagentId?: string } = {},
): Promise<void> {
  await recordObservations(REPOSITORY_ID, [
    {
      agentTool: 'claude_code',
      sessionId,
      subagentId: options.subagentId ?? null,
      observationKey: key,
      observedAt: new Date(observedAt),
      granularity: 'request',
      source: 'otel',
      producer: 'otelhook.generation',
      model: 'claude-sonnet-4-5',
      tokensInput: tokens,
      costUsd: 0,
      attemptId: options.attemptId ?? null,
    },
  ]);
}

/** A tool event of the session (or one subagent) that targeted the slot's worktree. */
async function toolEventIn(sessionId: string, slot: number, when: string, subagentId?: string): Promise<void> {
  await recordBindings(
    REPOSITORY_ID,
    [
      {
        agentTool: 'claude_code',
        sessionId,
        subagentId: subagentId ?? null,
        kind: 'observed',
        slotId: slot,
        occupancyKey: occupancyKeyForAttempt(attemptOf(slot)),
        branch: branchOf(slot),
        at: new Date(when),
      },
    ],
    'otel',
  );
}

async function tokensOf(slot: number): Promise<number> {
  return (await attemptUsageOf(attemptOf(slot))).tokensTotal;
}

async function viewOf(slot: number): Promise<AttemptView> {
  const lookup = await getWorkUnitView(`WU-${slot}`);
  if (lookup.status !== 'found') throw new Error(`work unit WU-${slot}: ${lookup.status}`);
  return lookup.view.attempts[0];
}

beforeAll(async () => {
  await prisma.repository.create({ data: { id: REPOSITORY_ID, path: '/home/dev/launch-attribution', gitRemote: REPOSITORY_URL } });
});

afterAll(async () => {
  await prisma.$disconnect();
  fs.rmSync(state.dir, { recursive: true, force: true });
});

describe('an orchestrator launching 3 slots, with a worker in each', () => {
  beforeAll(async () => {
    for (const [slot, launchedAt] of [[1, '10:00'], [2, '10:10'], [3, '10:20']] as const) {
      await slotAttempt(slot, at(launchedAt));
      await segment('orchestrator', slot, at(launchedAt), at(launchedAt));
    }
    // Every worker's own requests reach its attempt (stamped or placed by its work dir).
    await request('worker-1', 'w1', at('10:05'), 100, { attemptId: attemptOf(1) });
    await request('worker-2', 'w2', at('10:15'), 200, { attemptId: attemptOf(2) });
    await request('worker-3', 'w3', at('10:25'), 300, { attemptId: attemptOf(3) });
    // The orchestrator between launches, after the last one, and much later.
    await request('orchestrator', 'o1', at('10:02'), 10_000);
    await request('orchestrator', 'o2', at('10:12'), 20_000);
    await request('orchestrator', 'o3', at('10:22'), 40_000);
    await request('orchestrator', 'o4', at('11:30'), 80_000);
    // It reads a file in slot 1 after it moved on to launch the others: no evidence for slot 1's launch.
    await toolEventIn('orchestrator', 1, at('10:30'));
  });

  it('charges each attempt with its worker only', async () => {
    expect(await tokensOf(1)).toBe(100);
    expect(await tokensOf(2)).toBe(200);
    expect(await tokensOf(3)).toBe(300);
  });

  it('does not list the orchestrator among the attempt sessions', async () => {
    for (const slot of [1, 2, 3]) {
      expect((await viewOf(slot)).sessions.map((session) => session.sessionId)).not.toContain('orchestrator');
    }
  });
});

describe('the single-agent flow: one session launches a slot and works in it', () => {
  // Slot 4 as HAR 2.0.0-next.17 recorded it (an open launch segment, closed at
  // teardown); slot 5 the same session story with a provisional launch.
  async function story(slot: number, sessionId: string): Promise<void> {
    await slotAttempt(slot, at('12:00'), at('13:00'));
    await request(sessionId, `${sessionId}-plan`, at('11:50'), 1);
    await request(sessionId, `${sessionId}-after-launch`, at('12:01'), 10);
    await request(sessionId, `${sessionId}-placed`, at('12:03'), 100, { attemptId: attemptOf(slot) });
    await request(sessionId, `${sessionId}-explore`, at('12:10'), 1_000, { subagentId: 'explore-1' });
    await request(sessionId, `${sessionId}-late`, at('12:30'), 10_000);
    await request(sessionId, `${sessionId}-after-end`, at('13:10'), 100_000);
  }

  beforeAll(async () => {
    await story(4, 'solo-before');
    await segment('solo-before', 4, at('12:00'), at('13:00'));
    await story(5, 'solo');
    await segment('solo', 5, at('12:00'), at('12:00'));
    // Its first edit in the slot's work dir.
    await toolEventIn('solo', 5, at('12:02'));
  });

  it('charges the session exactly as an open launch segment did', async () => {
    expect(await tokensOf(4)).toBe(11_110);
    expect(await tokensOf(5)).toBe(await tokensOf(4));
  });

  it('lists the session from its launch to the end of the attempt', async () => {
    expect((await viewOf(5)).sessions).toEqual([
      { agentTool: 'claude_code', sessionId: 'solo', from: at('12:00'), to: at('13:00'), reason: 'launch' },
    ]);
  });
});

describe('a subagent launching a slot (its commands carry the parent session id)', () => {
  beforeAll(async () => {
    await slotAttempt(6, at('14:00'));
    await segment('parent', 6, at('14:00'), at('14:00'));
    await toolEventIn('parent', 6, at('14:01'), 'launcher-subagent');
    await request('parent', 'p-own', at('14:05'), 1);
    await request('parent', 'p-sub', at('14:06'), 10, { subagentId: 'launcher-subagent' });
    await request('parent', 'p-other-sub', at('14:07'), 100, { subagentId: 'research-subagent' });
    await request('parent', 'p-later', at('14:30'), 1_000);
  });

  it('charges the subagent that works in the slot, not its parent', async () => {
    expect(await tokensOf(6)).toBe(10);
  });

  it('lists the session once', async () => {
    expect((await viewOf(6)).sessions.map((session) => [session.sessionId, session.from, session.to])).toEqual([
      ['parent', at('14:00'), null],
    ]);
  });
});
