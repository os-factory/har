import { AGENT_HOOKS_NOT_INSTALLED_NOTICE, resolveAgentHookConsent } from './agent-hook-consent';
import { describeAgentSettingsChanges } from './agent-settings';
import { parseVerificationResult } from './results';
import * as crypto from 'crypto';
import { localScriptExecutor } from './local-executor';
import { getRun, resolveAgentWorkDir } from './runs';
import {
  buildFactoryRunStageResults,
  describeUnboundSlotTrailers,
  factoryProofNoWorkUnitHint,
  produceValidationProof,
} from './proof';
import {
  discardStageLogStaging,
  finalizeStageEvidence,
  prepareStageLogStaging,
  type StageEvidence,
} from './stage-evidence';
import { resolveVerifyLineStation, type LineHint } from './line-programs';
import { checkRequiredLines, describeUnmetRequiredLines } from './line-results';
import {
  listSlotRegistryEntries,
  readSlotRegistry,
  resolveSlotDefinitionRoot,
  resolveSlotRegistryContext,
} from './slot-registry';
import { checkLaunchGuard } from './slot-launch-guard';
import { formatPreflightReport, inspectSlotReadiness } from './slot-preflight';
import {
  findPassingFullValidation,
  recordValidation,
  resolveValidationCheckoutDir,
  updateValidationFactoryRun,
} from './validations';
import {
  bindValidationToAttempt,
  createWorkAttempt,
  decideWorkUnitOutcome,
  findWorkAttempt,
  findWorkUnit,
  upsertWorkUnit,
} from './work-units';
import { resolveHarnessRoot } from '../harness/manifest';
import { collectPluginSessionNotes } from '../harness/plugin-ledger';
import { runDoctor, summarizeDoctorReport } from '../harness/doctor';
import { ensureCommitGateHooks } from './commit-gate-onboarding';
import { describeAgentTelemetryRoute } from './telemetry-route';
import { getArtifactsDir, readStageRegistry } from '../harness/stages';
import { resolveVerifyLinePlan, withVerifyLinePlan } from '../harness/verify-line';
import { collectEnvironmentStatus, renderEnvironmentStatusText } from './slot-status';
import { validateAgentId } from '../utils/validation';
import { ensureTelemetryInfrastructure } from './telemetry-ensure';
import { isTelemetryEnabled } from './telemetry-config';
import { resolveWorktreeMode } from './worktree-mode';
import {
  currentAgentSession,
  launchingAgentContext,
  recordLaunchBinding,
  recordReleaseBindings,
  type LaunchingAgent,
} from './session-bindings';
import {
  SessionContextLockError,
  automaticWorkUnitId,
  endSlotOccupancySegments,
  linkUnderAutomaticUnit,
  recordLaunchSegment,
  slotRepositoryUrl,
  verifySessionRefs,
  type AgentSessionRef,
  type LaunchSegmentResult,
} from './session-context';
import {
  publishAutomaticAttemptRecords,
  publishFactoryRun,
  publishSessionSegmentsOf,
  publishSlotRecords,
  publishWorkUnit,
  receiversTakeSlotlessAttempts,
  receiversTakeSubagentSegments,
} from './ingest-publish';
import {
  appendTelemetryEnvToFile,
  buildSessionKey,
} from './telemetry-env';
import * as path from 'path';
import {
  ArtifactEntry,
  EnvironmentRunResult,
  EnvironmentStatusRunResult,
  ExecutionContext,
  LaunchOptions,
  LogsOptions,
  PreflightOptions,
  PreflightResult,
  StageExecutor,
  StageRunOptions,
  VerificationRunResult,
} from './types';
import {
  FactoryRunSessionRef,
  type AttemptTelemetry,
  SlotRegistryEntry,
  StageResult,
  ValidationRecord,
  VerificationResult,
  WorkUnitOutcome,
} from '../harness/schema';
import {
  collectVerificationTraceInput,
  deliverVerificationTrace,
  flushVerificationTraceSpool,
  verificationTraceId,
  willExportVerificationSpans,
  type VerificationTraceInput,
} from './verification-spans';
import { runStageWith } from './stage-run';
import { recordVerifyLineRun, runLineGates } from './lines';
import { ensureRepositoryWorkContext, removeSlotWorkContext, slotWorkContextGitDir, writeSlotWorkContext } from './work-context';

/**
 * A notice when the usage of this launch will go unrecorded (ADR 0004 §2a):
 * the launching session's agent tool has no otel-hook, or HAR telemetry is off.
 */
export function describeLaunchTelemetry(
  agent: { agentTool: string } | null,
  telemetry: AttemptTelemetry,
): string | undefined {
  // No session (a terminal launch) is normal: agents started in the slot are attributed by its work context.
  if (!agent) return undefined;
  if (telemetry === 'disabled') {
    return `Telemetry is not enabled for ${agent.agentTool} (otel-hook not registered, or HAR telemetry off): usage in this slot will have no cost. Run \`har telemetry on\`.`;
  }
  return undefined;
}

/** The units among `candidates` whose parent is `parentId`, each once, in order. */
function linkedUnder(harnessRoot: string, parentId: string, candidates: Array<string | undefined>): string[] {
  const ids = [...new Set(candidates.filter((id): id is string => id !== undefined && id !== parentId))];
  return ids.filter((id) => findWorkUnit(harnessRoot, id)?.parentWorkUnitId === parentId);
}

/** `; ENG-1 and ENG-2 are linked under it` (empty when none is). */
export function describeLinkedUnits(ids: readonly string[]): string {
  if (ids.length === 0) return '';
  const list = ids.length === 1 ? ids[0] : `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`;
  return `; ${list} ${ids.length === 1 ? 'is' : 'are'} linked under it`;
}

function extractShellOutput(result: StageResult): { stdout: string; stderr: string; code: number } {
  const stdout =
    result.logs?.find((log) => log.stream === 'stdout')?.content ??
    result.logs?.find((log) => !log.stream)?.content ??
    '';
  const stderr = result.logs?.find((log) => log.stream === 'stderr')?.content ?? '';
  return { stdout, stderr, code: result.code ?? (result.status === 'pass' ? 0 : 1) };
}

function previewUrlsFromResult(result: StageResult): Record<string, string> | undefined {
  if (!result.urls?.length) return undefined;
  const urls: Record<string, string> = {};
  for (const entry of result.urls) {
    const label = entry.label ?? 'url';
    urls[label] = entry.url;
  }
  return Object.keys(urls).length > 0 ? urls : undefined;
}

