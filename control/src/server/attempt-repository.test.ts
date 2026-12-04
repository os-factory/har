import fs from 'fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INGEST_V2_FIXTURE_ATTEMPT_ID,
  INGEST_V2_FIXTURE_BRANCH,
  INGEST_V2_FIXTURE_REPOSITORY_URL,
  ingestV2FixtureRecords,
  type IngestV2Record,
} from '@har/schemas';

/**
 * An attempt's records reach Mission Control before the slot sync says which
 * registered checkout holds the attempt. When the URL alone cannot name the
 * repository (no remote, or one remote shared by several registered
 * checkouts, as this monorepo's three harnesses share one), the slot sync
 * fills `repositoryId` on the records stored without one.
 */

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('@/lib/db', async () => {
  const path = await import('path');
  const { clientFor, pushSchema, tempDirectory } = await import('@/server/testing/sqlite-db');
  state.dir = tempDirectory('mc-attempt-repository-');
  const file = path.join(state.dir, 'control.db');
  pushSchema(file);
  process.env.HAR_CONTROL_EVIDENCE_DIR = path.join(state.dir, 'evidence');
  return { prisma: clientFor(file) };
});

vi.mock('@/server/git-worktrees', () => ({
  WORKTREE_MISS_REFRESH_MS: 0,
  listLinkedWorktrees: () => ({ worktrees: [] }),
}));

import { prisma } from '@/lib/db';
import { ingestV2Records } from '@/server/ingest-v2';
import { syncSlots } from '@/server/repositories';

afterAll(async () => {
  await prisma.$disconnect();
  fs.rmSync(state.dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await prisma.agentSlot.deleteMany();
  await prisma.attestation.deleteMany();
  await prisma.commitBinding.deleteMany();
  await prisma.stageResult.deleteMany();
  await prisma.factoryRun.deleteMany();
  await prisma.sessionSegment.deleteMany();
  await prisma.attempt.deleteMany();
  await prisma.workUnit.deleteMany();
  await prisma.evidenceBlob.deleteMany();
  await prisma.repository.deleteMany();
});

/** The fixture story, with every repository URL replaced (null: a checkout without a remote). */
function storyWithUrl(url: string | null): IngestV2Record[] {
  return ingestV2FixtureRecords().map((record) => {
    if (record.type === 'WorkUnit' || record.type === 'Attempt') return { ...record, repositoryUrl: url };
    if (record.type === 'SessionSegment') {
      const attributes = { ...record.attributes };
      if (url) attributes['vcs.repository.url.full'] = url;
      else delete attributes['vcs.repository.url.full'];
      return { ...record, attributes };
    }
    return record;
  });
}

async function ingest(records: IngestV2Record[]) {
  const reply = await ingestV2Records({ records });
  expect(reply.status).toBe(200);
}

async function slotHoldsAttempt(repositoryId: string) {
  await syncSlots(repositoryId, {
    generatedAt: new Date().toISOString(),
    slots: [
      {
        agentId: 3,
        active: true,
        harnessUsage: 'cli',
        attemptId: INGEST_V2_FIXTURE_ATTEMPT_ID,
        branch: INGEST_V2_FIXTURE_BRANCH,
        workDir: `/worktrees/${repositoryId}`,
      },
    ],
  });
}

/** `repositoryId` of every record of the fixture attempt. */
async function repositoryIds() {
  const pick = <T extends { repositoryId: string | null }>(rows: T[]) => [...new Set(rows.map((row) => row.repositoryId))];
  return {
    attempt: pick(await prisma.attempt.findMany()),
    workUnit: pick(await prisma.workUnit.findMany()),
    factoryRuns: pick(await prisma.factoryRun.findMany()),
    segments: pick(await prisma.sessionSegment.findMany()),
    commitBindings: pick(await prisma.commitBinding.findMany()),
    attestations: pick(await prisma.attestation.findMany()),
  };
}

const everywhere = (value: string | null) => ({
  attempt: [value],
  workUnit: [value],
  factoryRuns: [value],
  segments: [value],
  commitBindings: [value],
  attestations: [value],
});

describe('repository of an attempt placed by the slot sync', () => {
  it('shared remote: the checkout whose slot holds the attempt, on every record of it', async () => {
    for (const id of ['repo-root', 'repo-control', 'repo-docs']) {
      await prisma.repository.create({ data: { id, path: `/mono/${id}`, gitRemote: `${INGEST_V2_FIXTURE_REPOSITORY_URL}.git` } });
    }
    await ingest(storyWithUrl(INGEST_V2_FIXTURE_REPOSITORY_URL));
    expect(await repositoryIds()).toEqual(everywhere(null));

    await slotHoldsAttempt('repo-control');
    expect(await repositoryIds()).toEqual(everywhere('repo-control'));

    // An unchanged resend keeps it; a later slot sync of another checkout never moves it.
    await ingest(storyWithUrl(INGEST_V2_FIXTURE_REPOSITORY_URL));
    await prisma.agentSlot.deleteMany();
    await slotHoldsAttempt('repo-docs');
    expect(await repositoryIds()).toEqual(everywhere('repo-control'));
  });

  it('no remote: never guessed from the one remote-less checkout, placed once a slot holds the attempt', async () => {
    await prisma.repository.create({ data: { id: 'repo-local', path: '/home/dev/local', gitRemote: null } });
    await prisma.repository.create({ data: { id: 'repo-hosted', path: '/home/dev/hosted', gitRemote: 'git@github.com:acme/hosted.git' } });
    await ingest(storyWithUrl(null));
    expect(await repositoryIds()).toEqual(everywhere(null));

    await slotHoldsAttempt('repo-local');
    expect(await repositoryIds()).toEqual(everywhere('repo-local'));
  });

  it('no remote, slot synced first: the attempt is placed when it arrives', async () => {
    await prisma.repository.create({ data: { id: 'repo-local', path: '/home/dev/local', gitRemote: null } });
    await slotHoldsAttempt('repo-local');
    await ingest(storyWithUrl(null));
    expect(await repositoryIds()).toEqual(everywhere('repo-local'));
  });

  it('a slot of a checkout with another remote never takes the attempt', async () => {
    await prisma.repository.create({ data: { id: 'repo-a', path: '/a', gitRemote: `${INGEST_V2_FIXTURE_REPOSITORY_URL}.git` } });
    await prisma.repository.create({ data: { id: 'repo-b', path: '/b', gitRemote: `${INGEST_V2_FIXTURE_REPOSITORY_URL}.git` } });
    await prisma.repository.create({ data: { id: 'repo-other', path: '/other', gitRemote: 'https://github.com/acme/other.git' } });
    await ingest(storyWithUrl(INGEST_V2_FIXTURE_REPOSITORY_URL));
    await slotHoldsAttempt('repo-other');
    expect(await repositoryIds()).toEqual(everywhere(null));
  });
});
