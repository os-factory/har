import { buildFactoryRunStageResults, produceValidationProof, type FactoryProofOutcome } from './proof';
import { finalizeStageEvidence, type prepareStageLogStaging, type StageEvidence } from './stage-evidence';
import { saveVerifyArtifacts } from './saved-artifacts';
import { recordValidation, updateValidationFactoryRun } from './validations';
import { bindValidationToAttempt, findWorkUnit } from './work-units';
import { verifySessionRefs } from './session-context';
import { publishFactoryRun } from './ingest-publish';
import { verificationTraceId } from './verification-spans';
import { readStageRegistry } from '../harness/stages';
import { withVerifyLinePlan } from '../harness/verify-line';
import type {
  FactoryRunSessionRef,
  SlotRegistryEntry,
  ValidationRecord,
  VerificationResult,
} from '../harness/schema';

export interface RecordVerifyOutcomeInput {
  /** Where state lives: validations, runs, the slot registry. */
  harnessRoot: string;
  /** Where the verified `.har/stages.json` and line programs live (#611). */
  definitionRoot: string;
  /** The checkout whose working tree was verified. */
  checkoutDir: string;
  verification: VerificationResult;
  /** A full verify: what the commit gate needs; it gets the `har-verify-full` proof. */
  full: boolean;
  runId?: string;
  agentId?: number;
  session?: SlotRegistryEntry;
  /** The verify's stage logs, when it staged them. */
  staging?: ReturnType<typeof prepareStageLogStaging>;
  run?: { startedAt?: string; finishedAt?: string };
  lineStation: { factoryLine: string | null; station: string | null };
  /** Link the proof to the verification trace (only when that trace is sent). */
  linkTrace?: boolean;
}

export interface RecordVerifyOutcomeResult {
  validation: ValidationRecord;
  /** Full verify only; undefined when proofs are off. */
  proof?: FactoryProofOutcome;
  proofNote?: FactoryProofOutcome;
  /** The proof was made without a work unit. */
  noWorkUnit?: boolean;
}

/**
 * Record a verify of the checkout's working tree: the validation record the
 * commit gate reads, its factory run (stages, sessions, line and station), the
 * Factory Commits proof (full only) and the factory run sent to every receiver.
 * `har env verify` records every verify with it, and `har line gate` a run of
 * the `verify` line, so both commands leave the same records for a tree.
 * Throws when the checkout is not a git checkout root (recordValidation).
 */
export async function recordVerifyOutcome(input: RecordVerifyOutcomeInput): Promise<RecordVerifyOutcomeResult> {
  const { harnessRoot, definitionRoot, checkoutDir, session } = input;
  const recorded = recordValidation({
    checkoutDir,
    harnessRoot,
    status: input.verification.status,
    full: input.full,
    runId: input.runId,
    agentId: input.agentId,
    attemptId: session?.attemptId,
  });
  if (session?.workUnitId && session.attemptId) {
    bindValidationToAttempt(harnessRoot, {
      workUnitId: session.workUnitId,
      attemptId: session.attemptId,
      validation: recorded,
    });
  }
  let validation = recordFactoryRun({ ...input, validation: recorded }) ?? recorded;
  let proof: FactoryProofOutcome | undefined;
  let proofNote: FactoryProofOutcome | undefined;
  let noWorkUnit = false;
  if (input.full) {
    // Factory Commits proof (HAR_FACTORY_PROOF=notes|notes+trailers; unset means off); a no-op when off, never throws.
    // The predicate lists each stage's log and artifacts from validation.stageResults.
    const workUnitId = session?.workUnitId;
    const produced = produceValidationProof({
      harnessRoot,
      definitionRoot,
      checkoutDir,
      validation,
      verification: input.verification,
      run: input.run,
      workUnit: workUnitId
        ? { id: workUnitId, source: findWorkUnit(harnessRoot, workUnitId)?.source, attemptId: session?.attemptId }
        : undefined,
      ...(input.linkTrace ? { telemetry: { traceId: verificationTraceId(recorded.validationId) } } : {}),
    });
    validation = produced.validation;
    proof = produced.outcome;
    proofNote = produced.note;
    noWorkUnit = produced.noWorkUnit === true;
  }
  // ADR 0005 §§2-4: FactoryRun + StageResults, the proof, then (after a full
  // verify, passing or failing: a failed run's logs are the ones a reader needs)
  // the evidence — copied into each destination's queue now, since teardown
  // deletes the slot's work dir. Only destinations whose scope for the
  // repository takes evidence (`outline`, `full`) get it. Bounded and fail-open.
  await publishFactoryRun({
    harnessRoot,
    definitionRoot,
    checkoutDir,
    validation,
    workDir: session?.workDir,
    attemptId: session?.attemptId,
    evidence: input.full,
  });
  return {
    validation,
    ...(proof ? { proof } : {}),
    ...(proofNote ? { proofNote } : {}),
    ...(noWorkUnit ? { noWorkUnit } : {}),
  };
}

/** The validation's factory run: its stages (with evidence), sessions, line and station. Undefined on failure. */
function recordFactoryRun(input: RecordVerifyOutcomeInput & { validation: ValidationRecord }): ValidationRecord | undefined {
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
    // Teardown deletes the slot's work dir: keep this run's files in the main checkout.
    saveVerifyArtifacts({
      harnessRoot: input.harnessRoot,
      artifactsRoot: input.staging.artifactsRoot,
      factoryRunId: input.validation.validationId,
      evidence,
    });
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