function toEnvironmentRunResult(result: StageResult): EnvironmentRunResult {
  const { stdout, stderr, code } = extractShellOutput(result);
  return {
    code,
    stdout,
    stderr,
    previewUrls: previewUrlsFromResult(result),
  };
}

export class RunService {
  constructor(private readonly executor: StageExecutor = localScriptExecutor) {}

  async runStage(options: StageRunOptions & { trigger?: ExecutionContext['trigger'] }): Promise<StageResult> {
    return runStageWith(this.executor, options);
  }

  listArtifacts(options: { repoPath: string; stageId?: string }): ArtifactEntry[] {
    return this.executor.listArtifacts({ repoPath: options.repoPath }, { stageId: options.stageId });
  }

  async preflightEnvironment(options: PreflightOptions): Promise<PreflightResult> {
    const readiness = inspectSlotReadiness(options.repoPath, options.agentId, {});
    const report = formatPreflightReport(options.agentId, readiness);
    return {
      code: readiness.canLaunch ? 0 : 1,
      stdout: report + '\n',
      stderr: readiness.canLaunch ? '' : report + '\n',
      readiness,
      blocked: !readiness.canLaunch,
    };
  }

  async launchEnvironment(options: LaunchOptions): Promise<EnvironmentRunResult> {
    // Resolved once here; a resume keeps the mode stored for the slot
    const worktreeMode = options.resume
      ? undefined
      : resolveWorktreeMode(options.repoPath, options.worktree);
    const guard = checkLaunchGuard(options.repoPath, options.agentId, {
      resume: options.resume,
      worktree: worktreeMode?.enabled,
    });
    if (!guard.allowed) {
      const slot = guard.slot;
      return {
        code: 2,
        stdout: '',
        stderr: guard.reason ?? 'Launch blocked: slot is occupied.',
        blocked: true,
        occupiedSlot: slot
          ? {
              agentId: slot.agentId,
              workDir: slot.workDir,
              worktreePath: slot.worktreePath,
              branch: slot.branch,
              dirty: slot.dirty,
              sessionCreatedAt: slot.sessionCreatedAt,
            }
          : undefined,
      };
    }

    // Opportunistic retry of spooled verification traces; bounded, fail-open.
    await flushVerificationTraceSpool();

    // Doctor contract validation runs before every launch (#232) so a broken
    // adaptation is caught here, not mid-session. Pre-1.0 harnesses degrade
    // contract findings to warnings inside runDoctor, so only real breakage
    // (corrupt stages.json, missing stage scripts, phantom ids) blocks.
    const doctor = runDoctor(resolveHarnessRoot(options.repoPath));
    if (!doctor.ok) {
      const errors = doctor.findings
        .filter((f) => f.severity === 'error')
        .map((f) => `${f.file ? `[${f.file}] ` : ''}${f.message}${f.remedy ? `\n  → ${f.remedy}` : ''}`);
      return {
        code: 2,
        stdout: '',
        stderr: `Launch blocked by harness doctor:\n${errors.join('\n')}\nRun \`har env doctor\` for the full report.\n`,
        blocked: true,
      };
    }

    // Readiness warnings are advisory, but a launch that passes the guard is the
    // moment they matter most — they must not be dropped with the guard result.
    let launchBanner = (guard.readiness?.warnings ?? [])
      .map((warning) => `WARN: ${warning}\n`)
      .join('');
    const doctorSummary = summarizeDoctorReport(doctor);
    if (doctorSummary) launchBanner += `WARN: ${doctorSummary}\n`;
    // Informational banner lines (tool versions, telemetry), kept structured so
    // a surface prints each one exactly once instead of scraping stderr.
    const bannerLines: string[] = [];
    const addBanner = (text: string) => {
      for (const line of text.split('\n').filter(Boolean)) {
        bannerLines.push(line);
        launchBanner += `${line}\n`;
      }
    };
    // Advisory notices produced while binding work (#352); rendered like warnings.
    const launchNotices: string[] = [];
    if (isTelemetryEnabled() && process.env.NODE_ENV !== 'test') {
      // The agents' global settings are written only with recorded consent
      // (a machine an earlier HAR already set up counts, see agent-hook-consent.ts).
      const consent = resolveAgentHookConsent();
      const ensured = await ensureTelemetryInfrastructure({ startIfNeeded: true });
      if (ensured.message) {
        addBanner(ensured.message);
        if (consent.state === 'granted') {
          addBanner('Usage from Cursor / Claude / Codex (@osfactory/otel-hook) will appear under Worktrees. Disable: har telemetry disable');
        }
      }
      if (ensured.warning) {
        addBanner(ensured.warning);
      }
      if (consent.state === 'unset') {
        addBanner(AGENT_HOOKS_NOT_INSTALLED_NOTICE);
      } else if (consent.state === 'granted') {
        try {
          const { describeOtelHookVersion, ensureOtelHooks } = await import('./otel-hooks');
          const hooks = ensureOtelHooks({ setupAgents: true });
          const hookVersion = describeOtelHookVersion(hooks);
          if (hookVersion) addBanner(hookVersion);
          if (hooks.message) addBanner(hooks.message);
          if (hooks.warning) addBanner(hooks.warning);
          for (const line of describeAgentSettingsChanges(hooks.settingsChanges)) addBanner(line);
          if (hooks.route.mode === 'fanout') {
            addBanner(`Agent traces: ${describeAgentTelemetryRoute(hooks.route)}`);
          }
          if (hooks.routeHint) addBanner(hooks.routeHint);
        } catch (err) {
          addBanner(`@osfactory/otel-hook setup skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    const harnessRoot = resolveHarnessRoot(options.repoPath);
    // #541: the committed config records the gate on, but git hooks are per clone.
    // Install the missing ones before the env opens (never asks; one line).
    const gateHooks = ensureCommitGateHooks(harnessRoot);
    if (gateHooks.line) addBanner(gateHooks.line);
    if (process.env.NODE_ENV !== 'test') {
      // The pinned git-factory, for a repository that writes Factory Commits proofs.
      const { describeEnsureFactoryProof, ensureFactoryProof } = await import('./proof');
      // One line whatever happened (current, installed, upgraded, skipped), so a
      // launch always says which git-factory runs.
      addBanner(describeEnsureFactoryProof(ensureFactoryProof(harnessRoot)));
    }
    const resumableSession = options.resume
      ? readSlotRegistry(harnessRoot, options.agentId)
      : undefined;
    const workUnitId = options.workUnitId ?? resumableSession?.workUnitId;
    // ADR 0004 §2a: the agent session running this launch, and whether its usage can be recorded.
    const launchingAgent = currentAgentSession(process.env);
    const launchedBy = launchingAgent
      ? { agentTool: launchingAgent.agentTool, sessionId: launchingAgent.sessionId }
      : null;
    const telemetry = (await import('./otel-hooks')).launchTelemetryState(launchingAgent);
    const attemptId = workUnitId
      ? resumableSession?.attemptId ?? crypto.randomUUID()
      : undefined;

    if (workUnitId && attemptId) {
      const conflictingSession = listSlotRegistryEntries(harnessRoot).find(
        (entry) =>
          entry.workUnitId === workUnitId &&
          !(entry.agentId === options.agentId && options.resume),
      );
      if (conflictingSession) {
        return {
          code: 2,
          stdout: '',
          stderr: `Work unit ${workUnitId} is already bound to slot ${conflictingSession.agentId} (attempt ${conflictingSession.attemptId ?? 'unknown'}).`,
          blocked: true,
        };
      }
      // #352: a decided unit (torn down or completed earlier) is reopened by a
      // new launch — the outcome closed one attempt, not the issue. Say so once.
      const priorOutcome = findWorkUnit(harnessRoot, workUnitId)?.outcome;
      upsertWorkUnit(harnessRoot, {
        workUnitId,
        source: options.source,
        sourceUrl: options.sourceUrl,
        title: options.title,
        parentWorkUnitId: options.parentWorkUnitId,
        relatedLinks: options.relatedLinks,
      });
      if (priorOutcome) {
        const reason = priorOutcome.reason ? `: ${priorOutcome.reason}` : '';
        launchNotices.push(
          `Reopened work unit ${workUnitId} (${priorOutcome.decision} ${priorOutcome.decidedAt}${reason})`,
        );
      }
      createWorkAttempt(harnessRoot, {
        attemptId,
        workUnitId,
        agentId: options.agentId,
        launchedBy,
        telemetry,
      });
    }

    const result = await this.runStage({
      repoPath: options.repoPath,
      kind: 'launch',
      agentId: options.agentId,
      workUnitId,
      attemptId,
      capture: options.capture ?? false,
      launchFlags: {
        worktree: worktreeMode?.enabled,
        claude: options.claude,
        resume: options.resume,
        workUnitId,
        attemptId,
      },
      trigger: options.trigger ?? 'cli',
    });
    const envResult = toEnvironmentRunResult(result);
    if (envResult.code === 0) {
      // The session registry written by launch.sh knows where the code lives —
      // surface it so agents make their edits in the right checkout.
      const session = readSlotRegistry(harnessRoot, options.agentId);
      if (session) {
        envResult.workDir = session.workDir;
        envResult.worktreePath = session.worktreePath;
        envResult.worktreeMode = worktreeMode;
        envResult.branch = session.branch;
        envResult.previewUrls = envResult.previewUrls ?? session.previewUrls;
        envResult.workUnitId = session.workUnitId;
        envResult.attemptId = session.attemptId;
        const sessionNotes = collectPluginSessionNotes(harnessRoot, options.agentId);
        if (sessionNotes.length > 0) envResult.sessionNotes = sessionNotes;

        const sessionKey = buildSessionKey({
          branch: session.branch,
          agentId: options.agentId,
          suffix: session.suffix,
          createdAt: session.createdAt,
        });
        const envFile = path.join(session.workDir, `.env.agent.${options.agentId}`);
        try {
          appendTelemetryEnvToFile(envFile, {
            sessionKey,
            agentId: options.agentId,
            repoPath: path.resolve(options.repoPath),
            workDir: session.workDir,
            branch: session.branch,
            suffix: session.suffix,
            workUnitId: session.workUnitId,
            attemptId: session.attemptId,
          });
        } catch {
          // Env injection is best-effort; launch still succeeded.
        }
        if (session.workUnitId && session.attemptId) {
          createWorkAttempt(harnessRoot, {
            attemptId: session.attemptId,
            workUnitId: session.workUnitId,
            agentId: options.agentId,
            sessionKey,
            workDir: session.workDir,
            worktreePath: session.worktreePath,
            branch: session.branch,
            baseCommit: session.baseCommit,
            createdAt: session.createdAt,
            launchedBy,
            telemetry,
          });
        }
        // ADR 0004 §2b: a subagent's launch is the subagent's, never its session's, once every
        // receiver stores subagent segments and the installed otel-hook reads their files. Without
        // both, a launch is its session's, as before.
        const subagents =
          launchingAgent?.agentTool === 'claude_code' && session.attemptId !== undefined
            ? (await import('./otel-hooks')).otelHookReadsSubagentContext() &&
              (await receiversTakeSubagentSegments({ env: process.env, repoPath: harnessRoot }))
            : false;
        const launchContext: LaunchingAgent | null = launchingAgent
          ? launchingAgentContext(process.env, { subagents })
          : null;
        if (launchingAgent && !launchContext) {
          launchNotices.push(
            `Several agents of this session were launching at once, so this launch is not attributed to any of them. Work done in slot ${options.agentId} is still attributed to it by its work context.`,
          );
        }
        try {
          // ADR 0003: the agent context that ran this launch works in the slot from now on.
          recordLaunchBinding({ harnessRoot, session, env: process.env, agent: launchContext });
        } catch {
          // Attribution evidence is best-effort; launch still succeeded.
        }
        let launchSegment: LaunchSegmentResult | undefined;
        try {
          // ADR 0004 §2 and §2a: the calling agent context works under this slot's attempt from
          // now on, unless it already works in another slot: then it orchestrates, and moves to
          // its session's automatic attempt instead. §2b: a subagent's launch leaves its session
          // alone until two of the session's slots are live at once.
          // The automatic attempt needs every receiver to store slotless attempts and the installed
          // otel-hook to read worktree contexts; without both, an orchestrating context is released.
          const orchestrator =
            launchContext !== null && session.attemptId !== undefined
              ? (await import('./otel-hooks')).otelHookReadsWorktreeContext() &&
                (await receiversTakeSlotlessAttempts({ env: process.env, repoPath: harnessRoot }))
              : false;
          launchSegment = recordLaunchSegment({
            harnessRoot,
            session,
            env: process.env,
            telemetry,
            orchestrator,
            agent: launchContext,
            subagents,
          });
        } catch (err) {
          // Launch still succeeded; a session file that stayed locked was not written, and says so.
          if (err instanceof SessionContextLockError) launchNotices.push(err.message);
        }
        const who = (agent: AgentSessionRef) => (agent.subagentId ? 'This subagent' : 'This agent session');
        const sessionLaunchUnits = (launchSegment?.sessionLaunches ?? [])
          .filter((launch) => launch.workUnitId && findWorkAttempt(harnessRoot, launch.attemptId)?.workUnitId === launch.workUnitId)
          .map((launch) => launch.workUnitId as string);
        const orchestrated = [launchSegment, launchSegment?.parent].find(
          (result): result is Extract<LaunchSegmentResult, { action: 'orchestrator' }> => result?.action === 'orchestrator',
        );
        if (orchestrated) {
          const sessionRef = { agentTool: orchestrated.agent.agentTool, sessionId: orchestrated.agent.sessionId };
          const automaticId = orchestrated.automatic.workUnitId;
          // The slot the context already holds, the session's other live slots and the new one go
          // under the automatic unit; a parent a unit already has (an explicit --parent-work-id
          // included) is kept. Only a unit of this harness: a slot held in another repository
          // keeps its records there.
          const previousAttempt = orchestrated.previousAttemptId
            ? findWorkAttempt(harnessRoot, orchestrated.previousAttemptId)
            : undefined;
          const held =
            previousAttempt && previousAttempt.workUnitId === orchestrated.previousWorkUnitId
              ? orchestrated.previousWorkUnitId
              : undefined;
          // Each unit linked is named in the automatic unit's title, in link order.
          const relinked = new Set<string>();
          for (const unit of [held, ...sessionLaunchUnits]) {
            if (unit !== undefined && unit !== session.workUnitId && linkUnderAutomaticUnit(harnessRoot, sessionRef, unit) === 'linked') {
              relinked.add(unit);
            }
          }
          if (session.workUnitId) linkUnderAutomaticUnit(harnessRoot, sessionRef, session.workUnitId);
          const linked = linkedUnder(harnessRoot, automaticId, [held, ...sessionLaunchUnits, session.workUnitId]);
          launchNotices.push(
            orchestrated === launchSegment
              ? `${who(orchestrated.agent)} already works in another slot, so it stays out of slot ${options.agentId}: its own work is booked on work unit ${automaticId}${describeLinkedUnits(linked)}. An agent started in the slot is attributed to the slot by its work context.`
              : `This subagent's session now has two or more live slots, so the session's own work is booked on work unit ${automaticId}${describeLinkedUnits(linked)}.`,
          );
          const repositoryUrl = slotRepositoryUrl(session.workDir, harnessRoot) ?? null;
          await publishAutomaticAttemptRecords({
            harnessRoot,
            workUnitId: automaticId,
            attemptId: orchestrated.automatic.attemptId,
            repositoryUrl,
            previousAttemptId: orchestrated.previousAttemptId,
          });
          const alsoOrchestrated = launchSegment?.parent?.action === 'orchestrator' && orchestrated === launchSegment
            ? launchSegment.parent
            : undefined;
          if (alsoOrchestrated?.previousAttemptId) {
            // The session left a slot too, in the same launch: receivers get that segment's end.
            await publishSessionSegmentsOf({ harnessRoot, attemptId: alsoOrchestrated.previousAttemptId });
          }
          for (const unit of relinked) {
            // These units are not republished by this launch otherwise: receivers get their parent now.
            await publishWorkUnit({
              harnessRoot,
              workUnitId: unit,
              repositoryUrl: (unit === held ? orchestrated.previousRepositoryUrl : undefined) ?? repositoryUrl,
            });
          }
        }
        const staysAutomatic = [launchSegment, launchSegment?.parent].find(
          (result): result is Extract<LaunchSegmentResult, { action: 'automatic' }> => result?.action === 'automatic',
        );
        if (!orchestrated && staysAutomatic && session.workUnitId) {
          // A further slot of a session that already orchestrates goes under its automatic unit too.
          const sessionRef = { agentTool: staysAutomatic.agent.agentTool, sessionId: staysAutomatic.agent.sessionId };
          const automaticId = automaticWorkUnitId(sessionRef);
          if (linkUnderAutomaticUnit(harnessRoot, sessionRef, session.workUnitId) === 'linked') {
            launchNotices.push(
              staysAutomatic === launchSegment
                ? `${who(staysAutomatic.agent)} already orchestrates other slots, so it stays out of slot ${options.agentId}: its own work stays booked on work unit ${automaticId}${describeLinkedUnits([session.workUnitId])}.`
                : `This subagent's session already orchestrates other slots: its own work stays booked on work unit ${automaticId}${describeLinkedUnits([session.workUnitId])}.`,
            );
            // Its title now names the new unit: receivers get it.
            await publishWorkUnit({
              harnessRoot,
              workUnitId: automaticId,
              repositoryUrl: slotRepositoryUrl(session.workDir, harnessRoot) ?? null,
            });
          }
        }
        for (const released of [launchSegment, launchSegment?.parent]) {
          if (released?.action !== 'released') continue;
          launchNotices.push(
            released === launchSegment
              ? `${who(released.agent)} already worked in another slot: it is not moved into slot ${options.agentId}, and its own usage is no longer booked on a slot. An agent started in the slot is attributed to it.`
              : `This subagent's session now has two or more live slots: its own usage is no longer booked on a slot.`,
          );
          if (released.previousAttemptId) {
            // The segment it left is closed: receivers get its end.
            await publishSessionSegmentsOf({ harnessRoot, attemptId: released.previousAttemptId });
          }
        }
        // ADR 0004 §2a: declare the occupancy in the slot worktree's git dir (fail-open).
        const workContext = writeSlotWorkContext({ harnessRoot, session });
        if (workContext.status === 'failed') launchNotices.push(`Work context not written: ${workContext.reason}`);
        // ADR 0004 §6: WorkUnit, Attempt and SessionSegments straight to every receiver (fail-open).
        await publishSlotRecords({ harnessRoot, session });
      }
      // ADR 0004 §2a: the repository context, for any checkout of it (best-effort).
      ensureRepositoryWorkContext(harnessRoot);
      const telemetryNotice = describeLaunchTelemetry(launchingAgent, telemetry);
      if (telemetryNotice) launchNotices.push(telemetryNotice);
      // #581: under notes+trailers an unbound slot commits without a Work-Unit trailer.
      const unboundTrailers = describeUnboundSlotTrailers(
        harnessRoot,
        options.agentId,
        session?.workUnitId ?? workUnitId,
      );
      if (unboundTrailers) launchNotices.push(unboundTrailers);
      if (launchNotices.length) {
        launchBanner += launchNotices.map((notice) => `NOTE: ${notice}\n`).join('');
      }
      if (launchBanner) {
        envResult.stderr = `${launchBanner}${envResult.stderr ?? ''}`;
      }
      // Structured copy of the readiness warnings (and work-binding notices) so
      // surfaces can render them without scraping lines out of stderr.
      const warnings = [
        ...(guard.readiness?.warnings ?? []),
        ...(doctorSummary ? [doctorSummary] : []),
        ...launchNotices,
      ];
      if (warnings.length) {
        envResult.warnings = warnings;
      }
      if (bannerLines.length) {
        envResult.banner = bannerLines;
      }
    }
    return envResult;
  }

  async runVerification(options: {
    repoPath: string;
    agentId: number;
    full?: boolean;
    capture?: boolean;
    trigger?: ExecutionContext['trigger'];
    /** Factory line the verify runs under; needs `station`. */
    line?: string;
    /** Station of the line (ADR 0005 §3: `FactoryRun` factory line and station). */
    station?: string;
    /** How to tell the caller to name a line when several are installed (default: the MCP argument). */
    lineHint?: LineHint;
  }): Promise<VerificationRunResult> {
    const slotBefore = resolveSlotRegistryContext(options.repoPath, options.agentId);
    const stateRoot = slotBefore?.harnessRoot ?? resolveHarnessRoot(options.repoPath);
    // The harness definition verify runs (#611): the slot work dir's own
    // stages.json and scripts when it has them, the main checkout's otherwise.
    // The stage list, the policy digest and the line programs all come from it;
    // state (runs, validations, the slot registry) stays under stateRoot.
    const definitionRoot = resolveSlotDefinitionRoot(slotBefore?.session.workDir, stateRoot);
    // Validate line/station before running anything: a typo must not cost a full verify.
    const explicitLineStation = resolveVerifyLineStation(definitionRoot, {
      line: options.line,
      station: options.station,
      lineHint: options.lineHint,
    });
    // A repo with the `verify` line runs it (BE-3858): the factory run is that
    // line's, at the station verify ran up to, unless --line said otherwise.
    const verifyLine = resolveVerifyLinePlan(definitionRoot, { full: options.full ?? false });
    const lineStation =
      verifyLine && explicitLineStation.factoryLine === null
        ? { factoryLine: verifyLine.lineId, station: verifyLine.station }
        : explicitLineStation;
    // Opportunistic retry of traces an earlier verify could not deliver; bounded, fail-open.
    await flushVerificationTraceSpool();
    // ADR 0004 §2a: the repository context, for any checkout of it (best-effort).
    ensureRepositoryWorkContext(stateRoot);
    const args = options.full ? ['--full'] : undefined;
    let staging: ReturnType<typeof prepareStageLogStaging>;
    try {
      staging = prepareStageLogStaging({
        workDir: slotBefore?.session.workDir ?? resolveAgentWorkDir(stateRoot, options.agentId),
        artifactsDirName: getArtifactsDir(definitionRoot),
      });
    } catch {
      staging = undefined;
    }
    let result: StageResult;
    try {
      result = await this.runStage({
        repoPath: options.repoPath,
        kind: 'verify',
        agentId: options.agentId,
        args,
        capture: options.capture ?? true,
        trigger: options.trigger ?? 'cli',
        stageLogDir: staging?.stagingDir,
      });
    } catch (err) {
      if (staging) discardStageLogStaging(staging.stagingDir);
      throw err;
    }
    const shell = extractShellOutput(result);
    let verification: VerificationResult | null = parseVerificationResult(shell.stdout);
    if (
      typeof result.data === 'object' &&
      result.data !== null &&
      !Array.isArray(result.data)
    ) {
      const data = result.data as { verification?: VerificationResult | null };
      if (data.verification !== undefined) {
        verification = data.verification;
      }
    }

    const runId =
      typeof result.data === 'object' && result.data !== null && !Array.isArray(result.data)
        ? (result.data as { runId?: string }).runId
        : undefined;
    let validation: ValidationRecord | undefined;
    let proof: VerificationRunResult['proof'];
    let proofNote: VerificationRunResult['proofNote'];
    let proofHint: VerificationRunResult['proofHint'];
    let verifyLineOutcome: VerificationRunResult['verifyLine'];
    if (verification) {
      try {
        const registry = resolveSlotRegistryContext(options.repoPath, options.agentId);
        const harnessRoot = registry?.harnessRoot ?? resolveHarnessRoot(options.repoPath);
        const session = registry?.session;
        const checkoutDir = resolveValidationCheckoutDir({
          worktreePath: session?.worktreePath,
          workDir: resolveAgentWorkDir(harnessRoot, options.agentId),
          harnessRoot,
        });
        const recorded = recordValidation({
          checkoutDir,
          harnessRoot,
          status: verification.status,
          full: options.full ?? false,
          runId,
          agentId: options.agentId,
          attemptId: session?.attemptId,
        });
        if (session?.workUnitId && session.attemptId) {
          bindValidationToAttempt(harnessRoot, {
            workUnitId: session.workUnitId,
            attemptId: session.attemptId,
            validation: recorded,
          });
        }
        validation = recorded;
        const runRecord = runId ? getRun(harnessRoot, runId) : null;
        if (verifyLine) {
          const gateRunId = await recordVerifyLineRun({
            repoPath: harnessRoot,
            agentId: options.agentId,
            definitionRoot,
            checkoutDir,
            lineId: verifyLine.lineId,
            station: verifyLine.station,
            verification,
            runId,
            startedAt: runRecord?.startedAt,
          });
          verifyLineOutcome = {
            lineId: verifyLine.lineId,
            station: verifyLine.station,
            ...(gateRunId ? { gateRunId } : {}),
          };
        }
        validation =
          this.recordFactoryRun({
            harnessRoot,
            checkoutDir,
            validation: recorded,
            verification,
            session,
            staging,
            run: runRecord ? { startedAt: runRecord.startedAt, finishedAt: runRecord.finishedAt } : undefined,
            lineStation,
            definitionRoot,
          }) ?? validation;
        if (options.full) {
          // Factory Commits proof (HAR_FACTORY_PROOF=notes|notes+trailers; unset means off); a no-op when off, never throws.
          // The predicate lists each stage's log and artifacts from validation.stageResults.
          const workUnitId = session?.workUnitId;
          const produced = produceValidationProof({
            harnessRoot,
            definitionRoot,
            checkoutDir,
            validation,
            verification,
            run: runRecord
              ? { startedAt: runRecord.startedAt, finishedAt: runRecord.finishedAt }
              : undefined,
            workUnit: workUnitId
              ? {
                  id: workUnitId,
                  source: findWorkUnit(harnessRoot, workUnitId)?.source,
                  attemptId: session?.attemptId,
                }
              : undefined,
            // Link the proof to the verification trace only when that trace is sent.
            ...(willExportVerificationSpans()
              ? { telemetry: { traceId: verificationTraceId(recorded.validationId) } }
              : {}),
          });
          validation = produced.validation;
          proof = produced.outcome;
          proofNote = produced.note;
          if (produced.noWorkUnit) proofHint = factoryProofNoWorkUnitHint(options.agentId);
        }
        // ADR 0005 §§2-4: FactoryRun + StageResults, the proof, then (after a full
        // verify, passing or failing: a failed run's logs are the ones a reader needs)
        // the evidence — copied into each destination's queue now, since teardown
        // deletes the slot's work dir. Only destinations whose scope for the
        // repository takes evidence (`outline`, `full`) get it. Bounded and fail-open.
        await publishFactoryRun(
          {
            harnessRoot,
            definitionRoot,
            checkoutDir,
            validation,
            workDir: session?.workDir,
            attemptId: session?.attemptId,
            evidence: options.full ?? false,
          },
        );
      } catch {
        // hashing must never fail the verify (e.g. not a git checkout)
      }
    }
    // Logs of a verify that produced no factory run (no parsable result, not a checkout).
    if (staging) discardStageLogStaging(staging.stagingDir);

    const runResult: VerificationRunResult = {
      code: shell.code,
      stdout: shell.stdout,
      stderr: shell.stderr,
      verification,
      ...(validation ? { validation } : {}),
      ...(proof ? { proof } : {}),
      ...(proofNote ? { proofNote } : {}),
      ...(proofHint ? { proofHint } : {}),
      ...(verifyLineOutcome ? { verifyLine: verifyLineOutcome } : {}),
    };

    // --full with the `verify` line: then every other required line, like
    // `har line gate` (the `verify` line's pass on this tree is reused).
    if (options.full && verifyLine && verification?.status === 'pass') {
      try {
        runResult.requiredLines = await runLineGates({
          repoPath: stateRoot,
          agentId: options.agentId,
          // The verify line just ran: reuse it even if a stage reads outside the tree.
          freshGateRunIds: verifyLineOutcome?.gateRunId ? [verifyLineOutcome.gateRunId] : [],
        });
      } catch (err) {
        runResult.requiredLines = {
          selection: 'required',
          targets: [],
          lines: [],
          errors: [{ lineId: '(required)', station: '-', error: err instanceof Error ? err.message : String(err) }],
          pass: false,
        };
      }
      // A required line that did not pass fails the full verify, as it fails the commit gate.
      if (!runResult.requiredLines.pass && runResult.code === 0) runResult.code = 1;
    }

    // OTel CI/CD spans, after the result is final: fan-out at the producer,
    // one copy to Mission Control and one to each trace destination, each
    // queued in its own retry spool entry when it is not taken. Fail-open and
    // bounded; no receiver → no work at all.
    const delivered = await deliverVerificationTrace(() =>
      this.verificationTraceInput(
        options,
        verification,
        runId,
        validation,
        proof?.status === 'attested' ? proof.digest : undefined,
      ),
    );
    if (delivered.spanExport) runResult.spanExport = delivered.spanExport;
    if (delivered.delivery) runResult.traceDelivery = delivered.delivery;
    return runResult;
  }

  /**
   * What a verify adds to its factory run (the validation record): stage logs
   * moved to `.har/<artifactsDir>/<factory-run-id>/` and hashed with the
   * stage's artifacts (ADR 0005 §4), the stage results, the session refs
   * (ADR 0004 §4, carried over from earlier runs of the same tree), the run window and
   * the factory line and station. Never throws; undefined when nothing was written.
   */
  private recordFactoryRun(input: {
    harnessRoot: string;
    checkoutDir: string;
    validation: ValidationRecord;
    verification: VerificationResult;
    session: SlotRegistryEntry | undefined;
    staging: ReturnType<typeof prepareStageLogStaging>;
    run?: { startedAt?: string; finishedAt?: string };
    lineStation: { factoryLine: string | null; station: string | null };
    /** Where the verified stages.json lives (`resolveSlotDefinitionRoot`). */
    definitionRoot: string;
  }): ValidationRecord | undefined {
    let evidence: StageEvidence[] | undefined;
    if (input.staging) {
      try {
        evidence = finalizeStageEvidence({
          stagingDir: input.staging.stagingDir,
          artifactsRoot: input.staging.artifactsRoot,
          factoryRunId: input.validation.validationId,
        });
      } catch {
        evidence = undefined;
      }
    }
    try {
      const finishedAt = input.run?.finishedAt ?? new Date().toISOString();
      let sessions: FactoryRunSessionRef[] | undefined;
      if (input.session) {
        try {
          sessions = verifySessionRefs({
            harnessRoot: input.harnessRoot,
            session: input.session,
            runStartedAt: input.run?.startedAt,
            runFinishedAt: finishedAt,
            env: process.env,
          });
        } catch {
          sessions = undefined;
        }
      }
      return updateValidationFactoryRun(input.checkoutDir, input.harnessRoot, input.validation.treeHash, {
        ...(sessions ? { sessions } : {}),
        factoryLine: input.lineStation.factoryLine,
        station: input.lineStation.station,
        ...(input.run?.startedAt ? { startedAt: input.run.startedAt } : {}),
        finishedAt,
        stageResults: buildFactoryRunStageResults(
          withVerifyLinePlan(readStageRegistry(input.definitionRoot), input.definitionRoot),
          input.verification,
          evidence,
        ),
      });
    } catch {
      return undefined;
    }
  }

  private verificationTraceInput(
    options: { repoPath: string; agentId: number; full?: boolean },
    verification: VerificationResult | null,
    runId: string | undefined,
    validation: ValidationRecord | undefined,
    attestationDigest?: string,
  ): VerificationTraceInput {
    const registry = resolveSlotRegistryContext(options.repoPath, options.agentId);
    const harnessRoot = registry?.harnessRoot ?? resolveHarnessRoot(options.repoPath);
    const session = registry?.session;
    return collectVerificationTraceInput({
      repoPath: options.repoPath,
      harnessRoot,
      definitionRoot: resolveSlotDefinitionRoot(session?.workDir, harnessRoot),
      checkoutDir: validation?.workDir ?? session?.worktreePath,
      full: options.full ?? false,
      verification,
      runId,
      validation,
      attestationDigest,
      workUnitId: session?.workUnitId,
      attemptId: session?.attemptId,
      branch: session?.branch,
    });
  }

  async teardownEnvironment(options: {
    repoPath: string;
    agentId: number;
    deleteBranch?: boolean;
    capture?: boolean;
    trigger?: ExecutionContext['trigger'];
    /**
     * The outcome to record once teardown succeeds, in place of 'abandoned'.
     * `complete` passes 'completed' here so the work unit never reads
     * completed while its slot is still held.
     */
    outcome?: WorkUnitOutcome;
  }): Promise<EnvironmentRunResult> {
    // Captured before teardown clears the slot registry — the attempt binding
    // is gone afterwards.
    const registry = resolveSlotRegistryContext(options.repoPath, options.agentId);
    const harnessRoot = registry?.harnessRoot ?? resolveHarnessRoot(options.repoPath);
    const session = registry?.session;
    // Resolved while the slot worktree still exists: teardown removes it.
    const workContextGitDir = session ? slotWorkContextGitDir(session) : undefined;

    const result = await this.runStage({
      repoPath: options.repoPath,
      kind: 'teardown',
      agentId: options.agentId,
      args: options.deleteBranch ? ['--delete-branch'] : undefined,
      capture: options.capture ?? false,
      trigger: options.trigger ?? 'cli',
    });
    const envResult = toEnvironmentRunResult(result);

    // Teardown is the only exit besides `complete`; close the open attempt so
    // work units don't linger as in-flight forever. Only a successful teardown
    // decides: a failed one keeps the slot and its record, and a rerun decides.
    // `complete` hands its 'completed' outcome in; otherwise an existing outcome
    // wins over 'abandoned'. Decided before the slot records are published
    // below, so receivers get the outcome in the same WorkUnit record.
    if (envResult.code === 0 && session?.workUnitId && options.outcome) {
      decideWorkUnitOutcome(harnessRoot, session.workUnitId, options.outcome);
    } else if (envResult.code === 0 && session?.workUnitId) {
      try {
        const workUnit = findWorkUnit(harnessRoot, session.workUnitId);
        if (workUnit && !workUnit.outcome) {
          decideWorkUnitOutcome(harnessRoot, session.workUnitId, {
            decision: 'abandoned',
            decidedAt: new Date().toISOString(),
            attemptId: session.attemptId,
            reason: 'Session torn down without completion.',
          });
        }
      } catch {
        // Outcome bookkeeping must not fail an otherwise successful teardown.
      }
    }

    if (envResult.code === 0 && session) {
      try {
        // ADR 0004 §2: close every open segment of this attempt, in every session
        // file and whoever runs teardown, then mark the attempt ended.
        endSlotOccupancySegments({ harnessRoot, session });
      } catch (err) {
        // Never fail teardown: the attempt is marked ended regardless, so readers
        // treat its segments as closed. A locked session file is reported, not written.
        if (err instanceof SessionContextLockError) {
          const notice = `WARNING: ${err.message}\n`;
          envResult.stderr = `${envResult.stderr ?? ''}${notice}`;
          if (!(options.capture ?? false)) process.stderr.write(notice);
        }
      }
      // ADR 0004 §2a: the attempt ended, so the worktree no longer declares it. A
      // removed worktree took the file with it; a kept one (external) loses it here.
      const workContext = removeSlotWorkContext({ session, gitDir: workContextGitDir });
      if (workContext.status === 'failed') {
        const notice = `WARNING: Work context not removed: ${workContext.reason}\n`;
        envResult.stderr = `${envResult.stderr ?? ''}${notice}`;
        if (!(options.capture ?? false)) process.stderr.write(notice);
      }
      try {
        // ADR 0003: the occupancy ended, so no session works in it any more.
        recordReleaseBindings({ harnessRoot, session, env: process.env });
      } catch {
        // Attribution evidence must not fail an otherwise successful teardown.
      }
      // ADR 0004 §6: closed segments and the attempt's end, straight to every receiver (fail-open).
      await publishSlotRecords({ harnessRoot, session });
    }

    return envResult;
  }

  /**
   * Finish a session: reuse the last matching passing full validation (or
   * re-run verify when asked), then teardown. The session branch is kept so
   * the user can push it and open a PR.
   */
  async completeEnvironment(options: {
    repoPath: string;
    agentId: number;
    /** Re-run full verification. Wins over `skipVerify`. */
    verify?: boolean;
    /** @deprecated Default is already skip. Only `false` still forces a re-run. */
    skipVerify?: boolean;
    capture?: boolean;
    trigger?: ExecutionContext['trigger'];
  }): Promise<EnvironmentRunResult & { verification?: VerificationResult | null }> {
    const registry = resolveSlotRegistryContext(options.repoPath, options.agentId);
    if (!registry) {
      return {
        code: 1,
        stdout: '',
        stderr: `No active session for agent ${options.agentId}. Run launch first.`,
      };
    }
    const { harnessRoot, session } = registry;

    const runVerify = shouldReverifyOnComplete(options);
    let verification: VerificationResult | null | undefined;
    let validation: import('../harness/schema').ValidationRecord | undefined;
    let reusedValidation = false;
    const checkoutDir = resolveValidationCheckoutDir({
      worktreePath: session.worktreePath,
      workDir: session.workDir,
      harnessRoot,
    });

    if (runVerify) {
      const verify = await this.runVerification({
        repoPath: options.repoPath,
        agentId: options.agentId,
        full: true,
        capture: options.capture ?? true,
        trigger: options.trigger,
      });
      verification = verify.verification;
      validation = verify.validation;
      // With the `verify` line, verify --full already ran the required lines: a
      // failure there is reported as theirs below, not as a failed verify.
      const linesFailed = verify.requiredLines !== undefined && !verify.requiredLines.pass;
      if ((verify.code !== 0 && !linesFailed) || verification?.status !== 'pass') {
        return {
          ...verify,
          stderr:
            verify.stderr +
            '\nVerification failed — session NOT completed. Fix the failures and rerun `complete --verify`, or use teardown to free the slot without claiming completion.',
        };
      }
      // Run the required lines on the verified tree too, unless verify --full already did.
      const gates =
        verify.requiredLines ?? (await runLineGates({ repoPath: harnessRoot, agentId: options.agentId }));
      if (!gates.pass) {
        const failures = [
          ...gates.errors.map((e) => `${e.lineId}@${e.station}: ${e.error}`),
          ...gates.lines.filter((l) => l.skipped || !l.pass).map((l) => `${l.lineId}@${l.station}: ${l.skipped ? 'skipped' : 'FAILED'}`),
        ];
        return {
          code: 1,
          stdout: verify.stdout,
          stderr:
            `Required lines did not pass — session NOT completed.\n${failures.map((f) => `  ${f}\n`).join('')}` +
            'Fix the failures and rerun `complete --verify`, or use teardown to free the slot without claiming completion.',
          // verify itself passed, but the completion failed: a caller reading only status must see that.
          verification: verification ? { ...verification, status: 'fail' } : verification,
        };
      }
    } else {
      validation = findPassingFullValidation({ checkoutDir, harnessRoot });
      if (!validation) {
        return {
          code: 1,
          stdout: '',
          stderr:
            'No passing full validation matches the current worktree. ' +
            'The tree may have changed since the last `har env verify --full`. ' +
            `Re-run verification with: har env complete ${options.agentId} --verify\n` +
            `Or free the slot without claiming completion: har env teardown ${options.agentId}`,
        };
      }
      reusedValidation = true;
    }

    // Required lines (`har line require`) must have passed on the completed tree.
    if (validation) {
      const lines = checkRequiredLines(
        resolveSlotDefinitionRoot(session.workDir, harnessRoot),
        checkoutDir,
        validation.treeHash,
      );
      if (!lines.satisfied) {
        return {
          code: 1,
          stdout: '',
          stderr:
            `Required lines have not passed on tree ${validation.treeHash.slice(0, 8)} — session NOT completed.\n` +
            describeUnmetRequiredLines(lines).map((line) => `  ${line}\n`).join('') +
            `Run them with: har line gate --agent ${options.agentId}   (or: har env complete ${options.agentId} --verify)\n` +
            `Or free the slot without claiming completion: har env teardown ${options.agentId}`,
          verification,
        };
      }
    }

    if (session.workUnitId && session.attemptId && runVerify && !validation) {
      return {
        code: 1,
        stdout: '',
        stderr:
          'Full verification passed, but HAR could not record exact-tree validation proof. Session NOT completed.',
        verification,
      };
    }

    // Recorded by teardown only once it succeeds, so the work unit never reads
    // 'completed' while the slot is still held. The work unit is checked here,
    // so an unknown one still fails before anything is torn down.
    let completedOutcome: WorkUnitOutcome | undefined;
    if (session.workUnitId && session.attemptId && validation) {
      if (!findWorkUnit(harnessRoot, session.workUnitId)) {
        throw new Error(`Unknown work unit: ${session.workUnitId}`);
      }
      completedOutcome = {
        decision: 'completed',
        decidedAt: new Date().toISOString(),
        attemptId: session.attemptId,
        validationId: validation.validationId,
        treeHash: validation.treeHash,
      };
    }

    const teardown = await this.teardownEnvironment({
      repoPath: options.repoPath,
      agentId: options.agentId,
      capture: options.capture ?? true,
      trigger: options.trigger,
      outcome: completedOutcome,
    });
    if (teardown.code !== 0) return { ...teardown, verification };

    const reusedNote =
      reusedValidation && validation
        ? `Reused passing full validation ${validation.validationId} for tree ${validation.treeHash}.\n`
        : '';
    const branchNote = session.branch
      ? `Branch kept: ${session.branch} — push it with: git push -u origin ${session.branch}\n`
      : '';
    return {
      ...teardown,
      stdout: teardown.stdout + reusedNote + branchNote,
      branch: session.branch,
      workDir: session.workDir,
      worktreePath: session.worktreePath,
      verification,
    };
  }

  /**
   * Status is a pure read with one implementation: the structured collector is
   * the source, text is rendered on top. No run records are written on any
   * surface (CLI text, CLI --json, MCP) — the policy is identical by design.
   */
  async getEnvironmentStatus(options: {
    repoPath: string;
    agentId?: number;
    capture?: boolean;
    trigger?: ExecutionContext['trigger'];
  }): Promise<EnvironmentStatusRunResult> {
    if (options.agentId !== undefined) {
      validateAgentId(options.agentId, options.repoPath);
    }

    const full = collectEnvironmentStatus(options.repoPath);
    const status =
      options.agentId !== undefined
        ? { ...full, slots: full.slots.filter((slot) => slot.agentId === options.agentId) }
        : full;

    return {
      code: 0,
      stdout: renderEnvironmentStatusText(status),
      stderr: '',
      status,
    };
  }

  async getEnvironmentLogs(options: LogsOptions & { trigger?: ExecutionContext['trigger'] }): Promise<EnvironmentRunResult> {
    validateAgentId(options.agentId, options.repoPath);
    const args = options.service ? [options.service] : undefined;
    const result = await this.runStage({
      repoPath: options.repoPath,
      stageId: 'logs',
      agentId: options.agentId,
      args,
      capture: true,
      trigger: options.trigger ?? 'cli',
    });
    return toEnvironmentRunResult(result);
  }
}

