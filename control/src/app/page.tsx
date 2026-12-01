import * as fs from 'fs';
import { Suspense } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { AttentionPanel } from '@/components/attention-panel';
import { WorktreeGrid, type WorktreeRow } from '@/components/worktree-grid';
import { attentionItems } from '@/lib/attention';
import { onDiskWhenHostVisible } from '@/lib/repo-hygiene';
import { classifyWorktreeCleanup } from '@/lib/worktree-cleanup-plan';
import { listSessionWorktrees } from '@/server/repositories';
import { loadLatestVerifyBySlot } from '@/server/slot-verify';
import { loadUsageView, type UsageView } from '@/server/session-attribution';
import { summarizeUsageForBranch } from '@/server/usage';
import { loadLiveSlotTotals } from '@/server/work-units';

export const dynamic = 'force-dynamic';

export default async function NowPage() {
  const [slots, live] = await Promise.all([listSessionWorktrees(), loadLiveSlotTotals()]);
  const latestVerify = await loadLatestVerifyBySlot(slots);
  // ADR 0003: slot usage is derived per repository — load each one's view once.
  const views = new Map<string, Promise<UsageView>>();
  const viewFor = (repositoryId: string) => {
    if (!views.has(repositoryId)) views.set(repositoryId, loadUsageView(repositoryId));
    return views.get(repositoryId)!;
  };
  // Inside the Docker image no host path is visible; then "missing" means unknown, not gone.
  const onDiskBySlot = onDiskWhenHostVisible(
    slots.map((s) => {
      const path = s.worktreePath ?? s.workDir;
      return path ? fs.existsSync(path) : false;
    }),
  );
  const rows: WorktreeRow[] = await Promise.all(
    slots.map(async (s, index) => {
      const usage = await summarizeUsageForBranch(s.repositoryId, s.branch, s.suffix, await viewFor(s.repositoryId));
      const onDisk = onDiskBySlot[index];
      const cleanup = classifyWorktreeCleanup({
        active: s.active,
        dirty: s.dirty,
        sessionCreatedAt: s.sessionCreatedAt,
        onDisk,
      });
      return {
        repoId: s.repository.id,
        repoPath: s.repository.path,
        syncedAt: s.updatedAt,
        sessionCreatedAt: s.sessionCreatedAt,
        cleanupRecommendation: cleanup.recommendation,
        cleanupReason: cleanup.reason,
        cleanupAgeDays: cleanup.ageDays,
        slotId: s.slotId,
        active: s.active,
        workDir: s.workDir,
        worktreePath: s.worktreePath,
        branch: s.branch,
        baseBranch: s.baseBranch,
        baseCommit: s.baseCommit,
        previewUrls: s.previewUrls as Record<string, string> | null,
        harnessUsage: s.harnessUsage,
        lastRunAt: s.lastRunAt,
        lastVerifyStatus: latestVerify.get(`${s.repositoryId}:${s.slotId}`)?.status ?? s.lastVerifyStatus,
        lastVerifyAt: latestVerify.get(`${s.repositoryId}:${s.slotId}`)?.startedAt ?? null,
        lastBuildPass: s.lastBuildPass,
        detachedHead: s.detachedHead,
        dirty: s.dirty,
        ahead: s.ahead,
        behind: s.behind,
        stale: s.stale,
        purpose: s.purpose,
        tokensTotal: usage.tokensTotal || null,
        costUsd: usage.costUsd,
        agentTools: usage.agentTools,
        usageSources: usage.sources,
        onDisk,
        // Idle rows fold the cleanup advice into the health sentence (#339).
        cleanupHint: s.active ? null : cleanup.reason,
      };
    }),
  );

  const attention = attentionItems(rows);
  const safeToClean = rows.filter(
    (row) => row.cleanupRecommendation === 'teardown' || row.cleanupRecommendation === 'clear_missing',
  ).length;
  const summary = [
    // #557: a slot is active only while a live 2.0 attempt backs it, never because a 1.x row says so.
    { label: 'Active slots', value: live.slots },
    { label: 'Needs attention', value: attention.length, alert: attention.length > 0 },
    { label: 'Repositories in use', value: live.repositories },
    { label: 'Safe to clean', value: safeToClean },
  ];

  return (
    <div className="min-w-0 space-y-6 overflow-x-hidden px-4 py-4 md:px-6 md:py-6">
      <div>
        <h2 className="text-2xl font-semibold">Now</h2>
        <p className="text-sm text-muted-foreground">
          What is running across your repositories, and what needs you first.
        </p>
      </div>
      <div className="grid gap-4 md:grid-cols-4">
        {summary.map((item) => (
          <Card key={item.label}>
            <CardHeader>
              <CardTitle className="text-base">{item.label}</CardTitle>
            </CardHeader>
            <CardContent>
              <p className={`text-2xl font-bold tabular-nums ${item.alert ? 'text-amber-700 dark:text-amber-400' : ''}`}>
                {item.value}
              </p>
            </CardContent>
          </Card>
        ))}
      </div>
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Attention</CardTitle>
          <CardDescription>
            Active slots with a failed verify, a missing or stale worktree, uncommitted changes, or
            no harness activity.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <AttentionPanel items={attention} />
        </CardContent>
      </Card>
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Session worktrees</CardTitle>
          <CardDescription>
            Every slot across registered repositories, with a cleanup recommendation. Select safe
            rows to remove them from Mission Control; tear down on the host with{' '}
            <code className="text-xs">har env teardown</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="min-w-0">
          <Suspense fallback={<p className="text-sm text-muted-foreground">Loading worktrees…</p>}>
            <WorktreeGrid worktrees={rows} />
          </Suspense>
        </CardContent>
      </Card>
    </div>
  );
}
