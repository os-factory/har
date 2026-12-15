import * as path from 'path';
import { getHarnessDir, resolveHarnessRoot } from '../harness/manifest';
import { resolveVerifyRunnerFor } from '../harness/stage-runner';
import { resolveAgentEnvFile } from '../core/slot-status';
import { readSlotRegistry, resolveSlotDefinitionRoot } from '../core/slot-registry';
import { detectProcessManager } from './launch';
import { lifecycleHookPath } from './hooks';
import { resolveVerifyLinePlan } from '../harness/verify-line';

export interface VerifyPlan {
  /** Bash program that sources the agent env and execs the stage runner. */
  shellCommand: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * The retired ios verify.sh's xcodebuild target auto-detection, verbatim:
 * explicit workspace/project from harness.env first, else prefer a real
 * .xcworkspace (skipping the one inside every .xcodeproj and Pods/), else
 * the .xcodeproj. Exported so tests can execute the function directly.
 */
export const XC_TARGET_FLAGS_FUNCTION = `xc_target_flags() {
  if [ -n "\${HARNESS_XCODE_WORKSPACE:-}" ] && [ -e "$WORK_DIR/\${HARNESS_XCODE_WORKSPACE}" ]; then
    echo "-workspace $WORK_DIR/\${HARNESS_XCODE_WORKSPACE}"
  elif [ -n "\${HARNESS_XCODE_PROJECT:-}" ] && [ -e "$WORK_DIR/\${HARNESS_XCODE_PROJECT}" ]; then
    echo "-project $WORK_DIR/\${HARNESS_XCODE_PROJECT}"
  else
    local ws prj
    ws="$(cd "$WORK_DIR" && find . -maxdepth 2 -name "*.xcworkspace" \\
      ! -path "./.*" ! -path "*.xcodeproj/*" ! -path "*/Pods/*" 2>/dev/null | head -1 || true)"
    prj="$(cd "$WORK_DIR" && find . -maxdepth 2 -name "*.xcodeproj" \\
      ! -path "./.*" ! -path "*/Pods/*" 2>/dev/null | head -1 || true)"
    if [ -n "$ws" ]; then echo "-workspace $WORK_DIR/\${ws#./}"
    elif [ -n "$prj" ]; then echo "-project $WORK_DIR/\${prj#./}"
    fi
  fi
}
`;

const XC_BLOCK = `
${XC_TARGET_FLAGS_FUNCTION}
XC_FLAGS="$(xc_target_flags)"
export XC_FLAGS
export XC_SCHEME="\${HARNESS_XCODE_SCHEME:-MyApp}"
export XC_DESTINATION="\${HARNESS_IOS_DESTINATION:-platform=iOS Simulator,name=\${HARNESS_SIMULATOR_NAME:-iPhone 16}}"
export XC_DERIVED="\${WORK_DIR}/build/DerivedData"
`;

const API_PORT_BLOCK = `
API_PORT="\${API_PORT:-$(( \${HARNESS_API_BASE_PORT:-8000} + AGENT_ID * 10 ))}"
export API_PORT
`;

/**
 * The #231 stage runner verify executes: the packaged runner, or the
 * harness's own copy when the runtime is ejected (see harness/stage-runner.ts).
 */
export function resolveVerifyRunner(repoRoot: string): string {
  return resolveVerifyRunnerFor(repoRoot);
}

/** Single-quote a value for bash. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export class VerifyPlanError extends Error {
  constructor(
    message: string,
    public readonly hint: string[],
  ) {
    super(message);
  }
}

/**
 * The verify.sh entry, package-side (#234): resolve the slot's env file and
 * work dir, then exec the #231 stage runner (the packaged one unless ejected) with
 * the same exported contract (WORK_DIR, API_PORT, HAR_HARNESS_DIR, XC_* for
 * ios). Stage selection itself stays data in stages.json.
 *
 * Two harness dirs (#611): `HAR_HARNESS_DIR` is the main checkout's — the
 * slot registry, harness.env and shared infrastructure state the stages may
 * read. `HAR_DEFINITION_DIR` is the `.har/` whose stages.json, stage scripts
 * and pre-verify hook run: the work dir's own when it has one
 * (`resolveSlotDefinitionRoot`), so a harness change made in the slot is the
 * one verified.
 */
export function buildVerifyPlan(
  repoPath: string,
  agentId: number,
  args: string[],
  baseEnv: NodeJS.ProcessEnv,
): VerifyPlan {
  const repoRoot = resolveHarnessRoot(repoPath);
  const harnessDir = getHarnessDir(repoRoot);
  const pm = detectProcessManager(repoRoot);

  const envFile = resolveAgentEnvFile(repoRoot, agentId);
  if (!envFile) {
    throw new VerifyPlanError(`No .env.agent.${agentId} found.`, [
      `  Launch: har env launch ${agentId}     # or har_launch_environment (MCP)`,
      `  Fallback: npx @osfactory/har env launch ${agentId}  # when har is not on PATH`,
    ]);
  }

  const session = readSlotRegistry(repoRoot, agentId);
  const workDir =
    session?.workDir && session.workDir.length > 0 ? session.workDir : path.dirname(envFile);
  const registryFile = path.join(harnessDir, 'slots', `agent-${agentId}.json`);
  const definitionRoot = resolveSlotDefinitionRoot(workDir, repoRoot);
  const definitionDir = getHarnessDir(definitionRoot);

  const full = args.includes('--full');
  // A repo with the `verify` pipeline instead of verificationStages runs that
  // line's station (BE-3858); the runner reads the ids from HAR_VERIFY_STAGES.
  const linePlan = resolveVerifyLinePlan(definitionRoot, { full });
  const lineExports = linePlan
    ? `export HAR_VERIFY_STAGES=${shellQuote(JSON.stringify(linePlan.stageIds))}
export HAR_VERIFY_LINE=${shellQuote(`${linePlan.lineId}@${linePlan.station}`)}
echo "    Line:     ${linePlan.lineId}@${linePlan.station}" >&2`
    : 'unset HAR_VERIFY_STAGES HAR_VERIFY_LINE';
  const banner =
    pm === 'simulator'
      ? `==> Verifying agent ${agentId} in \${WORK_DIR}...`
      : `==> Verifying agent ${agentId} (work dir: \${WORK_DIR})...`;

  const xcBlock = pm === 'simulator' ? XC_BLOCK : API_PORT_BLOCK;
  // Lifecycle hook (#238): user-owned pre-verify runs before the stage runner,
  // with the same exported contract; a non-zero exit fails verify with attribution.
  const preVerifyHook = lifecycleHookPath(definitionDir, 'pre-verify');

  const shellCommand = `set -euo pipefail
set -a
. ${JSON.stringify(envFile)}
set +a
WORK_DIR=${JSON.stringify(workDir)}
AGENT_ID=${JSON.stringify(String(agentId))}
echo "${banner}" >&2
echo "    Work dir: \${WORK_DIR}" >&2
echo "    Env file: ${envFile}" >&2
if [ -f ${JSON.stringify(registryFile)} ]; then
  echo "    Registry: ${registryFile}" >&2
else
  echo "    Registry: missing (${registryFile})" >&2
fi
echo "    Stages:   ${path.join(definitionDir, 'stages.json')}" >&2
export HAR_HARNESS_DIR=${JSON.stringify(harnessDir)}
export HAR_DEFINITION_DIR=${JSON.stringify(definitionDir)}
export WORK_DIR AGENT_ID
${lineExports}
ENV_FILE=${JSON.stringify(envFile)}
export ENV_FILE
if [ -f ${JSON.stringify(preVerifyHook)} ]; then
  echo "==> Running .har/hooks/pre-verify.sh..." >&2
  (cd "$WORK_DIR" && HAR_HOOK=pre-verify HAR_HOOK_CONTRACT=1 bash ${JSON.stringify(preVerifyHook)}) || {
    hook_code=$?
    echo "ERROR: pre-verify hook failed (exit $hook_code): .har/hooks/pre-verify.sh" >&2
    exit "$hook_code"
  }
fi
${xcBlock}
exec node ${JSON.stringify(resolveVerifyRunner(definitionRoot))} --agent ${agentId}${full ? ' --full' : ''}`;

  return {
    shellCommand,
    cwd: repoRoot,
    env: baseEnv,
  };
}
