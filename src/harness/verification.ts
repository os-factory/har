import * as fs from 'fs';
import * as path from 'path';
import { HarnessStage, HarnessStageRegistry } from './schema';
import { readHarnessEnv, readValidatedHarnessEnv } from './env';
import { detectEcosystem } from '../runtime/provision';
import { getHarnessDir } from './manifest';
import { writeStageRegistry, readCommittedStageRegistry } from './stages';
import { readAllLineLedgerEntries } from './line-ledger';
import {
  hasVerificationStagesList,
  readVerifyLineProgram,
  VERIFY_FULL_STATION,
  VERIFY_QUICK_STATION,
  writeVerifyLine,
} from './verify-line';

/** Stage kinds that may appear in verificationStages. */
export const RUNNABLE_VERIFICATION_KINDS = new Set(['test', 'custom']);

export interface VerificationPlan {
  /** Stages to execute, in verificationStages order. */
  steps: HarnessStage[];
  /** Ids listed in verificationStages that resolve to no runnable stage. */
  phantomIds: string[];
}

/**
 * Resolve the verification plan from the registry. verificationStages is the
 * single namespace and its order is execution order: every id must map to a
 * registered stage of a runnable kind. Quick mode keeps tier 'quick' stages
 * only; full mode runs the whole list.
 */
export function resolveVerificationPlan(
  registry: HarnessStageRegistry,
  options: { full?: boolean } = {},
): VerificationPlan {
  const ids = registry.verificationStages ?? [];
  const steps: HarnessStage[] = [];
  const phantomIds: string[] = [];

  for (const id of ids) {
    const stage = registry.stages.find((s) => s.id === id);
    if (!stage || !RUNNABLE_VERIFICATION_KINDS.has(stage.kind)) {
      phantomIds.push(id);
      continue;
    }
    if (!options.full && stage.tier !== 'quick') continue;
    steps.push(stage);
  }

  return { steps, phantomIds };
}

/**
 * Ids in verificationStages that do not resolve to a registered runnable
 * stage. Consumed by validateHarness (warning) and `har env doctor` (#232,
 * error).
 */
export function findPhantomVerificationStageIds(registry: HarnessStageRegistry): string[] {
  return resolveVerificationPlan(registry, { full: true }).phantomIds;
}

interface EcosystemStageDefaults {
  order: string[];
  stages: HarnessStage[];
}

function nodeSmokeCommand(repoPath: string): { id: string; command: string; description: string } {
  const pkgPath = path.join(repoPath, 'package.json');
  let scripts: Record<string, unknown> = {};
  try {
    scripts = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).scripts ?? {};
  } catch {
    scripts = {};
  }
  if (scripts.typecheck) {
    return {
      id: 'typecheck',
      command: '${NPM_BIN:-npm} run typecheck',
      description: 'Type check (ecosystem quick smoke)',
    };
  }
  if (scripts.build) {
    return {
      id: 'typecheck',
      // NODE_ENV=production: verify exports the slot env file, whose
      // NODE_ENV=development is meant for the dev server — framework builds
      // (e.g. next build) break under it. Same pinning as the pre-1.0
      // vendored node-build step.
      command: 'NODE_ENV=production ${NPM_BIN:-npm} run build',
      description: 'Build smoke (no typecheck script; ecosystem quick smoke)',
    };
  }
  return {
    id: 'typecheck',
    command: '${NODE_BIN:-node} -e "require(\'./package.json\')"',
    description: 'Package-load smoke (no typecheck/build scripts)',
  };
}

function nodeScriptOrSkip(repoPath: string, script: string): string {
  const pkgPath = path.join(repoPath, 'package.json');
  try {
    const scripts = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).scripts ?? {};
    if (scripts[script]) {
      return script === 'test' ? '${NPM_BIN:-npm} test' : `\${NPM_BIN:-npm} run ${script}`;
    }
  } catch {
    /* fall through to skip */
  }
  // No tests is not a pass: say so and fail, so verify does not show green.
  if (script === 'test') return `echo 'No test script in package.json; no tests ran.' >&2; exit 1`;
  return `echo 'No ${script} script configured; skipping.'`;
}

/**
 * Ecosystem-default verification stages, as data. These replace the
 * run_quick_smoke/run_full_checks case tables that lived in verify.sh.
 */
