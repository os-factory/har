import { spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isCi } from '../utils/ci';
import { readHarnessEnv } from '../harness/env';
import { getHarnessDir, resolveRecordCheckout } from '../harness/manifest';
import {
  FactoryRunStageResult,
  HarnessStageRegistry,
  StageEvidenceFile,
  ValidationRecord,
  VerificationResult,
} from '../harness/schema';
import { findLaunchingCheckout } from '../harness/slot-owner';
import { readStageRegistry } from '../harness/stages';
import { lineProgramHash } from '../harness/lines';
import { readVerifyLineProgram, resolveVerifyLinePlan, withVerifyLinePlan } from '../harness/verify-line';
import { resolveVerificationPlan } from '../harness/verification';
import { canonicalizeControlRepoPath } from './control-repo-path';
import { FACTORY_PROOF_PACKAGE, installManagedFactoryProof, managedFactoryProofBin } from './factory-proof-install';
import { describeManagedToolVersion, PrefixInstallChange } from './prefix-package';
import { getHarPackageVersion } from './package-version';
import { findLineTreeResults, setLineStationAttestationDigest } from './line-results';
import { findValidation, setValidationAttestationDigest } from './validations';
import { findWorkUnit, listValidationBindings } from './work-units';

/**
 * HAR as a Factory Commits producer (https://github.com/os-factory/factory-commits).
 *
 * HAR only builds the `factory-run` *predicate* from its own records. Every
 * other part of the standard — statement, DSSE envelope, digest, notes,
 * trailers, verification — belongs to the external `git-factory` executable,
 * called through its CLI contract (packages/factory-proof/CLI.md). Nothing
 * here may block verify, commit or launch: every failure is reported as an
 * outcome, never thrown.
 */

export const FACTORY_PROOF_MODES = ['off', 'notes', 'notes+trailers'] as const;
export type FactoryProofMode = (typeof FACTORY_PROOF_MODES)[number];

/** harness.env key opting a repository in. */
export const FACTORY_PROOF_ENV_KEY = 'HAR_FACTORY_PROOF';
/**
 * harness.env key recording whether factory notes are pushed with the
 * repository (`on`: the pre-push hook publishes the pushed commits' notes
 * before the branch, `har proof publish`). Unset: not chosen yet, notes stay local.
 */
export const FACTORY_PROOF_PUSH_ENV_KEY = 'HAR_FACTORY_PROOF_PUSH';
/** Explicit path to a `git-factory` executable (wins over PATH). */
export const FACTORY_PROOF_BIN_ENV = 'HAR_FACTORY_PROOF_BIN';
export const FACTORY_PROOF_EXECUTABLE = 'git-factory';

export const FACTORY_RUN_PREDICATE_TYPE = 'https://os-factory.dev/factory-commits/factory-run/v0.1';
/** Policy id recorded for `har env verify --full`: the stages in verificationStages. */
export const FACTORY_PROOF_POLICY_ID = 'har-verify-full';
/**
 * The policy of a quick verify's factory run (no `--full`), as sent to the
 * receivers. A quick verify gets no proof and never satisfies the commit gate.
 */
export const VERIFY_QUICK_POLICY_ID = 'har-verify-quick';

/**
 * Policy id of a line run's proof (BE-3854): `line:<line>/<station>`. Neither
 * a line id nor a station id can hold `/`, so the id parses back unambiguously;
 * `@` is avoided because Factory trailers read `<policy>@<v>` as a version.
 */
export function linePolicyId(lineId: string, stationId: string): string {
  return `line:${lineId}/${stationId}`;
}

/** The line and station a `line:<line>/<station>` policy id names, else undefined. */
export function parseLinePolicyId(policyId: string): { lineId: string; stationId: string } | undefined {
  const match = /^line:([^/]+)\/([^/]+)$/.exec(policyId);
  return match ? { lineId: match[1], stationId: match[2] } : undefined;
}

/**
 * Trace id of a factory run's verification trace: `sha256("factory-run:" + run.id)`, first 32 hex
 * chars (Factory Commits telemetry profile, ADR 0004 section 4). Known before the trace is exported,
 * so the predicate (`telemetry.traceId`) and the `Factory-Run` trailer (`trace=`) can name it.
 * `id` is the factory run id (the validation id), minted for every verify, so each verify has its own trace.
 */
export function verificationTraceId(id: string): string {
  return crypto.createHash('sha256').update(`factory-run:${id}`).digest('hex').slice(0, 32);
}

/** `--run` value for `git factory trailers`: `<run-id>;trace=<trace-id>` (written as `<run-id>; trace=<trace-id>`). */
export function factoryRunTrailerArg(runId: string): string {
  return `${runId};trace=${verificationTraceId(runId)}`;
}

const ATTESTATION_SUFFIX = '.attestation.json';
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SOURCE_RE = /^[a-z0-9][a-z0-9-]*$/;
const TOKEN_RE = /^[^\s;]+$/;
const CALL_TIMEOUT_MS = 60_000;

/**
 * Mode used when `HAR_FACTORY_PROOF` is unset: off. Proofs are strictly opt-in
 * (#643): only `HAR_FACTORY_PROOF=notes|notes+trailers` in the repository's
 * `.har/harness.env` turns them on. A `git-factory` found on the machine never
 * does, and never makes HAR install one.
 */
export const DEFAULT_FACTORY_PROOF_MODE: FactoryProofMode = 'off';

export interface FactoryProofModeResolution {
  mode: FactoryProofMode;
  /** True when `HAR_FACTORY_PROOF` is set in harness.env (the user chose the mode). */
  explicit: boolean;
}

/**
 * The harness root whose `harness.env` sets the mode for `dir`: the same path
 * under the checkout that launched the HAR slot `dir` is in (else the main
 * checkout, when `dir` is in a linked worktree), so
 * hooks, status, verify, notes and trailers all read one setting. Falls back to
 * `dir` when the main checkout has no `.har/` there.
 */
export function resolveFactoryProofModeRoot(dir: string): string {
  try {
    const main = findLaunchingCheckout(dir) ?? canonicalizeControlRepoPath(dir);
    if (main !== path.resolve(dir) && fs.existsSync(getHarnessDir(main))) return main;
  } catch {
    // not a git checkout: read dir itself
  }
  return path.resolve(dir);
}

/**
 * Resolve the per-repo mode from the main checkout's harness.env (see
 * `resolveFactoryProofModeRoot`). Unset or empty → the default (`off`, not
 * explicit). A set value that is not a known mode means `off`, as in 1.x. An
 * unreadable harness.env means `off`.
 */
export function resolveFactoryProofMode(harnessRoot: string): FactoryProofModeResolution {
  let raw: string | undefined;
  try {
    raw = readHarnessEnv(resolveFactoryProofModeRoot(harnessRoot))[FACTORY_PROOF_ENV_KEY];
  } catch {
    return { mode: 'off', explicit: false };
  }
  const value = raw?.trim();
  if (!value) return { mode: DEFAULT_FACTORY_PROOF_MODE, explicit: false };
  return {
    mode: (FACTORY_PROOF_MODES as readonly string[]).includes(value) ? (value as FactoryProofMode) : 'off',
    explicit: true,
  };
}

/** The effective mode (see `resolveFactoryProofMode`). */
export function readFactoryProofMode(harnessRoot: string): FactoryProofMode {
  return resolveFactoryProofMode(harnessRoot).mode;
}

/**
 * The recorded notes-push preference (`HAR_FACTORY_PROOF_PUSH` in the main
 * checkout's harness.env): true for `on`, false for `off`, undefined while
 * nobody chose. Read like the mode, from the same harness.env.
 */
export function readFactoryProofPush(harnessRoot: string): boolean | undefined {
  try {
    const value = readHarnessEnv(resolveFactoryProofModeRoot(harnessRoot))[FACTORY_PROOF_PUSH_ENV_KEY]?.trim();
    if (value === 'on') return true;
    if (value === 'off') return false;
  } catch {
    // unreadable harness.env: not chosen
  }
  return undefined;
}

function isExecutable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Oldest factory-proof that writes and verifies Factory Commits v0.1 as HAR produces it: 0.2.0
 * renamed `environment.trust` to `self-reported | independent`, and each side rejects the other's
 * statements, so an older executable is treated as unavailable.
 */
export const FACTORY_PROOF_MIN_VERSION = '0.2.0';

const VERSION_TIMEOUT_MS = 10_000;
const versionCache = new Map<string, string | null>();

/** The version a `git-factory --version` reports (`factory-proof X.Y.Z (…)`), or null. Cached per path. */
export function readFactoryProofVersion(bin: string): string | null {
  const cached = versionCache.get(bin);
  if (cached !== undefined) return cached;
  let version: string | null = null;
  try {
    // The process environment, not a resolution env: a script executable needs the real PATH.
    const child = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: VERSION_TIMEOUT_MS });
    const match = /factory-proof\s+v?(\d+\.\d+\.\d+)/.exec(child.stdout ?? '');
    version = child.status === 0 && match ? match[1] : null;
  } catch {
    version = null;
  }
  versionCache.set(bin, version);
  return version;
}

