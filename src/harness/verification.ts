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
  return `echo 'No ${script} script configured; skipping.'`;
}

function readPackageJson(repoPath: string): { scripts?: Record<string, unknown>; prettier?: unknown } {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8')) ?? {};
  } catch {
    return {};
  }
}

/** Target names declared in the repo's Makefile (rule lines only; variables and dot-targets skipped). */
export function readMakeTargets(repoPath: string): Set<string> {
  const file = ['GNUmakefile', 'makefile', 'Makefile']
    .map((name) => path.join(repoPath, name))
    .find((f) => fs.existsSync(f));
  const targets = new Set<string>();
  if (!file) return targets;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const match = /^([A-Za-z0-9_][\w.\- ]*?)\s*::?(?!=)/.exec(line);
    if (match) for (const target of match[1].split(/\s+/)) targets.add(target);
  }
  return targets;
}

type StageCommand = { command: string; description: string };

const FORMAT_CHECK_NAMES = ['format:check', 'check:format', 'fmt:check', 'format-check', 'check-format', 'fmt-check'];

/**
 * Run a formatter that rewrites files, and fail if it changed any tracked file.
 * The rewrite stays in the work dir, so the agent reviews and commits it.
 */
function failIfFormatterChangesFiles(command: string): string {
  const snapshot = 'git diff --binary | git hash-object --stdin';
  return `before=$(${snapshot}); ${command} || exit 1; [ "$before" = "$(${snapshot})" ] || { echo "Formatter changed files: review the diff and commit it."; exit 1; }`;
}

/**
 * The format check, only when the repo clearly uses a formatter; null means no
 * stage at all. Check-mode commands win; a script or make target that rewrites
 * files (`format`) is the fallback, guarded so it fails when it changes anything.
 */
function formatCheck(ecosystem: string, repoPath: string, makeTargets: Set<string>): StageCommand | null {
  const pkg = ecosystem === 'node' ? readPackageJson(repoPath) : {};
  const scripts = pkg.scripts ?? {};
  const has = (file: string) => fs.existsSync(path.join(repoPath, file));

  for (const name of FORMAT_CHECK_NAMES) {
    if (scripts[name]) return { command: `\${NPM_BIN:-npm} run ${name}`, description: `Format check (script ${name})` };
    if (makeTargets.has(name)) return { command: `make ${name}`, description: `Format check (make ${name})` };
  }
  if (ecosystem === 'node') {
    if (has('biome.json') || has('biome.jsonc')) {
      return { command: 'npx --no biome format .', description: 'Format check (Biome)' };
    }
    const prettierConfig = fs
      .readdirSync(repoPath)
      .some((f) => /^(\.prettierrc(\..+)?|prettier\.config\.[cm]?[jt]s)$/.test(f));
    if (prettierConfig || pkg.prettier) {
      return { command: 'npx --no prettier --check .', description: 'Format check (Prettier)' };
    }
  }
  if (ecosystem === 'rust' && (has('rustfmt.toml') || has('.rustfmt.toml'))) {
    return { command: '${CARGO_BIN:-cargo} fmt --check', description: 'Format check (rustfmt)' };
  }
  if (ecosystem === 'python') {
    const pyproject = has('pyproject.toml') ? fs.readFileSync(path.join(repoPath, 'pyproject.toml'), 'utf8') : '';
    if (has('ruff.toml') || has('.ruff.toml') || pyproject.includes('[tool.ruff')) {
      return { command: 'ruff format --check .', description: 'Format check (ruff)' };
    }
  }
  if (scripts.format) {
    return {
      command: failIfFormatterChangesFiles('${NPM_BIN:-npm} run format'),
      description: 'Format check (script format; fails if it changes files)',
    };
  }
  if (makeTargets.has('format')) {
    return {
      command: failIfFormatterChangesFiles('make format'),
      description: 'Format check (make format; fails if it changes files)',
    };
  }
  return null;
}

/** The lint script (node), else `make lint`; null means no lint stage at all. */
function lintCheck(ecosystem: string, repoPath: string, makeTargets: Set<string>): StageCommand | null {
  if (ecosystem === 'node' && readPackageJson(repoPath).scripts?.lint) {
    return { command: '${NPM_BIN:-npm} run lint', description: 'Lint' };
  }
  if (makeTargets.has('lint')) return { command: 'make lint', description: 'Lint (make lint)' };
  return null;
}

const quick = (stage: Partial<HarnessStage> & { id: string }): HarnessStage =>
  ({ kind: 'test', tier: 'quick', requiresAgentId: true, artifacts: [], ...stage }) as HarnessStage;
const full = (stage: Partial<HarnessStage> & { id: string }): HarnessStage =>
  ({ kind: 'test', tier: 'full', requiresAgentId: true, artifacts: [], ...stage }) as HarnessStage;

/**
 * Ecosystem-default verification stages, as data. These replace the
 * run_quick_smoke/run_full_checks case tables that lived in verify.sh.
 * Format (quick) and lint (full) join only when the repo declares them — a
 * repo without a formatter or linter gets no such stage, not a no-op one.
 */
export function deriveEcosystemDefaultStages(ecosystem: string, repoPath: string): EcosystemStageDefaults {
  const makeTargets = readMakeTargets(repoPath);
  const { order, stages } = baseEcosystemStages(ecosystem, repoPath);
  const format = formatCheck(ecosystem, repoPath, makeTargets);
  if (format) {
    // Right after the quick smoke: cheap, static, and the agent can fix it.
    stages.splice(1, 0, quick({ id: 'format', ...format }));
    order.splice(1, 0, 'format');
  }
  const lint = lintCheck(ecosystem, repoPath, makeTargets);
  if (lint) {
    const at = order.includes('readiness') ? order.indexOf('readiness') : order.length;
    stages.splice(at, 0, full({ id: 'lint', ...lint }));
    order.splice(at, 0, 'lint');
  }
  return { order, stages };
}

function baseEcosystemStages(ecosystem: string, repoPath: string): EcosystemStageDefaults {

  const readiness = full({
    id: 'readiness',
    script: 'stages/readiness.sh',
    description: 'Project readiness smoke (HARNESS_READINESS_CMD)',
  });

  switch (ecosystem) {
    case 'node': {
      const smoke = nodeSmokeCommand(repoPath);
      return {
        order: ['typecheck', 'unit-tests', 'readiness'],
        stages: [
          quick({ id: smoke.id, command: smoke.command, description: smoke.description }),
          full({ id: 'unit-tests', command: nodeScriptOrSkip(repoPath, 'test'), description: 'Unit tests' }),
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
              'if ${PYTHON_BIN:-python3} -c "import pytest" >/dev/null 2>&1; then ${PYTHON_BIN:-python3} -m pytest -q; else echo "pytest not installed; adapt stages.json for this Python repo."; fi',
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
              'if [ -x ./mvnw ]; then ./mvnw -q test; elif command -v mvn >/dev/null 2>&1; then mvn -q test; elif [ -x ./gradlew ]; then ./gradlew test; elif command -v gradle >/dev/null 2>&1; then gradle test; else echo "No Maven/Gradle command found; adapt stages.json for this Java repo."; fi',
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
              'if command -v "${BUNDLE_BIN:-bundle}" >/dev/null 2>&1 && [ -f Gemfile ]; then "${BUNDLE_BIN:-bundle}" exec rake test 2>/dev/null || "${BUNDLE_BIN:-bundle}" exec rspec; else echo "No Ruby test command detected; adapt stages.json for this Ruby repo."; fi',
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

  const stages = [...registry.stages];
  let changed = false;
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
