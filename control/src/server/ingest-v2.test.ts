import fs from 'fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  GENAI_PRICES_LABEL,
  INGEST_V2_CONTRACT_CHECKS,
  INGEST_V2_FIXTURE_ATTEMPT_ID,
  INGEST_V2_FIXTURE_BLOBS,
  INGEST_V2_FIXTURE_COMMIT_SHA,
  INGEST_V2_FIXTURE_ENVELOPE,
  INGEST_V2_FIXTURE_REPOSITORY_URL,
  INGEST_V2_FIXTURE_RUNS,
  INGEST_V2_FIXTURE_SESSION_ID,
  INGEST_V2_FIXTURE_STATEMENT_DIGEST,
  INGEST_V2_FIXTURE_WORK_UNIT_ID,
  formatIngestV2ContractReport,
  ingestV2FixtureRecords,
  runIngestV2Contract,
} from '@har/schemas';

/**
 * Mission Control is the reference ingest v2 receiver (ADR 0005): the shared
 * contract checks pass against its route handlers, on a real SQLite database,
 * and the work unit view returns the fixture story from the joins.
 */

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('@/lib/db', async () => {
  const path = await import('path');
  const { clientFor, pushSchema, tempDirectory } = await import('@/server/testing/sqlite-db');
  state.dir = tempDirectory('mc-ingest-v2-');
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
import * as capabilitiesRoute from '@/app/api/v2/capabilities/route';
import * as recordsRoute from '@/app/api/v2/records/route';
import * as proofsRoute from '@/app/api/v2/proofs/route';
import * as missingRoute from '@/app/api/v2/evidence/missing/route';
import * as evidenceRoute from '@/app/api/v2/evidence/[sha256]/route';
import * as workUnitRoute from '@/app/api/v2/work-units/[workUnitId]/route';
import * as factoryRunRoute from '@/app/api/v2/factory-runs/[factoryRunId]/route';
import * as proofRoute from '@/app/api/v2/proofs/[digest]/route';
import { countV2Records } from '@/server/ingest-v2';
import { listRuns } from '@/server/run-history';
import { listChangeBatches } from '@/server/change-batches';
import { recordObservations } from '@/server/session-attribution';
import { ingestOtelMetricsJson } from '@/server/otel-ingest';
import { attemptUsageOf, type WorkUnitView } from '@/server/work-unit-view';

const BASE = 'http://mission-control.test/api';

/** Route a contract request to the Next route handler that serves its path. */
async function receiver(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const request = new Request(url, init);
  const route = url.pathname.replace(/^\/api\//, '');
  const params = <T>(value: T) => ({ params: Promise.resolve(value) });
  if (route === 'v2/capabilities') return capabilitiesRoute.GET();
  if (route === 'v2/records') return recordsRoute.POST(request);
  if (route === 'v2/proofs') return proofsRoute.POST(request);
  if (route === 'v2/evidence/missing') return missingRoute.POST(request);
  let match = route.match(/^v2\/evidence\/([^/]+)$/);
  if (match) {
    return request.method === 'PUT'
      ? evidenceRoute.PUT(request, params({ sha256: match[1] }))
      : evidenceRoute.GET(request, params({ sha256: match[1] }));
  }
  match = route.match(/^v2\/work-units\/([^/]+)$/);
  if (match) return workUnitRoute.GET(request, params({ workUnitId: match[1] }));
  match = route.match(/^v2\/factory-runs\/([^/]+)$/);
  if (match) return factoryRunRoute.GET(request, params({ factoryRunId: match[1] }));
  match = route.match(/^v2\/proofs\/([^/]+)$/);
  if (match) return proofRoute.GET(request, params({ digest: match[1] }));
  return new Response('not found', { status: 404 });
}

async function get<T>(route: string): Promise<{ status: number; body: T }> {
  const response = await receiver(`${BASE}/${route}`);
  return { status: response.status, body: (await response.json()) as T };
}

afterAll(async () => {
  await prisma.$disconnect();
  fs.rmSync(state.dir, { recursive: true, force: true });
});

describe('ingest v2 contract against Mission Control', () => {
  it('passes every contract check, twice in a row', async () => {
    for (let round = 0; round < 2; round += 1) {
      const results = await runIngestV2Contract({
        baseUrl: BASE,
        fetch: receiver,
        countRecords: (record) => countV2Records(record),
      });
      const report = formatIngestV2ContractReport(results);
      expect(results.map((result) => result.check)).toEqual([...INGEST_V2_CONTRACT_CHECKS]);
      expect(results.filter((result) => !result.pass || result.skipped), report).toEqual([]);
    }
  });

  it('rejects an attestation record whose envelope does not hash to its digest', async () => {
    const [attestation] = ingestV2FixtureRecords().filter((record) => record.type === 'Attestation');
    const response = await receiver(`${BASE}/v2/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ records: [{ ...attestation, statementDigest: `sha256:${'0'.repeat(64)}` }] }),
    });
    expect(response.status).toBe(422);
  });

  it('rejects the whole batch when an attestation record disagrees with its signed statement', async () => {
    const [attestation] = ingestV2FixtureRecords().filter((record) => record.type === 'Attestation');
    const before = await prisma.attestation.count();
    for (const lie of [
      { verdict: 'fail' },
      { trust: 'independent' },
      { factoryRunId: 'some-other-run' },
      { tree: 'f'.repeat(40) },
      { signer: 'someone@example.com' },
    ]) {
      const response = await receiver(`${BASE}/v2/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          records: [
            { type: 'WorkUnit', workUnitId: 'WU-LIE', repositoryUrl: 'https://github.com/acme/lie', links: [] },
            { ...attestation, ...lie },
          ],
        }),
      });
      expect(response.status, JSON.stringify(lie)).toBe(422);
      expect(((await response.json()) as { error: string }).error).toMatch(/disagrees with its signed statement/);
    }
    expect(await prisma.attestation.count()).toBe(before);
    expect(await prisma.workUnit.count({ where: { workUnitId: 'WU-LIE' } })).toBe(0);
  });

  it('stores the decoded statement and the first signature key id as the signer', async () => {
    const [attestation] = ingestV2FixtureRecords().filter((record) => record.type === 'Attestation');
    if (attestation.type !== 'Attestation') throw new Error('fixture');
    const envelope = { ...attestation.envelope, signatures: [{ sig: 'c2ln' }, { keyid: 'key-1', sig: 'c2ln' }] };
    const response = await receiver(`${BASE}/v2/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ records: [{ ...attestation, envelope, signer: 'key-1' }] }),
    });
    expect(response.status).toBe(200);
    const stored = await prisma.attestation.findUnique({ where: { statementDigest: attestation.statementDigest } });
    expect(stored).toMatchObject({
      factoryRunId: attestation.factoryRunId,
      tree: attestation.tree,
      verdict: attestation.verdict,
      trust: attestation.trust,
      signer: 'key-1',
    });
    // Put the fixture envelope back for the read checks below.
    await receiver(`${BASE}/v2/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ records: [attestation] }),
    });
  });

  it('answers a JSON body over the cap with 413 while reading it, chunked', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
        if (sent > 40) controller.close();
      },
    });
    const response = await recordsRoute.POST(
      new Request(`${BASE}/v2/records`, { method: 'POST', body, duplex: 'half' } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(sent).toBeLessThanOrEqual(34);
  });

  it('answers a body that is not JSON with 400', async () => {
    const response = await receiver(`${BASE}/v2/records`, { method: 'POST', body: '{not json' });
    expect(response.status).toBe(400);
  });
});