/**
 * Oldest factory-proof with carried proofs (extensions/carried-proof.md): `git factory carry` and
 * `git factory verify --accept-carried`. Only those two features need it; the rest of HAR keeps
 * working with {@link FACTORY_PROOF_MIN_VERSION}.
 */
export const FACTORY_PROOF_CARRY_MIN_VERSION = '0.3.0';

/** True when `version` (X.Y.Z) is at least {@link FACTORY_PROOF_MIN_VERSION}. */
export function isSupportedFactoryProofVersion(version: string | null | undefined): boolean {
  return isFactoryProofVersionAtLeast(version, FACTORY_PROOF_MIN_VERSION);
}

/** True when `version` (X.Y.Z) is at least `minimum` (X.Y.Z). */
export function isFactoryProofVersionAtLeast(version: string | null | undefined, minimum: string): boolean {
  if (!version) return false;
  const parse = (v: string) => v.split('.').map((part) => Number.parseInt(part, 10));
  const have = parse(version);
  const need = parse(minimum);
  for (let i = 0; i < need.length; i++) {
    const a = have[i] ?? 0;
    if (a !== need[i]) return a > need[i];
  }
  return true;
}

function findFactoryProofExecutable(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env[FACTORY_PROOF_BIN_ENV]?.trim();
  if (explicit) return isExecutable(explicit) ? path.resolve(explicit) : undefined;

  const managed = managedFactoryProofBin(env);
  if (managed && isExecutable(managed)) return managed;

  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, FACTORY_PROOF_EXECUTABLE);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

export type FactoryProofBinStatus =
  | { status: 'ok'; bin: string; version: string }
  | { status: 'unsupported'; bin: string; version: string | null }
  | { status: 'missing' };

/** Where git-factory is and whether HAR can use it (for status output). */
export function describeFactoryProofBin(env: NodeJS.ProcessEnv = process.env): FactoryProofBinStatus {
  const bin = findFactoryProofExecutable(env);
  if (!bin) return { status: 'missing' };
  const version = readFactoryProofVersion(bin);
  return isSupportedFactoryProofVersion(version) && version
    ? { status: 'ok', bin, version }
    : { status: 'unsupported', bin, version };
}

/**
 * `HAR_FACTORY_PROOF_BIN` → the `git-factory` HAR installs (`~/.har/factory-proof`) →
 * `git-factory` on PATH → undefined (unavailable).
 * An explicit HAR_FACTORY_PROOF_BIN that is not executable is unavailable too:
 * silently falling back to another binary would hide a misconfiguration.
 * An executable older than {@link FACTORY_PROOF_MIN_VERSION} is unavailable as well.
 */
export function resolveFactoryProofBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const found = describeFactoryProofBin(env);
  return found.status === 'ok' ? found.bin : undefined;
}

export const FACTORY_PROOF_UNAVAILABLE_HINT =
  `git-factory ${FACTORY_PROOF_MIN_VERSION} or newer not found — ` +
  `run \`har hooks install\` to install ${FACTORY_PROOF_PACKAGE}, or set ${FACTORY_PROOF_BIN_ENV}`;

/**
 * What to do about a missing or too old `git-factory` in `repoPath`. Under an
 * opt-in, `har hooks install` installs the pinned one; with proofs off it does
 * not (#643), so the hint says how to turn them on instead.
 */
export function factoryProofInstallHint(repoPath: string | undefined): string {
  if (repoPath === undefined || resolveFactoryProofMode(repoPath).mode !== 'off') {
    return `run \`har hooks install\` to install ${FACTORY_PROOF_PACKAGE}, or set ${FACTORY_PROOF_BIN_ENV}`;
  }
  return (
    `proofs are not enabled in this repository: set ${FACTORY_PROOF_ENV_KEY}=notes ` +
    `in .har/harness.env and run \`har hooks install\`, or set ${FACTORY_PROOF_BIN_ENV}`
  );
}

/** {@link FACTORY_PROOF_UNAVAILABLE_HINT}, for `repoPath`'s mode. */
export function factoryProofUnavailableHint(repoPath: string | undefined): string {
  return `git-factory ${FACTORY_PROOF_MIN_VERSION} or newer not found — ${factoryProofInstallHint(repoPath)}`;
}

export type EnsureFactoryProofSkipReason = 'off' | 'explicit-bin' | 'not-opted-in';

export type EnsureFactoryProofResult =
  | {
      status: 'skipped';
      reason: EnsureFactoryProofSkipReason;
      /** The version of the `git-factory` HAR would use instead, when there is one. */
      version?: string;
    }
  | { status: 'current'; bin: string; version: string | null }
  | {
      status: 'installed';
      bin: string;
      change: PrefixInstallChange;
      version: string | null;
      previousVersion: string | null;
    }
  | { status: 'failed'; detail: string };

/** The version of the `git-factory` HAR resolves without installing, if any. */
function unmanagedFactoryProofVersion(env: NodeJS.ProcessEnv): string | undefined {
  const bin = findFactoryProofExecutable(env);
  return (bin && readFactoryProofVersion(bin)) || undefined;
}

/**
 * Install the pinned factory-proof under `~/.har/factory-proof` when this
 * repository uses proofs and it is not there yet. A repository uses them only
 * when `HAR_FACTORY_PROOF` is set to `notes` or `notes+trailers` (#643): unset
 * or `off`, nothing is looked up, run or installed, whatever `git-factory` is on
 * the machine. An explicit `HAR_FACTORY_PROOF_BIN` wins and is left alone.
 * Never throws.
 */
export function ensureFactoryProof(harnessRoot: string, env: NodeJS.ProcessEnv = process.env): EnsureFactoryProofResult {
  try {
    const mode = resolveFactoryProofMode(harnessRoot);
    if (!mode.explicit) return { status: 'skipped', reason: 'not-opted-in' };
    if (mode.mode === 'off') return { status: 'skipped', reason: 'off' };
    if (env[FACTORY_PROOF_BIN_ENV]?.trim()) {
      const version = unmanagedFactoryProofVersion(env);
      return version ? { status: 'skipped', reason: 'explicit-bin', version } : { status: 'skipped', reason: 'explicit-bin' };
    }
    const installed = installManagedFactoryProof(env);
    if (installed.status === 'failed') return installed;
    versionCache.delete(installed.bin);
    if (installed.status === 'current') {
      return { status: 'current', bin: installed.bin, version: installed.version };
    }
    return {
      status: 'installed',
      bin: installed.bin,
      change: installed.change,
      version: installed.version,
      previousVersion: installed.previousVersion,
    };
  } catch (err) {
    return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
  }
}

/** How to turn proofs on, for every message that says they are not. */
export const FACTORY_PROOF_ENABLE_HINT = `enable with ${FACTORY_PROOF_ENV_KEY}=notes in .har/harness.env`;

const FACTORY_PROOF_SKIP_REASONS: Record<EnsureFactoryProofSkipReason, string> = {
  off: `${FACTORY_PROOF_ENV_KEY}=off`,
  'explicit-bin': `${FACTORY_PROOF_BIN_ENV} is set`,
  'not-opted-in': `proofs not enabled; ${FACTORY_PROOF_ENABLE_HINT}`,
};

/**
 * One line for a launch banner or CLI output, whatever happened:
 * `git factory: 0.4.0 (current | installed | upgraded from 0.3.0)`, or `git factory: skipped (<reason>)`.
 */
export function describeEnsureFactoryProof(result: EnsureFactoryProofResult): string {
  const label = 'git factory';
  if (result.status === 'failed') return `${label}: could not install ${FACTORY_PROOF_PACKAGE}: ${result.detail}`;
  if (result.status === 'skipped') {
    // Only an explicit HAR_FACTORY_PROOF_BIN names a version: with proofs off nothing is looked up.
    const reason = FACTORY_PROOF_SKIP_REASONS[result.reason];
    return result.version ? `${label}: ${result.version} (skipped: ${reason})` : `${label}: skipped (${reason})`;
  }
  if (result.status === 'current') return describeManagedToolVersion(label, { change: 'current', version: result.version });
  return describeManagedToolVersion(label, result);
}