export function deriveEcosystemDefaultStages(
  ecosystem: string,
  repoPath: string,
): EcosystemStageDefaults {
  const quick = (stage: Partial<HarnessStage> & { id: string }): HarnessStage =>
    ({ kind: 'test', tier: 'quick', requiresAgentId: true, artifacts: [], ...stage }) as HarnessStage;
  const full = (stage: Partial<HarnessStage> & { id: string }): HarnessStage =>
    ({ kind: 'test', tier: 'full', requiresAgentId: true, artifacts: [], ...stage }) as HarnessStage;

  const readiness = full({
    id: 'readiness',
    script: 'stages/readiness.sh',
    description: 'Project readiness smoke (HARNESS_READINESS_CMD)',
  });

  switch (ecosystem) {
    case 'node': {
      const smoke = nodeSmokeCommand(repoPath);
      return {
        order: ['typecheck', 'unit-tests', 'lint', 'readiness'],
        stages: [
          quick({ id: smoke.id, command: smoke.command, description: smoke.description }),
          full({ id: 'unit-tests', command: nodeScriptOrSkip(repoPath, 'test'), description: 'Unit tests' }),
          full({ id: 'lint', command: nodeScriptOrSkip(repoPath, 'lint'), description: 'Lint' }),
          readiness,
        ],
      };
    }
    case 'python':
      return {
        order: ['typecheck', 'unit-tests', 'readiness'],
        stages: [
          quick({
            id: 'typecheck',
            command: '${PYTHON_BIN:-python3} -m compileall -q .',
            description: 'Python compile smoke',
          }),
          full({
            id: 'unit-tests',
            command:
              'if ${PYTHON_BIN:-python3} -c "import pytest" >/dev/null 2>&1; then ${PYTHON_BIN:-python3} -m pytest -q; else echo "pytest not installed in this slot, so no tests ran; add it to the dev dependencies or adapt stages.json." >&2; exit 1; fi',
            description: 'Unit tests (pytest)',
          }),
          readiness,
        ],
      };
    case 'go':
      return {
        order: ['typecheck', 'unit-tests', 'readiness'],
        stages: [
          quick({ id: 'typecheck', command: '${GO_BIN:-go} build ./...', description: 'Go build smoke' }),
          full({ id: 'unit-tests', command: '${GO_BIN:-go} test ./...', description: 'Unit tests' }),
          readiness,
        ],
      };
    case 'rust':
      return {
        order: ['typecheck', 'unit-tests', 'readiness'],
        stages: [
          quick({ id: 'typecheck', command: '${CARGO_BIN:-cargo} check', description: 'Cargo check smoke' }),
          full({ id: 'unit-tests', command: '${CARGO_BIN:-cargo} test', description: 'Unit tests' }),
          readiness,
        ],
      };
    case 'java':
      return {
        order: ['typecheck', 'unit-tests', 'readiness'],
        stages: [
          quick({
            id: 'typecheck',
            command:
              'if [ -x ./mvnw ]; then ./mvnw -q -DskipTests compile; elif command -v mvn >/dev/null 2>&1; then mvn -q -DskipTests compile; elif [ -x ./gradlew ]; then ./gradlew classes; elif command -v gradle >/dev/null 2>&1; then gradle classes; else echo "No Maven/Gradle command found; adapt stages.json for this Java repo."; fi',
            description: 'Java compile smoke',
          }),
          full({
            id: 'unit-tests',
            command:
              'if [ -x ./mvnw ]; then ./mvnw -q test; elif command -v mvn >/dev/null 2>&1; then mvn -q test; elif [ -x ./gradlew ]; then ./gradlew test; elif command -v gradle >/dev/null 2>&1; then gradle test; else echo "No Maven/Gradle command found, so no tests ran; adapt stages.json for this Java repo." >&2; exit 1; fi',
            description: 'Unit tests',
          }),
          readiness,
        ],
      };
    case 'ruby':
      return {
        order: ['typecheck', 'unit-tests', 'readiness'],
        stages: [
          quick({
            id: 'typecheck',
            command: '${RUBY_BIN:-ruby} -e "puts RUBY_VERSION"',
            description: 'Ruby smoke',
          }),
          full({
            id: 'unit-tests',
            command:
              'if command -v "${BUNDLE_BIN:-bundle}" >/dev/null 2>&1 && [ -f Gemfile ]; then "${BUNDLE_BIN:-bundle}" exec rake test 2>/dev/null || "${BUNDLE_BIN:-bundle}" exec rspec; else echo "No Ruby test command detected, so no tests ran; adapt stages.json for this Ruby repo." >&2; exit 1; fi',
            description: 'Unit tests',
          }),
          readiness,
        ],
      };
    default:
      return {
        order: ['typecheck', 'readiness'],
        stages: [
          quick({
            id: 'typecheck',
            command: `echo 'No stock smoke for HARNESS_ECOSYSTEM=${ecosystem}; adapt .har/stages.json for this repo.'`,
            description: 'Placeholder smoke — adapt stages.json',
          }),
          readiness,
        ],
      };
  }
}

interface EcosystemPlan {
  /** The registry's stages with the missing ecosystem defaults appended. */
  stages: HarnessStage[];
  /** `list` with the missing default ids inserted ahead of existing extras. */
  list: string[];
  changed: boolean;
}

const NPM_PLACEHOLDER_COMMANDS: Record<string, string> = {
  typecheck: '${NPM_BIN:-npm} run typecheck',
  'unit-tests': '${NPM_BIN:-npm} test',
  lint: '${NPM_BIN:-npm} run lint',
};
const ECOSYSTEMS_WITH_DEFAULTS = new Set(['python', 'go', 'rust', 'java', 'ruby']);