/** `verify: true` or explicit `skipVerify: false` re-runs full verification. */
export function shouldReverifyOnComplete(options: {
  verify?: boolean;
  skipVerify?: boolean;
}): boolean {
  if (options.verify === true) return true;
  return options.skipVerify === false;
}

const defaultRunService = new RunService();

export function createRunService(executor: StageExecutor = localScriptExecutor): RunService {
  return new RunService(executor);
}

export const runStage = defaultRunService.runStage.bind(defaultRunService);
export const listArtifacts = defaultRunService.listArtifacts.bind(defaultRunService);
export const launchEnvironment = defaultRunService.launchEnvironment.bind(defaultRunService);
export const preflightEnvironment = defaultRunService.preflightEnvironment.bind(defaultRunService);
export const runVerification = defaultRunService.runVerification.bind(defaultRunService);
export const teardownEnvironment = defaultRunService.teardownEnvironment.bind(defaultRunService);
export const completeEnvironment = defaultRunService.completeEnvironment.bind(defaultRunService);
export const getEnvironmentStatus = defaultRunService.getEnvironmentStatus.bind(defaultRunService);
export const getEnvironmentLogs = defaultRunService.getEnvironmentLogs.bind(defaultRunService);

export { computePreviewUrls, readHarnessEnv } from './local-executor';

export type {
  ArtifactEntry,
  EnvironmentRunResult,
  EnvironmentStatusRunResult,
  LaunchOptions,
  LogsOptions,
  PreflightOptions,
  PreflightResult,
  StageRunOptions,
  VerificationRunResult,
} from './types';