export interface FactoryProofCall {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run `git-factory <args>` (equivalent to `git factory <args>`). Never throws. */
export function callFactoryProof(
  bin: string,
  args: string[],
  options: { cwd: string; input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): FactoryProofCall {
  try {
    const child = spawnSync(bin, args, {
      cwd: options.cwd,
      input: options.input,
      env: { ...process.env, ...options.env },
      encoding: 'utf8',
      timeout: options.timeoutMs ?? CALL_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (child.error) {
      return { code: 2, stdout: child.stdout ?? '', stderr: child.error.message };
    }
    return { code: child.status ?? 2, stdout: child.stdout ?? '', stderr: child.stderr ?? '' };
  } catch (err) {
    return { code: 2, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
  }
}

/** First non-empty stderr line, for one-line fail-open messages. */
export function firstLine(text: string): string {
  return text.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
}

// ---------------------------------------------------------------------------
// Predicate mapping
// ---------------------------------------------------------------------------

export type FactoryStageStatus = 'passed' | 'failed' | 'error' | 'skipped';

export interface FactoryRunPredicate {
  run: { id: string; startedOn?: string; finishedOn?: string };
  workUnit?: { id: string; source?: string; attemptId?: string };
  policy: { id: string; digest?: { sha256: string }; required: string[] };
  stages: Array<{
    id: string;
    status: FactoryStageStatus;
    addedBy?: 'policy' | 'agent';
    kind?: string;
    durationMs?: number;
    /** Stage log and artifacts by SHA-256 (ADR 0005 section 4); names are relative, never paths. */
    artifacts?: Array<{ name: string; digest: { sha256: string } }>;
  }>;
  verdict: 'pass' | 'fail';
  producer: { name: string; version: string };
  /**
   * Factory Commits v0.1 (factory-proof >= 0.2.0): `independent` only when neither the run nor a
   * signing key is within the agent's reach. HAR runs as the developer, so it always writes
   * `self-reported`, in CI too (SPEC §11).
   */
  environment: { trust: 'self-reported' | 'independent'; executor?: string };
  /** OTel trace of the verification run (telemetry profile); only when that trace is exported. */
  telemetry?: { traceId: string };
}

export interface BuildFactoryRunPredicateInput {
  validation: Pick<ValidationRecord, 'validationId'>;
  verification: VerificationResult;
  registry: HarnessStageRegistry;
  /** sha256 hex of the verify policy (`readPolicyDigest`), when known. */
  policyDigest?: string;
  run?: { startedAt?: string; finishedAt?: string };
  workUnit?: { id: string; source?: string; attemptId?: string };
  producerVersion: string;
  /** Set only when the verification trace will actually be exported. */
  telemetry?: { traceId: string };
  /** Evidence files per stage id (stage log first), listed in `stages[].artifacts[]`. */
  stageArtifacts?: ReadonlyMap<string, ReadonlyArray<{ name: string; sha256: string }>>;
  env?: NodeJS.ProcessEnv;
}

const TRACE_ID_RE = /^[0-9a-f]{32}$/;

/** The verify-runner's marker for a registered stage that cannot run at all. */
const UNRUNNABLE_STAGE_OUTPUT = 'stage has neither script nor command';

function toRfc3339(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * SPEC §4.3: `pass` iff every required stage id appears with status `passed`.
 * Recomputed from the predicate itself, never copied from HAR's own status.
 */
export function computeFactoryVerdict(
  required: readonly string[],
  stages: FactoryRunPredicate['stages'],
): 'pass' | 'fail' {
  const passed = new Set(stages.filter((s) => s.status === 'passed').map((s) => s.id));
  return required.every((id) => passed.has(id)) ? 'pass' : 'fail';
}

/**
 * Factory Commits stages of a verification: status, `addedBy` (policy when the
 * stage is in `verificationStages`), kind and duration, first result per id.
 * `required` is the full-verify policy.
 */
export function mapVerificationStages(
  registry: HarnessStageRegistry,
  verification: VerificationResult,
): { required: string[]; stages: FactoryRunPredicate['stages'] } {
  const plan = resolveVerificationPlan(registry, { full: true });
  const required = [...new Set(plan.steps.map((stage) => stage.id))];
  const requiredSet = new Set(required);
  const kindById = new Map(registry.stages.map((stage) => [stage.id, stage.kind]));

  const stages: FactoryRunPredicate['stages'] = [];
  const seen = new Set<string>();
  for (const step of verification.stages) {
    if (seen.has(step.name)) continue;
    seen.add(step.name);
    const status: FactoryStageStatus = step.pass
      ? 'passed'
      : step.output === UNRUNNABLE_STAGE_OUTPUT
        ? 'error'
        : 'failed';
    const kind = kindById.get(step.name);
    stages.push({
      id: step.name,
      status,
      addedBy: requiredSet.has(step.name) ? 'policy' : 'agent',
      ...(kind ? { kind } : {}),
      ...(typeof step.ms === 'number' && Number.isFinite(step.ms)
        ? { durationMs: Math.max(0, Math.round(step.ms)) }
        : {}),
    });
  }
  return { required, stages };
}

/**
 * The stage results stored on the factory run (and sent later as ingest v2
 * `StageResult` records): the predicate's view of each stage plus its log
 * digest and evidence files. Stages the runner kept no evidence for get
 * `logDigest: null` and no artifacts.
 */
export function buildFactoryRunStageResults(
  registry: HarnessStageRegistry,
  verification: VerificationResult,
  evidence: ReadonlyArray<{ stageId: string; logDigest: string | null; files: StageEvidenceFile[] }> | undefined,
): FactoryRunStageResult[] {
  const byStage = new Map((evidence ?? []).map((entry) => [entry.stageId, entry]));
  return mapVerificationStages(registry, verification).stages.map((stage) => {
    const found = byStage.get(stage.id);
    return {
      stageId: stage.id,
      status: stage.status,
      addedBy: stage.addedBy ?? 'agent',
      ...(stage.kind ? { kind: stage.kind } : {}),
      durationMs: stage.durationMs ?? null,
      logDigest: found?.logDigest ?? null,
      artifacts: found?.files ?? [],
    };
  });
}

/**
 * Map one full HAR validation to a Factory Commits `factory-run` predicate.
 * Privacy (SPEC §6): no absolute paths, prompts, stage output, work-unit
 * titles or URLs. Stage logs and artifacts appear only as relative names and
 * SHA-256 digests.
 */
export function buildFactoryRunPredicate(input: BuildFactoryRunPredicateInput): FactoryRunPredicate {
  const env = input.env ?? process.env;
  const { required, stages } = mapVerificationStages(input.registry, input.verification);
  for (const stage of stages) {
    const files = input.stageArtifacts?.get(stage.id);
    if (files?.length) {
      stage.artifacts = files.map((file) => ({ name: file.name, digest: { sha256: file.sha256 } }));
    }
  }

  const workUnit = predicateWorkUnit(input.workUnit);
  return {
    run: predicateRun(input.validation.validationId, input.run),
    ...(workUnit ? { workUnit } : {}),
    policy: {
      id: FACTORY_PROOF_POLICY_ID,
      ...(input.policyDigest ? { digest: { sha256: input.policyDigest } } : {}),
      required,
    },
    stages,
    verdict: computeFactoryVerdict(required, stages),
    producer: { name: 'har', version: input.producerVersion },
    environment: predicateEnvironment(env),
    ...(input.telemetry && TRACE_ID_RE.test(input.telemetry.traceId)
      ? { telemetry: { traceId: input.telemetry.traceId } }
      : {}),
  };
}

function predicateRun(id: string, run: { startedAt?: string; finishedAt?: string } | undefined): FactoryRunPredicate['run'] {
  const startedOn = toRfc3339(run?.startedAt);
  const finishedOn = toRfc3339(run?.finishedAt);
  return { id, ...(startedOn ? { startedOn } : {}), ...(finishedOn ? { finishedOn } : {}) };
}

/** The work unit, with only the fields that are safe tokens (SPEC §6). */
function predicateWorkUnit(
  input: { id: string; source?: string; attemptId?: string } | undefined,
): FactoryRunPredicate['workUnit'] {
  if (!input || !TOKEN_RE.test(input.id)) return undefined;
  const workUnit: NonNullable<FactoryRunPredicate['workUnit']> = { id: input.id };
  if (input.source && SOURCE_RE.test(input.source)) workUnit.source = input.source;
  if (input.attemptId && TOKEN_RE.test(input.attemptId)) workUnit.attemptId = input.attemptId;
  return workUnit;
}

function predicateEnvironment(env: NodeJS.ProcessEnv): FactoryRunPredicate['environment'] {
  const executor = env.GITHUB_ACTIONS === 'true' ? 'github-actions' : isCi(env) ? undefined : 'local';
  return { trust: 'self-reported', ...(executor ? { executor } : {}) };
}

/** A line gate's stage, as `runLineGate` records it. */
export interface LineRunStage {
  stageId: string;
  status: string;
  durationMs?: number;
}

export interface BuildLineRunPredicateInput {
  /** The `.har/line-gates/` record of the run: the predicate's run id. */
  gateRunId: string;
  lineId: string;
  stationId: string;
  /** Every stage the station's cumulative gate needs: the policy. */
  required: string[];
  stages: LineRunStage[];
  /** Stage kind by id, from the registry. */
  kindById?: ReadonlyMap<string, string>;
  /** The line's `lineProgramHash`, when known (its `programHash` in `FactoryLines`). */
  policyDigest?: string;
  run?: { startedAt?: string; finishedAt?: string };
  workUnit?: { id: string; source?: string; attemptId?: string };
  producerVersion: string;
  env?: NodeJS.ProcessEnv;
}

const LINE_STAGE_STATUS: Record<string, FactoryStageStatus> = {
  pass: 'passed',
  fail: 'failed',
  error: 'error',
  skipped: 'skipped',
};

/**
 * A line run's stages as a proof lists them (and the factory run sent to
 * receivers, BE-3855): each stage once, in run order, `policy` when the
 * station requires it.
 */
export function lineRunStages(
  input: Pick<BuildLineRunPredicateInput, 'stages' | 'required' | 'kindById'>,
): FactoryRunPredicate['stages'] {
  const requiredSet = new Set(input.required);
  const stages: FactoryRunPredicate['stages'] = [];
  const seen = new Set<string>();
  for (const stage of input.stages) {
    if (seen.has(stage.stageId)) continue;
    seen.add(stage.stageId);
    const kind = input.kindById?.get(stage.stageId);
    stages.push({
      id: stage.stageId,
      status: LINE_STAGE_STATUS[stage.status] ?? 'failed',
      addedBy: requiredSet.has(stage.stageId) ? 'policy' : 'agent',
      ...(kind ? { kind } : {}),
      ...(typeof stage.durationMs === 'number' && Number.isFinite(stage.durationMs)
        ? { durationMs: Math.max(0, Math.round(stage.durationMs)) }
        : {}),
    });
  }
  return stages;
}

/**
 * Map one line gate run to a `factory-run` predicate (BE-3854): policy
 * `line:<line>/<station>`, required stages = the station's cumulative gate.
 * Same privacy rules as a verify's predicate: ids, statuses and durations only.
 */
export function buildLineRunPredicate(input: BuildLineRunPredicateInput): FactoryRunPredicate {
  const required = [...new Set(input.required)];
  const stages = lineRunStages(input);
  const workUnit = predicateWorkUnit(input.workUnit);
  return {
    run: predicateRun(input.gateRunId, input.run),
    ...(workUnit ? { workUnit } : {}),
    policy: {
      id: linePolicyId(input.lineId, input.stationId),
      ...(input.policyDigest ? { digest: { sha256: input.policyDigest } } : {}),
      required,
    },
    stages,
    verdict: computeFactoryVerdict(required, stages),
    producer: { name: 'har', version: input.producerVersion },
    environment: predicateEnvironment(input.env ?? process.env),
  };
}

/**
 * sha256 hex of the verify policy: the `verify` line's program
 * (`lineProgramHash`, as a line run's digest) when that line is the verify
 * plan, else `.har/stages.json`, where `verificationStages` lists it. Feeds the
 * `har-verify-full` proof, the factory run and the trace alike.
 */
export function readPolicyDigest(harnessRoot: string): string | undefined {
  try {
    if (resolveVerifyLinePlan(harnessRoot, { full: true })) {
      const program = readVerifyLineProgram(harnessRoot);
      if (program) return lineProgramHash(program);
    }
    const bytes = fs.readFileSync(path.join(getHarnessDir(harnessRoot), 'stages.json'));
    return crypto.createHash('sha256').update(bytes).digest('hex');
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Attestation files (gitignored, next to the validation record)
// ---------------------------------------------------------------------------

/** `<checkout>/.har/validations/<tree>.attestation.json` */
export function attestationFilePath(checkoutDir: string, treeHash: string): string {
  return path.join(checkoutDir, '.har', 'validations', `${treeHash}${ATTESTATION_SUFFIX}`);
}

/** A line run's proof: `<checkout>/.har/validations/<tree>.<line>@<station>.attestation.json` */
export function lineAttestationFilePath(
  checkoutDir: string,
  treeHash: string,
  lineId: string,
  stationId: string,
): string {
  return path.join(checkoutDir, '.har', 'validations', `${treeHash}.${lineId}@${stationId}${ATTESTATION_SUFFIX}`);
}

export interface FactoryAttestationEntry {
  predicateType: string;
  digest: string;
  envelope: unknown;
}

/** Read an attestation entry (as written by `attest --out`), or undefined. */
export function readAttestationEntry(file: string): FactoryAttestationEntry | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<FactoryAttestationEntry>;
    if (typeof parsed.digest !== 'string' || !DIGEST_RE.test(parsed.digest)) return undefined;
    if (typeof parsed.predicateType !== 'string') return undefined;
    return parsed as FactoryAttestationEntry;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Producing the attestation for a validation
// ---------------------------------------------------------------------------

export interface FactoryProofOutcome {
  status: 'attested' | 'skipped' | 'failed';
  /** One line, safe to print. */
  message: string;
  digest?: string;
  attestationFile?: string;
}

export interface AttestValidationInput {
  harnessRoot: string;
  checkoutDir: string;
  predicate: FactoryRunPredicate;
  treeHash: string;
  /** Where the entry goes under a root (checkout, then its harness-root mirror); default: the verify's file. */
  attestationPath?: (root: string) => string;
  /** Overrides binary resolution (tests). */
  bin?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * `git factory attest --predicate - --tree <tree> --out <file> --json`, then
 * mirror the entry to the harness root. Fail-open: returns an outcome.
 */
export function attestFactoryRun(input: AttestValidationInput): FactoryProofOutcome {
  const bin = input.bin ?? resolveFactoryProofBin(input.env);
  if (!bin) return { status: 'skipped', message: `Factory Commits proof skipped: ${FACTORY_PROOF_UNAVAILABLE_HINT}` };

  const fileFor = input.attestationPath ?? ((root: string) => attestationFilePath(root, input.treeHash));
  const outFile = fileFor(input.checkoutDir);
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.rmSync(outFile, { force: true });
  } catch {
    // the attest call reports the real problem
  }

  const call = callFactoryProof(
    bin,
    ['attest', '--predicate', '-', '--tree', input.treeHash, '--out', outFile, '--json'],
    { cwd: input.checkoutDir, input: JSON.stringify(input.predicate), env: input.env },
  );
  if (call.code !== 0) {
    const detail = firstLine(call.stderr);
    return {
      status: 'failed',
      message: `Factory Commits proof not recorded: git factory attest exited ${call.code}${detail ? ` (${detail})` : ''}`,
    };
  }

  let digest: string | undefined;
  try {
    const parsed = JSON.parse(call.stdout) as { digest?: unknown };
    if (typeof parsed.digest === 'string') digest = parsed.digest;
  } catch {
    digest = undefined;
  }
  const entry = readAttestationEntry(outFile);
  if (!digest || !DIGEST_RE.test(digest) || !entry || entry.digest !== digest) {
    return {
      status: 'failed',
      message: 'Factory Commits proof not recorded: git factory attest returned no matching attestation',
    };
  }

  if (path.resolve(input.harnessRoot) !== path.resolve(input.checkoutDir)) {
    try {
      const mirror = fileFor(input.harnessRoot);
      fs.mkdirSync(path.dirname(mirror), { recursive: true });
      fs.copyFileSync(outFile, mirror);
    } catch {
      // the checkout copy is the one the commit hooks read
    }
  }

  return {
    status: 'attested',
    message: `Factory Commits proof: ${digest.slice(0, 19)}… (verdict ${input.predicate.verdict})`,
    digest,
    attestationFile: outFile,
  };
}

export interface ProduceValidationProofInput {
  /** Where the mode (`HAR_FACTORY_PROOF`) and the validation records are read. */
  harnessRoot: string;
  /**
   * Where the verified `.har/stages.json` lives — the policy's stage list and
   * digest (#611): the slot work dir's own copy when it has one, so the proof
   * describes the tree it attests. Defaults to `harnessRoot`.
   */
  definitionRoot?: string;
  checkoutDir: string;
  validation: ValidationRecord;
  verification: VerificationResult;
  run?: { startedAt?: string; finishedAt?: string };
  workUnit?: { id: string; source?: string; attemptId?: string };
  /** Verification trace to link from the predicate; pass only when it will be exported. */
  telemetry?: { traceId: string };
  bin?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ProduceValidationProofResult {
  /**
   * Undefined when nothing was done: mode `off`, or the default mode with no
   * `git-factory` installed (silent, no hint).
   */
  outcome?: FactoryProofOutcome;
  /** The validation record, with attestationDigest when an attestation was produced. */
  validation: ValidationRecord;
  /**
   * The note added to HEAD right away because HEAD already has the verified tree
   * (re-verify after a rebase or amend). Undefined when nothing was added.
   */
  note?: FactoryProofOutcome;
  /**
   * True when an attestation was written whose predicate names no work unit (#581):
   * the slot is not bound to one, so the proof has no `workUnit` or attempt and a
   * commit of the tree gets no `Work-Unit` trailer from this run.
   */
  noWorkUnit?: boolean;
}

/**
 * One line for a full verify that wrote a proof with no work unit (#581). A proof names a
 * work unit and its attempt only when the slot is bound to one: `har env launch --work-id`,
 * or `har env work-bind` afterwards (the binding applies to the next verify).
 */
export function factoryProofNoWorkUnitHint(agentId?: number): string {
  const slot = agentId === undefined ? '' : ` ${agentId}`;
  return `har: proof has no work unit — bind one with \`har env work-bind${slot} --work-id <id>\`, then re-run \`har env verify${slot} --full\``;
}

/**
 * Launch banner line (#581): under `notes+trailers`, a slot with no work unit commits
 * without a `Work-Unit` trailer. Undefined when the slot is bound or trailers are off.
 */
export function describeUnboundSlotTrailers(
  harnessRoot: string,
  agentId: number,
  workUnitId: string | undefined,
): string | undefined {
  if (workUnitId || readFactoryProofMode(harnessRoot) !== 'notes+trailers') return undefined;
  return `slot ${agentId} has no work unit, so its commits will carry no Work-Unit trailer — bind one with \`har env work-bind ${agentId} --work-id <id>\` (or launch with --work-id <id>)`;
}

/**
 * After a full validation is recorded: build the predicate, attest it and store
 * the digest on the record. Mode `off` (the default, when `HAR_FACTORY_PROOF` is
 * unset) is a no-op that touches nothing. Never throws.
 */
export function produceValidationProof(input: ProduceValidationProofInput): ProduceValidationProofResult {
  try {
    const { mode } = resolveFactoryProofMode(input.harnessRoot);
    if (mode === 'off') return { validation: input.validation };
    const bin = input.bin ?? resolveFactoryProofBin(input.env);

    const predicate = buildFactoryRunPredicate({
      validation: input.validation,
      verification: input.verification,
      registry: withVerifyLinePlan(
        readStageRegistry(input.definitionRoot ?? input.harnessRoot),
        input.definitionRoot ?? input.harnessRoot,
      ),
      policyDigest: readPolicyDigest(input.definitionRoot ?? input.harnessRoot),
      run: input.run,
      workUnit: input.workUnit,
      producerVersion: getHarPackageVersion(),
      telemetry: input.telemetry,
      stageArtifacts: new Map(
        (input.validation.stageResults ?? []).map((stage) => [stage.stageId, stage.artifacts]),
      ),
      env: input.env,
    });
    const outcome = attestFactoryRun({
      harnessRoot: input.harnessRoot,
      checkoutDir: input.checkoutDir,
      predicate,
      treeHash: input.validation.treeHash,
      bin,
      env: input.env,
    });
    if (outcome.status !== 'attested' || !outcome.digest) return { outcome, validation: input.validation };

    const updated = setValidationAttestationDigest(
      input.checkoutDir,
      input.harnessRoot,
      input.validation.treeHash,
      outcome.digest,
    );
    // Only a passing full validation gets a note, as on commit (findPassingAttestation).
    const noteable =
      writesFactoryNotes(mode) &&
      input.validation.status === 'pass' &&
      input.validation.full &&
      predicate.verdict === 'pass';
    const note = noteable && outcome.attestationFile
      ? addFactoryNoteToVerifiedHead({
          checkoutDir: input.checkoutDir,
          treeHash: input.validation.treeHash,
          attestationFile: outcome.attestationFile,
          digest: outcome.digest,
          policyId: FACTORY_PROOF_POLICY_ID,
          bin,
          env: input.env,
        })
      : undefined;
    if (noteable) addLineProofsToVerifiedHead(input.checkoutDir, input.validation.treeHash, bin, input.env);
    return {
      outcome,
      validation: updated ?? input.validation,
      ...(note ? { note } : {}),
      ...(predicate.workUnit ? {} : { noWorkUnit: true }),
    };
  } catch (err) {
    return {
      outcome: {
        status: 'failed',
        message: `Factory Commits proof not recorded: ${firstLine(err instanceof Error ? err.message : String(err))}`,
      },
      validation: input.validation,
    };
  }
}

export interface ProduceLineProofInput extends Omit<BuildLineRunPredicateInput, 'producerVersion' | 'env'> {
  /** Where the mode (`HAR_FACTORY_PROOF`) is read; gets a mirror of the attestation. */
  harnessRoot: string;
  /** The checkout whose tree the line ran on (the line result's). */
  checkoutDir: string;
  treeHash: string;
  bin?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ProduceLineProofResult {
  /** Undefined when proofs are off. */
  outcome?: FactoryProofOutcome;
  /** The note added to HEAD right away, when HEAD already has the tree (see addFactoryNoteToVerifiedHead). */
  note?: FactoryProofOutcome;
}

/**
 * After a line gate run is recorded for a tree (BE-3854): attest it as its own
 * `factory-run` statement, policy `line:<line>/<station>`, and store the digest
 * on the line's result for the tree. A passing run's proof goes into the next
 * commit's note, next to the full verify's proof (never alone); a failing one is
 * attested but never noted. Mode `off` touches nothing. Never throws: a proof
 * never blocks a gate.
 */
export function produceLineProof(input: ProduceLineProofInput): ProduceLineProofResult {
  try {
    const { mode } = resolveFactoryProofMode(input.harnessRoot);
    if (mode === 'off') return {};
    const bin = input.bin ?? resolveFactoryProofBin(input.env);
    const predicate = buildLineRunPredicate({ ...input, producerVersion: getHarPackageVersion() });
    const outcome = attestFactoryRun({
      harnessRoot: input.harnessRoot,
      checkoutDir: input.checkoutDir,
      predicate,
      treeHash: input.treeHash,
      attestationPath: (root) => lineAttestationFilePath(root, input.treeHash, input.lineId, input.stationId),
      bin,
      env: input.env,
    });
    if (outcome.status !== 'attested' || !outcome.digest) return { outcome };
    setLineStationAttestationDigest({
      checkoutDir: input.checkoutDir,
      harnessRoot: input.harnessRoot,
      treeHash: input.treeHash,
      lineId: input.lineId,
      stationId: input.stationId,
      gateRunId: input.gateRunId,
      attestationDigest: outcome.digest,
    });
    // Only next to the full verify's proof (see addFactoryNoteForCommit); when that
    // comes later, produceValidationProof adds this one with it.
    const note =
      writesFactoryNotes(mode) &&
      predicate.verdict === 'pass' &&
      outcome.attestationFile &&
      noteHasPassingAttestationForTree(input.checkoutDir, 'HEAD', input.treeHash, FACTORY_PROOF_POLICY_ID)
        ? addFactoryNoteToVerifiedHead({
            checkoutDir: input.checkoutDir,
            treeHash: input.treeHash,
            attestationFile: outcome.attestationFile,
            digest: outcome.digest,
            policyId: predicate.policy.id,
            bin,
            env: input.env,
          })
        : undefined;
    return { outcome, ...(note ? { note } : {}) };
  } catch (err) {
    return {
      outcome: {
        status: 'failed',
        message: `Factory Commits proof not recorded: ${firstLine(err instanceof Error ? err.message : String(err))}`,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Commit-time hooks (post-commit note, commit-msg trailers, git config setup)
// ---------------------------------------------------------------------------

export function proofModeIncludesNotes(mode: FactoryProofMode): boolean {
  return mode === 'notes' || mode === 'notes+trailers';
}

/**
 * Whether proofs are written as factory notes: only when the repository sets
 * `HAR_FACTORY_PROOF=notes|notes+trailers` in its harness.env (#643). Unset
 * means off: no attestation and no note, whatever destinations are configured.
 */
export function writesFactoryNotes(mode: FactoryProofMode): boolean {
  return proofModeIncludesNotes(mode);
}

/**
 * The attestation entry file for a passing full validation of `treeHash`,
 * when one exists and still matches the digest on the record.
 */
export function findPassingAttestation(
  checkoutDir: string,
  treeHash: string,
): { validation: ValidationRecord; file: string; digest: string } | undefined {
  const validation = findValidation(checkoutDir, treeHash);
  if (!validation || validation.status !== 'pass' || !validation.full) return undefined;
  if (!validation.attestationDigest) return undefined;
  const file = attestationFilePath(checkoutDir, treeHash);
  const entry = readAttestationEntry(file);
  if (!entry || entry.digest !== validation.attestationDigest) return undefined;
  return { validation, file, digest: entry.digest };
}

export interface PassingLineAttestation {
  lineId: string;
  stationId: string;
  file: string;
  digest: string;
}

/**
 * The proofs of every team line that passed a station on `treeHash` (BE-3854):
 * the station's result is a pass, it carries a digest, and the attestation file
 * next to it still matches. Personal lines are never noted: they are no team
 * policy. Ordered by line, then station.
 */
export function findPassingLineAttestations(checkoutDir: string, treeHash: string): PassingLineAttestation[] {
  const results = findLineTreeResults(checkoutDir, treeHash);
  if (!results) return [];
  const found: PassingLineAttestation[] = [];
  for (const lineId of Object.keys(results.lines).sort()) {
    const stations = results.lines[lineId].stations;
    for (const stationId of Object.keys(stations).sort()) {
      const result = stations[stationId];
      if (result.status !== 'pass' || result.scope !== 'team' || !result.attestationDigest) continue;
      // The checkout's own copy, else the record checkout's (a slot's results can live in the main checkout).
      for (const root of new Set([checkoutDir, resolveRecordCheckout(checkoutDir)])) {
        const file = lineAttestationFilePath(root, treeHash, lineId, stationId);
        if (readAttestationEntry(file)?.digest !== result.attestationDigest) continue;
        found.push({ lineId, stationId, file, digest: result.attestationDigest });
        break;
      }
    }
  }
  return found;
}

/**
 * post-commit: `git factory note add HEAD --attestation <file>` for each proof of
 * HEAD's tree, when the repo opted in (mode ≥ notes): the passing attested full
 * validation, then every passing attested line run (BE-3854). Line proofs only
 * go with the full validation's: a note's statements all count toward its level
 * (L1 is any passing statement), so a note without `har-verify-full` would claim
 * a full verify that never ran. Each proof is one statement in the note. Returns
 * a one-line message, or undefined when there was nothing to do.
 */
export function addFactoryNoteForCommit(
  checkoutDir: string,
  treeHash: string,
  options: { bin?: string; env?: NodeJS.ProcessEnv } = {},
): FactoryProofOutcome | undefined {
  try {
    const { mode } = resolveFactoryProofMode(checkoutDir);
    if (!writesFactoryNotes(mode)) return undefined;
    const proofs: Array<{ label: string; file: string; digest: string }> = [];
    const verified = findPassingAttestation(checkoutDir, treeHash);
    if (!verified) return undefined;
    proofs.push({ label: FACTORY_PROOF_POLICY_ID, file: verified.file, digest: verified.digest });
    for (const line of findPassingLineAttestations(checkoutDir, treeHash)) {
      if (proofs.some((proof) => proof.digest === line.digest)) continue;
      proofs.push({ label: linePolicyId(line.lineId, line.stationId), file: line.file, digest: line.digest });
    }
    const bin = options.bin ?? resolveFactoryProofBin(options.env);
    if (!bin) return { status: 'skipped', message: `har: factory note skipped: ${FACTORY_PROOF_UNAVAILABLE_HINT}` };
    const failed: string[] = [];
    for (const proof of proofs) {
      const call = callFactoryProof(bin, ['note', 'add', 'HEAD', '--attestation', proof.file, '--json'], {
        cwd: checkoutDir,
        env: options.env,
      });
      if (call.code !== 0) {
        const detail = firstLine(call.stderr);
        failed.push(`${proof.label}: git factory note add exited ${call.code}${detail ? `: ${detail}` : ''}`);
        // Without the verify's statement, line proofs alone would make the note claim L1.
        if (proof === proofs[0]) break;
      }
    }
    if (failed.length > 0) {
      return { status: 'failed', message: `har: factory note not written (${failed.join('; ')})` };
    }
    const [first] = proofs;
    return {
      status: 'attested',
      message:
        proofs.length === 1
          ? `har: factory note ${first.digest.slice(0, 19)}… added to HEAD (${first.label})`
          : `har: factory note: ${proofs.length} proofs added to HEAD (${proofs.map((p) => p.label).join(', ')})`,
      digest: first.digest,
      attestationFile: first.file,
    };
  } catch (err) {
    return { status: 'failed', message: `har: factory note not written (${firstLine(String(err))})` };
  }
}

export interface AddNoteToVerifiedHeadInput {
  checkoutDir: string;
  treeHash: string;
  attestationFile: string;
  digest: string;
  /** Only a passing statement of this policy counts as already there (each line has its own proof). */
  policyId?: string;
  bin?: string;
  env?: NodeJS.ProcessEnv;
}

function gitOutput(cwd: string, args: string[]): string | undefined {
  try {
    const child = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: CALL_TIMEOUT_MS });
    return child.status === 0 ? child.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

const FACTORY_NOTES_REF = 'refs/notes/factory';

/**
 * True when `commit`'s factory note already holds a `factory-run` statement for
 * `treeHash` with verdict `pass`, whatever its digest. Unreadable notes count as
 * absent. Signatures are not checked: this only avoids growing the note.
 */
export function noteHasPassingAttestationForTree(
  cwd: string,
  commit: string,
  treeHash: string,
  policyId?: string,
): boolean {
  const raw = gitOutput(cwd, ['notes', '--ref', FACTORY_NOTES_REF, 'show', commit]);
  if (!raw) return false;
  try {
    const note = JSON.parse(raw) as { attestations?: unknown };
    if (!Array.isArray(note.attestations)) return false;
    return note.attestations.some((entry) => {
      try {
        const attestation = entry as { predicateType?: unknown; envelope?: { payload?: unknown } };
        if (attestation.predicateType !== FACTORY_RUN_PREDICATE_TYPE) return false;
        if (typeof attestation.envelope?.payload !== 'string') return false;
        const statement = JSON.parse(Buffer.from(attestation.envelope.payload, 'base64').toString('utf8')) as {
          subject?: Array<{ digest?: { gitTree?: unknown } }>;
          predicate?: { verdict?: unknown; policy?: { id?: unknown } };
        };
        return (
          statement.predicate?.verdict === 'pass' &&
          (policyId === undefined || statement.predicate?.policy?.id === policyId) &&
          Array.isArray(statement.subject) &&
          statement.subject.some((subject) => subject.digest?.gitTree === treeHash)
        );
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * Once HEAD's note holds the full verify's proof for its tree: add the passing
 * line proofs of that tree a line gate made before it (produceLineProof leaves
 * them out of a note without it). Each is skipped when the note already holds a
 * passing statement of its policy. Never throws.
 */
function addLineProofsToVerifiedHead(
  checkoutDir: string,
  treeHash: string,
  bin: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): void {
  try {
    if (!noteHasPassingAttestationForTree(checkoutDir, 'HEAD', treeHash, FACTORY_PROOF_POLICY_ID)) return;
    for (const line of findPassingLineAttestations(checkoutDir, treeHash)) {
      addFactoryNoteToVerifiedHead({
        checkoutDir,
        treeHash,
        attestationFile: line.file,
        digest: line.digest,
        policyId: linePolicyId(line.lineId, line.stationId),
        bin,
        env,
      });
    }
  } catch {
    // a line proof never fails the verify
  }
}

/**
 * After a passing full verify: when the checkout's HEAD already has the verified
 * tree (the work was committed, then rebased or amended, then re-verified), the
 * post-commit hook will not run again, so add the attestation to HEAD's note now.
 * Undefined when HEAD has another tree, or HEAD's note already holds a passing
 * attestation for this tree (any digest: repeated verifies do not grow the note).
 * Never throws.
 */
export function addFactoryNoteToVerifiedHead(input: AddNoteToVerifiedHeadInput): FactoryProofOutcome | undefined {
  try {
    const head = gitOutput(input.checkoutDir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (!head) return undefined;
    if (gitOutput(input.checkoutDir, ['rev-parse', `${head}^{tree}`]) !== input.treeHash) return undefined;
    if (noteHasPassingAttestationForTree(input.checkoutDir, head, input.treeHash, input.policyId)) return undefined;
    const bin = input.bin ?? resolveFactoryProofBin(input.env);
    if (!bin) return undefined;
    const call = callFactoryProof(bin, ['note', 'add', head, '--attestation', input.attestationFile, '--json'], {
      cwd: input.checkoutDir,
      env: input.env,
    });
    if (call.code !== 0) {
      const detail = firstLine(call.stderr);
      return {
        status: 'failed',
        message: `har: factory note not written to HEAD (git factory note add exited ${call.code}${detail ? `: ${detail}` : ''})`,
      };
    }
    let added = true;
    try {
      const parsed = JSON.parse(call.stdout) as { added?: unknown };
      if (parsed.added === false) added = false;
    } catch {
      // older output without JSON: assume it was added
    }
    if (!added) return undefined;
    return {
      status: 'attested',
      message: `har: factory note ${input.digest.slice(0, 19)}… added to HEAD ${head.slice(0, 12)}`,
      digest: input.digest,
      attestationFile: input.attestationFile,
    };
  } catch (err) {
    return { status: 'failed', message: `har: factory note not written to HEAD (${firstLine(String(err))})` };
  }
}

/**
 * `[source:]id` for the Work-Unit trailer, from HAR's own validation bindings: the binding of
 * this factory run, else the latest binding of the same tree. Every verify is a new run, so a
 * tree re-verified where no work unit is bound (another checkout, a slot without one) still
 * names the work unit an earlier run of that tree was bound to.
 */
function workUnitTrailerValue(validation: ValidationRecord, checkoutDir: string): string | undefined {
  const roots = [validation.harnessRoot, checkoutDir].filter(
    (root, index, all) => root && all.indexOf(root) === index && fs.existsSync(path.join(root, '.har')),
  );
  for (const root of roots) {
    const bindings = listValidationBindings(root);
    const binding =
      bindings.find((b) => b.validationId === validation.validationId) ??
      bindings.find((b) => b.treeHash === validation.treeHash);
    if (!binding) continue;
    if (!TOKEN_RE.test(binding.workUnitId)) return undefined;
    const source = findWorkUnit(root, binding.workUnitId)?.source;
    if (source && SOURCE_RE.test(source)) return `${source}:${binding.workUnitId}`;
    // An id containing ':' would be read as `source:id`; omit rather than mislabel.
    return binding.workUnitId.includes(':') ? undefined : binding.workUnitId;
  }
  return undefined;
}

/**
 * commit-msg: add Factory trailers for the tree being committed when the repo
 * opted in to `notes+trailers` and that tree has a passing full validation.
 * Never fails the commit.
 */
export function addFactoryTrailers(
  checkoutDir: string,
  messageFile: string,
  treeHash: string,
  options: { bin?: string; env?: NodeJS.ProcessEnv } = {},
): FactoryProofOutcome | undefined {
  try {
    if (readFactoryProofMode(checkoutDir) !== 'notes+trailers') return undefined;
    const validation = findValidation(checkoutDir, treeHash);
    if (!validation || validation.status !== 'pass' || !validation.full) return undefined;
    const bin = options.bin ?? resolveFactoryProofBin(options.env);
    if (!bin) return { status: 'skipped', message: `har: factory trailers skipped: ${FACTORY_PROOF_UNAVAILABLE_HINT}` };

    const args = ['trailers', messageFile];
    const workUnit = workUnitTrailerValue(validation, checkoutDir);
    if (workUnit) args.push('--work-unit', workUnit);
    args.push('--run', factoryRunTrailerArg(validation.validationId));
    const attestation = findPassingAttestation(checkoutDir, treeHash);
    if (attestation) args.push('--attestation', attestation.digest);

    const call = callFactoryProof(bin, args, { cwd: checkoutDir, env: options.env });
    if (call.code !== 0) {
      const detail = firstLine(call.stderr);
      return {
        status: 'failed',
        message: `har: factory trailers not added (git factory trailers exited ${call.code}${detail ? `: ${detail}` : ''})`,
      };
    }
    return { status: 'attested', message: 'har: factory trailers added' };
  } catch (err) {
    return { status: 'failed', message: `har: factory trailers not added (${firstLine(String(err))})` };
  }
}

/** `git factory setup [--undo]` — notes fetch refspec + notes.rewriteRef. Never throws. */
export function runFactoryProofSetup(
  checkoutDir: string,
  options: { undo?: boolean; bin?: string; env?: NodeJS.ProcessEnv } = {},
): FactoryProofOutcome {
  const bin = options.bin ?? resolveFactoryProofBin(options.env);
  const label = options.undo ? 'git factory setup --undo' : 'git factory setup';
  if (!bin) return { status: 'skipped', message: `${label} skipped: ${FACTORY_PROOF_UNAVAILABLE_HINT}` };
  const call = callFactoryProof(bin, options.undo ? ['setup', '--undo'] : ['setup'], {
    cwd: checkoutDir,
    env: options.env,
  });
  if (call.code !== 0) {
    const detail = firstLine(call.stderr);
    return { status: 'failed', message: `${label} exited ${call.code}${detail ? `: ${detail}` : ''}` };
  }
  return { status: 'attested', message: `${label}: done` };
}

function gitConfigValues(cwd: string, key: string): string[] {
  return (gitOutput(cwd, ['config', '--get-all', key]) ?? '').split('\n').filter(Boolean);
}

/** True for the fetch refspecs `git factory setup` writes: into `refs/notes/factory` or a remote's tracking ref. */
function isFactoryNotesRefspec(remote: string, refspec: string): boolean {
  const [src, dst] = refspec.trim().replace(/^\+/, '').split(':');
  if (dst === FACTORY_NOTES_REF) return true;
  return src === FACTORY_NOTES_REF && dst === `refs/notes/remotes/${remote}/factory`;
}

/**
 * BE-4050: an amend must not copy the old commit's factory note. The post-commit
 * hook writes the amended commit's own proof first, and git's copy after it
 * concatenates the old note onto that one: two JSON objects no reader accepts,
 * and a later verify refuses to overwrite them. Rebases keep copying notes
 * (`notes.rewriteRef`). Set only when `refs/notes/factory` is the one rewritten
 * ref (another ref would lose its amend copy too) and the repo has no value of
 * its own. True when it was set now. Never throws.
 */
export function ensureFactoryNotesNotCopiedOnAmend(checkoutDir: string): boolean {
  try {
    const rewriteRefs = gitConfigValues(checkoutDir, 'notes.rewriteRef');
    if (rewriteRefs.length !== 1 || rewriteRefs[0] !== FACTORY_NOTES_REF) return false;
    if (gitConfigValues(checkoutDir, 'notes.rewrite.amend').length > 0) return false;
    return gitOutput(checkoutDir, ['config', 'notes.rewrite.amend', 'false']) !== undefined;
  } catch {
    return false;
  }
}

/**
 * The git config `git factory setup` adds (what `har hooks install` runs under
 * an opt-in): the notes fetch refspec of each remote and `notes.rewriteRef`
 * for `refs/notes/factory`, plus HAR's `notes.rewrite.amend false`. One line
 * per entry, `<key> <value>`.
 */
export function listFactoryProofGitConfig(checkoutDir: string): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  const remotes = (gitOutput(checkoutDir, ['remote']) ?? '').split('\n').filter(Boolean);
  for (const remote of remotes) {
    const key = `remote.${remote}.fetch`;
    for (const value of new Set(gitConfigValues(checkoutDir, key))) {
      if (isFactoryNotesRefspec(remote, value)) entries.push({ key, value });
    }
  }
  if (gitConfigValues(checkoutDir, 'notes.rewriteRef').includes(FACTORY_NOTES_REF)) {
    entries.push({ key: 'notes.rewriteRef', value: FACTORY_NOTES_REF });
    if (gitConfigValues(checkoutDir, 'notes.rewrite.amend').includes('false')) {
      entries.push({ key: 'notes.rewrite.amend', value: 'false' });
    }
  }
  return entries;
}

/**
 * Remove that git config (#643: turning proofs off removes what HAR added),
 * without `git-factory`, which may not be installed. Never touches
 * `refs/notes/factory` or any note. Returns what was removed (`<key> <value>`).
 * Never throws.
 */
export function removeFactoryProofGitConfig(checkoutDir: string): string[] {
  const removed: string[] = [];
  try {
    for (const { key, value } of listFactoryProofGitConfig(checkoutDir)) {
      const pattern = `^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
      if (gitOutput(checkoutDir, ['config', '--unset-all', key, pattern]) !== undefined) removed.push(`${key} ${value}`);
    }
  } catch {
    // best effort: report what was removed so far
  }
  return removed;
}

/** Oldest factory-proof with `git factory sync`. */
export const FACTORY_PROOF_SYNC_MIN_VERSION = '0.4.0';
const SYNC_TIMEOUT_MS = 5 * 60_000;

export interface FactoryProofSyncInput {
  repoPath: string;
  /** Remote to sync with (git-factory's default: origin). */
  remote?: string;
  /** False for `--no-push`: fetch and merge only. */
  push?: boolean;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
}

export type FactoryProofSyncResult =
  /** Proofs are not enabled here: nothing was installed or run. */
  | { status: 'disabled'; message: string }
  /** No usable git-factory, even after the install an opt-in allows. */
  | { status: 'unavailable'; message: string; install?: EnsureFactoryProofResult }
  | { status: 'ran'; bin: string; code: number; stdout: string; stderr: string; install: EnsureFactoryProofResult };

/**
 * `har proof sync`: run `git factory sync` with the git-factory HAR manages, so
 * nobody needs factory-proof on PATH. Only under an opt-in: with proofs off
 * it installs and runs nothing. Never throws.
 */
export function runFactoryProofSync(input: FactoryProofSyncInput): FactoryProofSyncResult {
  const env = input.env ?? process.env;
  const { mode, explicit } = resolveFactoryProofMode(input.repoPath);
  if (mode === 'off') {
    return {
      status: 'disabled',
      message:
        `proofs are not enabled in this repository (${FACTORY_PROOF_ENV_KEY} is ${explicit ? 'off' : 'not set'} ` +
        `in .har/harness.env), so there are no factory notes to sync — ${FACTORY_PROOF_ENABLE_HINT}`,
    };
  }
  if (input.remote !== undefined && (!input.remote || input.remote.startsWith('-'))) {
    return { status: 'unavailable', message: `invalid remote: ${input.remote}` };
  }
  const install = ensureFactoryProof(input.repoPath, env);
  if (install.status === 'failed') {
    return { status: 'unavailable', message: describeEnsureFactoryProof(install), install };
  }
  const bin = resolveFactoryProofBin(env);
  if (!bin) return { status: 'unavailable', message: factoryProofUnavailableHint(input.repoPath), install };
  const version = readFactoryProofVersion(bin);
  if (!isFactoryProofVersionAtLeast(version, FACTORY_PROOF_SYNC_MIN_VERSION)) {
    return {
      status: 'unavailable',
      message:
        `git factory sync needs git-factory ${FACTORY_PROOF_SYNC_MIN_VERSION} or newer ` +
        `(found ${version ?? 'an unknown version'} at ${bin}) — ${factoryProofInstallHint(input.repoPath)}`,
      install,
    };
  }
  const args = ['sync'];
  if (input.remote) args.push(input.remote);
  if (input.push === false) args.push('--no-push');
  if (input.json) args.push('--json');
  const call = callFactoryProof(bin, args, { cwd: input.repoPath, env: input.env, timeoutMs: SYNC_TIMEOUT_MS });
  return { status: 'ran', bin, code: call.code, stdout: call.stdout, stderr: call.stderr, install };
}

// ---------------------------------------------------------------------------
// Read-only queries: `har proof show|verify` and the matching MCP tools
// ---------------------------------------------------------------------------

export const FACTORY_PROOF_LEVELS = ['L0', 'L1', 'L2', 'L3'] as const;
export type FactoryProofLevel = (typeof FACTORY_PROOF_LEVELS)[number];
/**
 * `har proof verify` always passes `--min-level`, this one unless overridden:
 * `git factory verify` defaults to L1 for one commit but to no minimum for a
 * range, so a range with an unproven commit would otherwise pass.
 */
export const DEFAULT_FACTORY_PROOF_MIN_LEVEL: FactoryProofLevel = 'L1';

export interface FactoryProofQueryInput {
  repoPath: string;
  command: 'show' | 'verify';
  /** A rev for show/verify, or an `A..B` range for verify. */
  rev?: string;
  /** verify only; default {@link DEFAULT_FACTORY_PROOF_MIN_LEVEL} for one commit and for a range. */
  minLevel?: FactoryProofLevel;
  allowedSigners?: string;
  /** verify only: accept carried proofs (`--accept-carried`, factory-proof >= 0.3.0). */
  acceptCarried?: boolean;
  bin?: string;
  env?: NodeJS.ProcessEnv;
}

export interface FactoryProofQueryResult {
  /** False when no git-factory executable was found. */
  available: boolean;
  /** git-factory's exit code (0 ok, 1 verification failed, 2 usage/environment); 2 when unavailable. */
  code: number;
  /** Raw `--json` stdout from git-factory, passed through untouched. */
  stdout: string;
  stderr: string;
  /** Parsed `--json` output, or null when it was not JSON. */
  result: unknown;
  /**
   * What each proof in the commit's factory note is for (BE-3854): one entry
   * per statement, read from the note by HAR. Only for one commit, not a range.
   */
  proofs?: NoteProof[];
}

export interface NoteProof {
  digest: string;
  /** `har-verify-full`, or `line:<line>/<station>` for a line run. */
  policyId?: string;
  lineId?: string;
  stationId?: string;
  verdict?: string;
  runId?: string;
}

/**
 * The `factory-run` statements in `rev`'s factory note, in note order. Reads the
 * unsigned payload only, to say which policy (line and station) each proof is
 * for; whether a proof holds is git-factory's call. Empty when there is no note.
 */
export function listNoteProofs(cwd: string, rev: string): NoteProof[] {
  const commit = gitOutput(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  if (!commit) return [];
  const raw = gitOutput(cwd, ['notes', '--ref', FACTORY_NOTES_REF, 'show', commit]);
  if (!raw) return [];
  try {
    const note = JSON.parse(raw) as { attestations?: unknown };
    if (!Array.isArray(note.attestations)) return [];
    const proofs: NoteProof[] = [];
    for (const entry of note.attestations) {
      const attestation = entry as { predicateType?: unknown; digest?: unknown; envelope?: { payload?: unknown } };
      if (attestation.predicateType !== FACTORY_RUN_PREDICATE_TYPE || typeof attestation.digest !== 'string') continue;
      const proof: NoteProof = { digest: attestation.digest };
      try {
        const payload = attestation.envelope?.payload;
        const statement =
          typeof payload === 'string'
            ? (JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as {
                predicate?: { verdict?: unknown; policy?: { id?: unknown }; run?: { id?: unknown } };
              })
            : undefined;
        const policyId = statement?.predicate?.policy?.id;
        if (typeof policyId === 'string') {
          proof.policyId = policyId;
          Object.assign(proof, parseLinePolicyId(policyId) ?? {});
        }
        if (typeof statement?.predicate?.verdict === 'string') proof.verdict = statement.predicate.verdict;
        if (typeof statement?.predicate?.run?.id === 'string') proof.runId = statement.predicate.run.id;
      } catch {
        // an unreadable payload still lists its digest
      }
      proofs.push(proof);
    }
    return proofs;
  } catch {
    return [];
  }
}

/**
 * Pass `git factory show|verify … --json` through. HAR adds nothing to the
 * verification itself; exit codes are git-factory's.
 */
export function runFactoryProofQuery(input: FactoryProofQueryInput): FactoryProofQueryResult {
  const bin = input.bin ?? resolveFactoryProofBin(input.env);
  if (!bin) {
    return { available: false, code: 2, stdout: '', stderr: factoryProofUnavailableHint(input.repoPath), result: null };
  }
  if (input.rev?.startsWith('-')) {
    return { available: true, code: 2, stdout: '', stderr: `invalid revision: ${input.rev}`, result: null };
  }
  const acceptCarried = input.command === 'verify' && input.acceptCarried === true;
  const tooOld = acceptCarried ? carriedProofsUnsupported(bin, input.repoPath) : null;
  if (tooOld) return { available: true, code: 2, stdout: '', stderr: tooOld, result: null };
  const args: string[] = [input.command];
  if (input.rev) args.push(input.rev);
  if (input.command === 'verify') {
    args.push('--min-level', input.minLevel ?? DEFAULT_FACTORY_PROOF_MIN_LEVEL);
    if (input.allowedSigners) args.push('--allowed-signers', path.resolve(input.repoPath, input.allowedSigners));
    if (acceptCarried) args.push('--accept-carried');
  }
  args.push('--json');
  const result = passThrough(bin, args, input);
  const rev = input.rev ?? 'HEAD';
  if (!rev.includes('..')) result.proofs = listNoteProofs(input.repoPath, rev);
  return result;
}

function passThrough(
  bin: string,
  args: string[],
  input: { repoPath: string; env?: NodeJS.ProcessEnv },
): FactoryProofQueryResult {
  const call = callFactoryProof(bin, args, { cwd: input.repoPath, env: input.env });
  let result: unknown = null;
  try {
    result = call.stdout.trim() ? JSON.parse(call.stdout) : null;
  } catch {
    result = null;
  }
  return { available: true, code: call.code, stdout: call.stdout, stderr: call.stderr, result };
}

/** A one-line error when `bin` is older than {@link FACTORY_PROOF_CARRY_MIN_VERSION}, else null. */
export function carriedProofsUnsupported(bin: string, repoPath?: string): string | null {
  const version = readFactoryProofVersion(bin);
  if (isFactoryProofVersionAtLeast(version, FACTORY_PROOF_CARRY_MIN_VERSION)) return null;
  return (
    `carried proofs need git-factory ${FACTORY_PROOF_CARRY_MIN_VERSION} or newer (found ${version ?? 'an unknown version'}) — ` +
    factoryProofInstallHint(repoPath)
  );
}

// ---------------------------------------------------------------------------
// Carried proofs: `har proof carry` and `har_proof_carry` (extensions/carried-proof.md)
// ---------------------------------------------------------------------------

export interface FactoryProofCarryInput {
  repoPath: string;
  /** The commit that holds the original proof. */
  original: string;
  /** The rebased commit (default HEAD). */
  rebased?: string;
  /** Branch or commit the rebased commit is based on (git-factory uses the merge base). */
  base: string;
  /** Branch or commit the original commit was based on (default: `base`). */
  oldBase?: string;
  bin?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Pass `git factory carry <original> <rebased> --base … --json` through. It writes a carried-run
 * statement to the local note on the rebased commit, or refuses (exit 2) when the change differs
 * or the original has no passing proof. HAR checks nothing itself.
 */
export function runFactoryProofCarry(input: FactoryProofCarryInput): FactoryProofQueryResult {
  const bin = input.bin ?? resolveFactoryProofBin(input.env);
  if (!bin) {
    return { available: false, code: 2, stdout: '', stderr: factoryProofUnavailableHint(input.repoPath), result: null };
  }
  for (const rev of [input.original, input.rebased, input.base, input.oldBase]) {
    if (rev !== undefined && (!rev || rev.startsWith('-'))) {
      return { available: true, code: 2, stdout: '', stderr: `invalid revision: ${rev}`, result: null };
    }
  }
  const tooOld = carriedProofsUnsupported(bin, input.repoPath);
  if (tooOld) return { available: true, code: 2, stdout: '', stderr: tooOld, result: null };
  const args = ['carry', input.original, input.rebased ?? 'HEAD', '--base', input.base];
  if (input.oldBase) args.push('--old-base', input.oldBase);
  args.push('--json');
  return passThrough(bin, args, input);
}