/**
 * The ecosystem defaults (from HARNESS_ECOSYSTEM) merged into a stage list:
 * missing default stages are registered and their ids inserted ahead of the
 * list's extras (plugins append at the end), keeping the order already there.
 * Stages a user or adaptation already customized are never overwritten.
 */
function mergeEcosystemDefaults(repoPath: string, registry: HarnessStageRegistry, list: string[]): EcosystemPlan {
  const env = readHarnessEnv(repoPath);
  // 'auto' resolves the same way the runtime does (detectEcosystem) — the raw
  // value has no stage table and would register a placeholder smoke instead of
  // the detected ecosystem's defaults.
  const ecosystem = detectEcosystem(repoPath, env);
  const defaults = deriveEcosystemDefaultStages(ecosystem, repoPath);
  const harnessDir = getHarnessDir(repoPath);

  // The boilerplate ships npm stages for every repo. In an ecosystem with its
  // own table they can only fail, so the untouched ones give way to its stages.
  const placeholder = (stage: HarnessStage) =>
    ECOSYSTEMS_WITH_DEFAULTS.has(ecosystem) &&
    stage.command !== undefined &&
    NPM_PLACEHOLDER_COMMANDS[stage.id] === stage.command;
  const dropped = new Set(registry.stages.filter(placeholder).map((stage) => stage.id));
  const stages = registry.stages.filter((stage) => !dropped.has(stage.id));
  list = list.filter((id) => !dropped.has(id));
  let changed = dropped.size > 0;
  const skipped = new Set<string>();

  for (const stage of defaults.stages) {
    if (stages.some((s) => s.id === stage.id)) continue;
    if (stage.script && !fs.existsSync(path.join(harnessDir, stage.script))) {
      skipped.add(stage.id);
      continue;
    }
    stages.push(stage);
    changed = true;
  }

  const next = [...list];
  let insertAt = 0;
  for (const id of defaults.order) {
    if (skipped.has(id) && !stages.some((s) => s.id === id)) continue;
    const existing = next.indexOf(id);
    if (existing >= 0) {
      insertAt = existing + 1;
      continue;
    }
    next.splice(insertAt, 0, id);
    insertAt += 1;
    changed = true;
  }
  return { stages, list: next, changed };
}

/**
 * Only 1.0-contract harnesses get the ecosystem defaults: a pre-1.0
 * harness.env (functions, port triplets) means verify.sh still owns inline
 * steps, and registering defaults there would double-run or break them.
 * Migration is #241.
 */
function acceptsEcosystemDefaults(repoPath: string): boolean {
  const validation = readValidatedHarnessEnv(repoPath);
  return Boolean(validation && validation.ok);
}

/**
 * Register the ecosystem-default verification stages (derived from
 * HARNESS_ECOSYSTEM) in stages.json and fill in missing `verificationStages`
 * entries — for repos that still list them. A repo without the list gets the
 * `verify` line instead (`ensureVerifyLine`).
 */
export function ensureEcosystemVerificationStages(repoPath: string): boolean {
  if (!acceptsEcosystemDefaults(repoPath)) return false;
  const registry = readCommittedStageRegistry(repoPath);
  const plan = mergeEcosystemDefaults(repoPath, registry, [...(registry.verificationStages ?? [])]);
  if (!plan.changed) return false;
  writeStageRegistry(repoPath, { ...registry, stages: plan.stages, verificationStages: plan.list });
  return true;
}

/**
 * Create the `verify` line (BE-3857) when the repo has neither it nor a
 * `verificationStages` list: a required team line with stations `quick` and
 * `full`. Its gate is the repo's runnable stages (not those another line
 * registered) plus the missing ecosystem defaults, in the order the list would
 * have had — tier `quick` stages from `quick`, the rest from `full`. The stage
 * definitions stay in stages.json. Returns whether anything was written.
 */
export function ensureVerifyLine(repoPath: string): boolean {
  const registry = readCommittedStageRegistry(repoPath);
  if (hasVerificationStagesList(registry) || readVerifyLineProgram(repoPath)) return false;

  const lineOwned = new Set(readAllLineLedgerEntries(repoPath).flatMap((entry) => entry.stageIds));
  const runnable = registry.stages
    .filter((stage) => RUNNABLE_VERIFICATION_KINDS.has(stage.kind) && !lineOwned.has(stage.id))
    .map((stage) => stage.id);
  const plan = acceptsEcosystemDefaults(repoPath)
    ? mergeEcosystemDefaults(repoPath, registry, runnable)
    : { stages: registry.stages, list: runnable, changed: false };
  if (plan.changed) writeStageRegistry(repoPath, { ...registry, stages: plan.stages });

  const tierOf = (id: string) => (plan.stages.find((stage) => stage.id === id)?.tier === 'quick' ? 'quick' : 'full');
  writeVerifyLine(
    repoPath,
    plan.list.map((id) => ({
      id,
      fromStation: tierOf(id) === 'quick' ? VERIFY_QUICK_STATION : VERIFY_FULL_STATION,
      tier: tierOf(id),
    })),
  );
  return true;
}