describe('work unit view', () => {
  beforeAll(async () => {
    // The contract uploads one blob; a CLI uploads every one it lists.
    for (const blob of Object.values(INGEST_V2_FIXTURE_BLOBS)) {
      await receiver(`${BASE}/v2/evidence/${blob.sha256}`, {
        method: 'PUT',
        headers: { 'content-type': blob.mediaType },
        body: new TextEncoder().encode(blob.content),
      });
    }
    // Usage stamped with the fixture attempt, in an unregistered-by-remote repository.
    await prisma.repository.create({ data: { id: 'repo-usage', path: '/home/dev/example-repo', gitRemote: null } });
    const observation = (key: string, at: string, costUsd: number | null) => ({
      agentTool: 'claude_code',
      sessionId: INGEST_V2_FIXTURE_SESSION_ID,
      observationKey: key,
      observedAt: new Date(at),
      granularity: 'request',
      source: 'otel' as const,
      producer: 'claude.api_request',
      model: 'claude-sonnet-4-5',
      tokensInput: 1000,
      tokensOutput: 500,
      costUsd,
      attemptId: INGEST_V2_FIXTURE_ATTEMPT_ID,
    });
    await recordObservations('repo-usage', [
      observation('req-1', '2026-11-25T10:32:00.000Z', 0.25),
      observation('req-2', '2026-11-25T10:50:00.000Z', null),
      // After the passing run finished: only the whole attempt counts it.
      observation('req-3', '2026-11-25T11:20:00.000Z', null),
    ]);
  });

  it('prices at ingest: a reported cost is kept, an estimate records the genai-prices release', async () => {
    const rows = await prisma.usageObservation.findMany({ orderBy: { observationKey: 'asc' } });
    expect(rows.map((row) => [row.observationKey, row.costSource, row.pricedWith])).toEqual([
      ['req-1', 'reported', null],
      ['req-2', 'estimated', GENAI_PRICES_LABEL],
      ['req-3', 'estimated', GENAI_PRICES_LABEL],
    ]);
    expect(Number(rows[0].costUsd)).toBe(0.25);
    expect(Number(rows[1].costUsd)).toBeGreaterThan(0);
  });

  it('joins work unit, attempts, factory runs, stages, evidence, proof, commits and usage', async () => {
    const { status, body } = await get<WorkUnitView>(`v2/work-units/${INGEST_V2_FIXTURE_WORK_UNIT_ID}`);
    expect(status).toBe(200);
    expect(body.workUnit).toMatchObject({
      workUnitId: INGEST_V2_FIXTURE_WORK_UNIT_ID,
      repositoryUrl: INGEST_V2_FIXTURE_REPOSITORY_URL,
      title: 'Ingest v2 contract fixture',
    });
    expect(body.attempts).toHaveLength(1);
    const [attempt] = body.attempts;
    expect(attempt).toMatchObject({ attemptId: INGEST_V2_FIXTURE_ATTEMPT_ID, slotId: '3' });
    expect(attempt.sessions).toEqual([
      expect.objectContaining({ agentTool: 'claude_code', sessionId: INGEST_V2_FIXTURE_SESSION_ID, reason: 'launch' }),
    ]);
    expect(attempt.factoryRuns.map((run) => [run.factoryRunId, run.verdict])).toEqual([
      [INGEST_V2_FIXTURE_RUNS.failing.id, 'fail'],
      [INGEST_V2_FIXTURE_RUNS.passing.id, 'pass'],
    ]);

    const [failing, passing] = attempt.factoryRuns;
    expect(failing.stages.map((stage) => [stage.stageId, stage.status])).toEqual([
      ['typecheck', 'passed'],
      ['unit-tests', 'failed'],
    ]);
    expect(failing.stages[1].log).toMatchObject({
      sha256: INGEST_V2_FIXTURE_BLOBS.failingUnitTestsLog.sha256,
      stored: true,
      href: `/api/v2/evidence/${INGEST_V2_FIXTURE_BLOBS.failingUnitTestsLog.sha256}`,
    });
    expect(failing.proof).toBeNull();
    expect(passing.stages[1].artifacts.map((artifact) => [artifact.name, artifact.sha256, artifact.stored])).toEqual([
      ['unit-tests.log', INGEST_V2_FIXTURE_BLOBS.passingUnitTestsLog.sha256, true],
      ['unit-tests/report.json', INGEST_V2_FIXTURE_BLOBS.passingReport.sha256, true],
    ]);
    expect(passing.proof).toMatchObject({
      statementDigest: INGEST_V2_FIXTURE_STATEMENT_DIGEST,
      verdict: 'pass',
      trust: 'self-reported',
      received: true,
    });
    expect(passing.commits).toEqual([
      expect.objectContaining({ commitSha: INGEST_V2_FIXTURE_COMMIT_SHA, proofDigest: INGEST_V2_FIXTURE_STATEMENT_DIGEST }),
    ]);

    // Usage by `factory.attempt.id`, up to each run's finishedAt.
    expect(failing.usage.byModel.map((model) => model.observations)).toEqual([1]);
    expect(passing.usage.byModel).toEqual([
      expect.objectContaining({
        model: 'claude-sonnet-4-5',
        observations: 2,
        tokensTotal: 3000,
        costSource: 'mixed',
        pricedWith: [GENAI_PRICES_LABEL],
      }),
    ]);
    expect(attempt.usage.byModel[0].observations).toBe(3);
  });

  it('keeps the measured size of stored evidence over the size a record claims', async () => {
    const blob = INGEST_V2_FIXTURE_BLOBS.passingReport;
    const response = await receiver(`${BASE}/v2/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ records: [{ type: 'EvidenceBlob', sha256: blob.sha256, size: 999_999, mediaType: blob.mediaType }] }),
    });
    expect(response.status).toBe(200);
    expect((await prisma.evidenceBlob.findUnique({ where: { sha256: blob.sha256 } }))?.size).toBe(blob.size);
    // Even a row whose size is wrong is served with the length of the bytes.
    await prisma.evidenceBlob.update({ where: { sha256: blob.sha256 }, data: { size: 5 } });
    const served = await receiver(`${BASE}/v2/evidence/${blob.sha256}`);
    expect(served.headers.get('content-length')).toBe(String(blob.size));
    expect(await served.text()).toBe(blob.content);
    await prisma.evidenceBlob.update({ where: { sha256: blob.sha256 }, data: { size: blob.size } });
  });

  it('answers an evidence upload over the cap with 413 while reading it, chunked', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
        if (sent > 200) controller.close();
      },
    });
    const response = await evidenceRoute.PUT(
      new Request(`${BASE}/v2/evidence/${'a'.repeat(64)}`, { method: 'PUT', body, duplex: 'half' } as RequestInit),
      { params: Promise.resolve({ sha256: 'a'.repeat(64) }) },
    );
    expect(response.status).toBe(413);
    expect(sent).toBeLessThanOrEqual(102);
  });

  it('serves the stored evidence bytes for a stage log', async () => {
    const blob = INGEST_V2_FIXTURE_BLOBS.failingUnitTestsLog;
    const response = await receiver(`${BASE}/v2/evidence/${blob.sha256}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(blob.content);
  });

  it('reads a factory run by id and a proof by digest', async () => {
    const run = await get<{ factoryRunId: string; traceId: string; proof: { statementDigest: string } }>(
      `v2/factory-runs/${INGEST_V2_FIXTURE_RUNS.passing.id}`,
    );
    expect(run.status).toBe(200);
    expect(run.body).toMatchObject({
      factoryRunId: INGEST_V2_FIXTURE_RUNS.passing.id,
      traceId: INGEST_V2_FIXTURE_RUNS.passing.traceId,
      proof: { statementDigest: INGEST_V2_FIXTURE_STATEMENT_DIGEST },
    });

    const proof = await get<{ statementDigest: string; factoryRunId: string; statement: { predicate: { verdict: string } }; envelope: unknown }>(
      `v2/proofs/${INGEST_V2_FIXTURE_STATEMENT_DIGEST}`,
    );
    expect(proof.status).toBe(200);
    expect(proof.body).toMatchObject({
      statementDigest: INGEST_V2_FIXTURE_STATEMENT_DIGEST,
      factoryRunId: INGEST_V2_FIXTURE_RUNS.passing.id,
      statement: { predicate: { verdict: 'pass' } },
    });
    expect(proof.body.envelope).toEqual(INGEST_V2_FIXTURE_ENVELOPE);
    expect((await get(`v2/factory-runs/unknown-run`)).status).toBe(404);
  });

  it('asks for the repository when two repositories use one work unit id', async () => {
    await receiver(`${BASE}/v2/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        records: [{ type: 'WorkUnit', workUnitId: INGEST_V2_FIXTURE_WORK_UNIT_ID, repositoryUrl: 'https://github.com/other/repo', links: [] }],
      }),
    });
    const ambiguous = await get<{ repositories: string[] }>(`v2/work-units/${INGEST_V2_FIXTURE_WORK_UNIT_ID}`);
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body.repositories.sort()).toEqual([INGEST_V2_FIXTURE_REPOSITORY_URL, 'https://github.com/other/repo'].sort());
    const scoped = await get<WorkUnitView>(
      `v2/work-units/${INGEST_V2_FIXTURE_WORK_UNIT_ID}?repository=${encodeURIComponent(INGEST_V2_FIXTURE_REPOSITORY_URL)}`,
    );
    expect(scoped.status).toBe(200);
    expect(scoped.body.attempts).toHaveLength(1);
  });

  it('advertises that it stores slotless attempts', async () => {
    const response = await receiver(`${BASE}/v2/capabilities`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ slotlessAttempts: true });
  });

  it('stores an automatic attempt: no slot, branch or base commit, launched by an agent session', async () => {
    const response = await receiver(`${BASE}/v2/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        records: [
          {
            type: 'WorkUnit',
            workUnitId: 'session-0123456789abcdef',
            repositoryUrl: 'https://github.com/acme/orchestrated',
            source: 'session',
            title: 'Claude Code session · ENG-1, ENG-2',
            links: [],
          },
          {
            type: 'Attempt',
            attemptId: 'attempt-automatic',
            workUnitId: 'session-0123456789abcdef',
            repositoryUrl: 'https://github.com/acme/orchestrated',
            slotId: null,
            branch: null,
            baseCommit: null,
            startedAt: '2026-11-25T10:00:00.000Z',
            endedAt: null,
            launchedBy: { agentTool: 'claude_code', sessionId: 'orchestrator-1' },
            telemetry: 'enabled',
          },
        ],
      }),
    });
    expect(response.status).toBe(200);
    const stored = await prisma.attempt.findUnique({ where: { attemptId: 'attempt-automatic' } });
    expect(stored).toMatchObject({ slotId: '', agentId: null, branch: null, baseCommit: null });
  });

  it('advertises that it stores subagent segments', async () => {
    const response = await receiver(`${BASE}/v2/capabilities`);
    expect(await response.json()).toMatchObject({ subagentSegments: true });
  });

  it("books a subagent's unstamped usage on its own segment, and its session's on the session's", async () => {
    const session = 'parent-session-602';
    const attempt = (attemptId: string, workUnitId: string, slotId: string) => [
      { type: 'WorkUnit', workUnitId, repositoryUrl: 'https://github.com/acme/subagents', source: 'github', links: [] },
      {
        type: 'Attempt',
        attemptId,
        workUnitId,
        repositoryUrl: 'https://github.com/acme/subagents',
        slotId,
        branch: `branch-${slotId}`,
        baseCommit: 'a'.repeat(40),
        startedAt: '2026-11-26T10:00:00.000Z',
        endedAt: null,
      },
    ];
    const segment = (attemptId: string, subagentId?: string) => ({
      type: 'SessionSegment',
      agentTool: 'claude_code',
      sessionId: session,
      ...(subagentId ? { subagentId } : {}),
      attemptId,
      from: '2026-11-26T10:00:00.000Z',
      to: null,
      reason: 'launch',
      attributes: { 'factory.attempt.id': attemptId },
    });
    const response = await receiver(`${BASE}/v2/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        records: [
          ...attempt('attempt-sub-a', 'W-SUB-A', '1'),
          ...attempt('attempt-session', 'W-SESSION', '2'),
          // The same instant for both: the subagent's segment is a record of its own.
          segment('attempt-sub-a', 'sub-a'),
          segment('attempt-session'),
        ],
      }),
    });
    expect(response.status).toBe(200);
    expect(await prisma.sessionSegment.count({ where: { sessionId: session, kind: 'segment' } })).toBe(2);
    await prisma.repository.create({ data: { id: 'repo-subagents', path: '/home/dev/subagents', gitRemote: null } });
    const usage = (key: string, tokensInput: number, subagentId?: string) => ({
      agentTool: 'claude_code',
      sessionId: session,
      ...(subagentId ? { subagentId } : {}),
      observationKey: key,
      observedAt: new Date('2026-11-26T10:30:00.000Z'),
      granularity: 'request',
      source: 'otel' as const,
      producer: 'claude.api_request',
      model: 'claude-sonnet-4-5',
      tokensInput,
      tokensOutput: 0,
      costUsd: 0,
    });
    await recordObservations('repo-subagents', [
      usage('session-own', 100),
      usage('sub-a', 10, 'sub-a'),
      // A subagent with no segment of its own takes its session's.
      usage('sub-b', 1, 'sub-b'),
    ]);
    expect((await attemptUsageOf('attempt-sub-a')).tokensTotal).toBe(10);
    expect((await attemptUsageOf('attempt-session')).tokensTotal).toBe(101);
  });

  it('keeps an attempt in its repository when a later record of it has no repository URL', async () => {
    const attempt = {
      type: 'Attempt',
      attemptId: 'attempt-ended-without-url',
      workUnitId: 'WU-ENDED',
      repositoryUrl: 'https://github.com/acme/ended',
      slotId: '1',
      branch: 'main-har-agent-1',
      baseCommit: 'a'.repeat(40),
      startedAt: '2026-11-25T10:00:00.000Z',
      endedAt: null,
    };
    const post = (records: unknown[]) =>
      receiver(`${BASE}/v2/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ records }),
      });
    await post([{ type: 'WorkUnit', workUnitId: 'WU-ENDED', repositoryUrl: attempt.repositoryUrl, links: [] }, attempt]);
    await post([{ ...attempt, repositoryUrl: null, endedAt: '2026-11-25T11:00:00.000Z' }]);
    const view = await get<WorkUnitView>(`v2/work-units/WU-ENDED?repository=${encodeURIComponent(attempt.repositoryUrl)}`);
    expect(view.status).toBe(200);
    expect(view.body.attempts.map((row) => [row.attemptId, row.endedAt])).toEqual([
      ['attempt-ended-without-url', '2026-11-25T11:00:00.000Z'],
    ]);
  });

  describe('factory run repository', () => {
    const post = (records: unknown[]) =>
      receiver(`${BASE}/v2/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ records }),
      });
    const run = (factoryRunId: string, fields: { attemptId: string | null; repositoryUrl?: string | null }) => ({
      type: 'FactoryRun',
      factoryRunId,
      ...fields,
      tree: 'b'.repeat(40),
      verdict: 'pass',
      policy: { id: 'har-verify-full', required: [] },
      traceId: 'c'.repeat(32),
      startedAt: '2026-11-25T12:00:00.000Z',
      finishedAt: '2026-11-25T12:01:00.000Z',
      sessions: [],
      stages: [],
    });
    const stored = (factoryRunId: string) =>
      prisma.factoryRun.findUniqueOrThrow({
        where: { factoryRunId },
        select: { attemptId: true, repositoryKey: true, repositoryId: true },
      });

    beforeAll(async () => {
      await prisma.repository.create({
        data: { id: 'repo-solo', path: '/home/dev/solo', gitRemote: 'https://github.com/acme/solo.git' },
      });
    });

    it('places a run without an attempt by its repository URL', async () => {
      expect((await post([run('run-outside-slot', { attemptId: null, repositoryUrl: 'https://github.com/acme/solo' })])).status).toBe(200);
      expect(await stored('run-outside-slot')).toEqual({
        attemptId: null,
        repositoryKey: 'github.com/acme/solo',
        repositoryId: 'repo-solo',
      });
    });

    it("places a run by its attempt's repository when the two disagree", async () => {
      await post([run('run-attempt-wins', { attemptId: 'attempt-ended-without-url', repositoryUrl: 'https://github.com/acme/solo' })]);
      expect(await stored('run-attempt-wins')).toMatchObject({
        attemptId: 'attempt-ended-without-url',
        repositoryKey: 'github.com/acme/ended',
        repositoryId: null,
      });
    });

    it('stores a verification pipeline run as no full verify, and leaves it out of the verify runs and verified trees (BE-3855)', async () => {
      const line = {
        ...run('run-line-gate', { attemptId: null, repositoryUrl: 'https://github.com/acme/solo' }),
        policy: { id: 'line:security/scan', required: [] },
        factoryLine: 'security',
        station: 'scan',
        startedAt: '2026-11-25T13:00:00.000Z',
        finishedAt: '2026-11-25T13:01:00.000Z',
      };
      expect((await post([line])).status).toBe(200);
      // A 1.x run, stored without a policy, is still a verify.
      await prisma.factoryRun.create({
        data: { factoryRunId: 'run-no-policy', repositoryId: 'repo-solo', tree: 'd'.repeat(40), status: 'pass', startedAt: new Date('2026-11-25T11:00:00.000Z') },
      });

      expect(await prisma.factoryRun.findUniqueOrThrow({ where: { factoryRunId: 'run-line-gate' }, select: { full: true } })).toEqual({ full: false });
      expect(await prisma.factoryRun.findUniqueOrThrow({ where: { factoryRunId: 'run-outside-slot' }, select: { full: true } })).toEqual({ full: true });
      const verifyRuns = (await listRuns({ repositoryIds: ['repo-solo'], take: 50 })).map((row) => row.runId);
      expect(verifyRuns).toEqual(expect.arrayContaining(['run-outside-slot', 'run-no-policy']));
      expect(verifyRuns).not.toContain('run-line-gate');
      const trees = (await listChangeBatches('repo-solo')).map((batch) => batch.validationId);
      expect(trees).toEqual(expect.arrayContaining(['run-outside-slot', 'run-no-policy']));
      expect(trees).not.toContain('run-line-gate');
    });

    it('stores a quick verify (har-verify-quick) as a verify that is not full', async () => {
      const quick = {
        ...run('run-quick-verify', { attemptId: null, repositoryUrl: 'https://github.com/acme/solo' }),
        policy: { id: 'har-verify-quick', required: [] },
        factoryLine: 'verify',
        station: 'quick',
      };
      expect((await post([quick])).status).toBe(200);
      expect(await prisma.factoryRun.findUniqueOrThrow({ where: { factoryRunId: 'run-quick-verify' }, select: { full: true } })).toEqual({ full: false });
      expect((await listRuns({ repositoryIds: ['repo-solo'], take: 50 })).map((row) => row.runId)).toContain('run-quick-verify');
    });

    it('keeps the stored attempt and repository when the same run is sent again without them', async () => {
      await post([run('run-resent', { attemptId: 'attempt-ended-without-url', repositoryUrl: 'https://github.com/acme/ended' })]);
      await post([run('run-resent', { attemptId: null, repositoryUrl: null })]);
      expect(await stored('run-resent')).toMatchObject({
        attemptId: 'attempt-ended-without-url',
        repositoryKey: 'github.com/acme/ended',
      });
      await post([run('run-outside-slot', { attemptId: null })]);
      expect(await stored('run-outside-slot')).toEqual({
        attemptId: null,
        repositoryKey: 'github.com/acme/solo',
        repositoryId: 'repo-solo',
      });
    });
  });
});

describe('OTLP metrics from otel-hook', () => {
  const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
  const payload = (provider: string, points: Array<{ value: number; at: string }>) => ({
    resourceMetrics: [
      {
        resource: { attributes: [str('otelhook.provider.id', provider), str('service.name', 'otel-hook')] },
        scopeMetrics: [
          {
            metrics: [
              {
                name: 'gen_ai.client.token.usage',
                unit: '{token}',
                sum: {
                  aggregationTemporality: 2,
                  isMonotonic: true,
                  dataPoints: points.map((point) => ({
                    asInt: String(point.value),
                    timeUnixNano: `${BigInt(Date.parse(point.at)) * 1_000_000n}`,
                    attributes: [
                      str('gen_ai.token.type', 'input'),
                      str('session.id', 'codex-session-1'),
                      str('factory.attempt.id', INGEST_V2_FIXTURE_ATTEMPT_ID),
                    ],
                  })),
                },
              },
            ],
          },
        ],
      },
    ],
  });

  it('keeps the latest value of a running total, never the sum, and ignores an older point delivered late', async () => {
    await ingestOtelMetricsJson(
      payload('codex', [
        { value: 100, at: '2026-11-25T10:00:00.000Z' },
        { value: 250, at: '2026-11-25T10:05:00.000Z' },
      ]),
    );
    await ingestOtelMetricsJson(payload('codex', [{ value: 180, at: '2026-11-25T10:03:00.000Z' }]));
    const series = await prisma.metricSeries.findMany({ where: { providerId: 'codex' } });
    expect(series).toHaveLength(1);
    expect(series[0]).toMatchObject({
      name: 'gen_ai.client.token.usage',
      value: 250,
      temporality: 'cumulative',
      unit: '{token}',
      sessionId: 'codex-session-1',
      attemptId: INGEST_V2_FIXTURE_ATTEMPT_ID,
    });

    await ingestOtelMetricsJson(payload('codex', [{ value: 400, at: '2026-11-25T10:09:00.000Z' }]));
    expect((await prisma.metricSeries.findFirstOrThrow({ where: { providerId: 'codex' } })).value).toBe(400);
  });

  it('keeps otel-hook metrics for Claude Code too: otel-hook is its only telemetry source', async () => {
    const result = await ingestOtelMetricsJson(payload('claude-code', [{ value: 999, at: '2026-11-25T10:00:00.000Z' }]));
    expect(result.accepted).toBe(1);
    expect(result.dropped).toBe(0);
    expect(await prisma.metricSeries.count({ where: { providerId: 'claude-code' } })).toBe(1);
  });
});
