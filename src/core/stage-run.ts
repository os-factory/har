import { stageDefinitionRoot, localScriptExecutor } from './local-executor';
import { createRun, finishRun } from './runs';
import { resolveSlotRegistryContext } from './slot-registry';
import { HarUsageError } from './expected-errors';
import { resolveStage } from '../harness/stages';
import { HarnessStage, StageResult } from '../harness/schema';
import { ExecutionContext, StageExecutor, StageRunOptions } from './types';

function resolveStageCommand(
  stage: HarnessStage,
  agentId?: number,
  args?: string[],
): string | undefined {
  if (stage.command) {
    let cmd = stage.command.replace(/\{agentId\}/g, agentId !== undefined ? String(agentId) : '{agentId}');
    if (args?.length) cmd += ` ${args.join(' ')}`;
    return cmd;
  }
  if (stage.script) return `./.har/${stage.script}`;
  return undefined;
}

/**
 * Run one registered stage and record it in .har/runs/. The single stage
 * executor: RunService.runStage and line gates (lines.ts) both use it. It
 * lives apart from run-service so line gates can run stages without
 * importing the service that, in turn, runs line gates.
 */
export async function runStageWith(
  executor: StageExecutor,
  options: StageRunOptions & { trigger?: ExecutionContext['trigger'] },
): Promise<StageResult> {
  const activeSession =
    options.agentId !== undefined && options.kind !== 'launch'
      ? resolveSlotRegistryContext(options.repoPath, options.agentId)?.session
      : undefined;
  const ctx: ExecutionContext = {
    repoPath: options.repoPath,
    capture: options.capture,
    agentId: options.agentId,
    trigger: options.trigger,
    workUnitId: options.workUnitId ?? activeSession?.workUnitId,
    attemptId: options.attemptId ?? activeSession?.attemptId,
    line: options.line,
  };

  const stageLookup = options.stageId
    ? { id: options.stageId }
    : options.kind
      ? { kind: options.kind }
      : null;
  if (!stageLookup) {
    throw new Error('Provide stageId or kind');
  }

  const stage = resolveStage(
    stageDefinitionRoot(options.repoPath, { agentId: options.agentId, kind: options.kind }),
    stageLookup,
  );
  if (!stage) {
    const hint = options.stageId
      ? `Stage id "${options.stageId}" not found in .har/stages.json`
      : `No stage with kind "${options.kind}" found in .har/stages.json`;
    throw new HarUsageError(hint);
  }

  const run = createRun(ctx, {
    stageId: stage.id,
    kind: stage.kind,
    agentId: options.agentId,
    command: resolveStageCommand(stage, options.agentId, options.args),
  });

  const started = Date.now();
  try {
    const result = await executor.runStage(ctx, options);
    const durationMs = Date.now() - started;
    finishRun(options.repoPath, run.runId, {
      status: result.status,
      result,
      durationMs,
    });

    const data =
      typeof result.data === 'object' && result.data !== null && !Array.isArray(result.data)
        ? { ...(result.data as Record<string, unknown>), runId: run.runId }
        : { runId: run.runId };

    return { ...result, data };
  } catch (err: unknown) {
    const durationMs = Date.now() - started;
    finishRun(options.repoPath, run.runId, {
      status: 'error',
      durationMs,
    });
    throw err;
  }
}

/** runStageWith on the local script executor (what `har env run-stage` uses). */
export function runStage(options: StageRunOptions & { trigger?: ExecutionContext['trigger'] }): Promise<StageResult> {
  return runStageWith(localScriptExecutor, options);
}
