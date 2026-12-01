import { describe, expect, it } from 'vitest';
import {
  isLegacyAttempt,
  liveAttemptIds,
  liveSlotOf,
  liveSlotTotals,
  type LiveAttemptFacts,
  type SlotOccupancyFacts,
} from '@/lib/work-unit-live';

const at = (iso: string) => new Date(iso);

function v2(overrides: Partial<LiveAttemptFacts> & { attemptId: string }): LiveAttemptFacts {
  return {
    repositoryKey: 'github.com/acme/app',
    repositoryId: null,
    slotId: '1',
    agentId: 1,
    startedAt: at('2026-11-30T22:00:00Z'),
    endedAt: null,
    sessionKey: null,
    workDir: null,
    worktreePath: null,
    ...overrides,
  };
}

/** A 1.x attempt carried over by the migration: local facts set, never ended. */
function legacy(overrides: Partial<LiveAttemptFacts> & { attemptId: string }): LiveAttemptFacts {
  return v2({
    sessionKey: 'main-7dfee-har-agent-1-1tp8',
    workDir: '/worktrees/main-7dfee-har-agent-1-1tp8',
    worktreePath: '/worktrees/main-7dfee-har-agent-1-1tp8',
    startedAt: at('2026-11-13T16:58:30Z'),
    ...overrides,
  });
}

function slotRow(overrides: Partial<SlotOccupancyFacts> & { slotId: number }): SlotOccupancyFacts {
  return {
    repositoryId: 'repo-1',
    active: true,
    attemptId: null,
    occupancyKey: null,
    updatedAt: at('2026-11-30T23:00:00Z'),
    ...overrides,
  };
}

describe('isLegacyAttempt', () => {
  it('knows a 1.x attempt by its local facts or a repository-id key', () => {
    expect(isLegacyAttempt(legacy({ attemptId: 'a' }))).toBe(true);
    expect(isLegacyAttempt(v2({ attemptId: 'a', workDir: '/w' }))).toBe(true);
    expect(isLegacyAttempt(v2({ attemptId: 'a', repositoryKey: 'repo:5e1a' }))).toBe(true);
    expect(isLegacyAttempt(v2({ attemptId: 'a' }))).toBe(false);
    expect(isLegacyAttempt(v2({ attemptId: 'a', repositoryKey: '' }))).toBe(false);
  });
});

describe('liveAttemptIds (#557)', () => {
  it('never counts a 1.x attempt, even open and with its slot row still active', () => {
    const attempts = [legacy({ attemptId: 'old-7900', repositoryId: 'repo-1' })];
    const slots = [
      slotRow({ slotId: 1, attemptId: 'old-7900', occupancyKey: 'attempt::old-7900', updatedAt: at('2026-11-24T16:35:12Z') }),
    ];
    expect(liveAttemptIds(attempts, slots).size).toBe(0);
  });

  it('counts an open 2.0 attempt and puts its unit on that slot', () => {
    const attempts = [legacy({ attemptId: 'old-7900', repositoryId: 'repo-1' }), v2({ attemptId: 'gf-1' })];
    const live = liveAttemptIds(attempts);
    expect([...live]).toEqual(['gf-1']);
    expect(liveSlotOf([attempts[1]], live)).toMatchObject({ attemptId: 'gf-1', slotId: 1, slotLabel: '1' });
    expect(liveSlotOf([attempts[0]], live)).toBeNull();
  });

  it('does not count an ended 2.0 attempt', () => {
    expect(liveAttemptIds([v2({ attemptId: 'done', endedAt: at('2026-11-30T23:30:00Z') })]).size).toBe(0);
  });

  it('treats an open attempt as stale once a later launch took its slot', () => {
    const earlier = v2({ attemptId: 'earlier', startedAt: at('2026-11-20T10:00:00Z') });
    const later = v2({ attemptId: 'later', startedAt: at('2026-11-30T10:00:00Z') });
    const otherSlot = v2({ attemptId: 'other-slot', slotId: '2', agentId: 2, startedAt: at('2026-11-10T10:00:00Z') });
    const otherRepo = v2({ attemptId: 'other-repo', repositoryKey: 'github.com/acme/api', startedAt: at('2026-11-10T10:00:00Z') });
    expect([...liveAttemptIds([earlier, later, otherSlot, otherRepo])].sort()).toEqual(['later', 'other-repo', 'other-slot']);
  });

  it('treats an attempt as stale when its slot synced idle or another occupancy since it started', () => {
    const attempt = v2({ attemptId: 'a', repositoryId: 'repo-1' });
    expect(liveAttemptIds([attempt], [slotRow({ slotId: 1, active: false })]).size).toBe(0);
    expect(liveAttemptIds([attempt], [slotRow({ slotId: 1, attemptId: 'b' })]).size).toBe(0);
    expect(liveAttemptIds([attempt], [slotRow({ slotId: 1, occupancyKey: 'attempt::b' })]).size).toBe(0);
    // The slot still names it, or only synced before it started: live.
    expect(liveAttemptIds([attempt], [slotRow({ slotId: 1, attemptId: 'a', occupancyKey: 'attempt::a' })]).size).toBe(1);
    expect(
      liveAttemptIds([attempt], [slotRow({ slotId: 1, active: false, updatedAt: at('2026-11-24T00:00:00Z') })]).size,
    ).toBe(1);
  });
});

describe('liveSlotTotals', () => {
  it('counts live slots and their repositories, not slot rows marked active', () => {
    const attempts = [
      legacy({ attemptId: 'old-1', repositoryId: 'repo-1' }),
      legacy({ attemptId: 'old-2', repositoryId: 'repo-1', slotId: '2', agentId: 2 }),
      v2({ attemptId: 'gf-1' }),
      v2({ attemptId: 'gf-2', slotId: '2', agentId: 2 }),
      v2({ attemptId: 'aff-1', repositoryKey: 'github.com/acme/affine' }),
      v2({ attemptId: 'gone', repositoryKey: 'github.com/acme/affine', slotId: '3', agentId: 3, endedAt: at('2026-11-30T23:00:00Z') }),
    ];
    const live = liveAttemptIds(attempts);
    expect(liveSlotTotals(attempts, live)).toEqual({ slots: 3, repositories: 2 });
  });
});
