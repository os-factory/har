import * as fs from 'fs';
import * as path from 'path';
import { getHarPackageVersion } from '../core/package-version';
import { listSlotRegistryEntries } from '../core/slot-registry';
import { upgradeSlotWarning } from '../core/upgrade-slots';
import { compareSemver } from '../utils/semver';
import { EJECTED_RUNTIME_BUNDLE, EJECTED_RUNTIME_DIR } from './eject';
import { readValidatedHarnessEnv } from './env';
import { getHarnessDir, readManifest } from './manifest';
import { PACKAGE_RUNTIME_KINDS, stagePointsAtLifecycleShim } from './lifecycle-shims';
import { HarnessStage, HarnessStageRegistry, PortLane } from './schema';
import { readAllLineLedgerEntries } from './line-ledger';
import { installedLineScopes, lineScopeClashMessage, readInstalledLineProgram } from './lines';
import { hasVerificationStagesList, readVerifyLineProgram, VERIFY_LINE_ID } from './verify-line';
import {
  findStageOverlayClashes,
  readCommittedStageRegistry,
  readStageOverlay,
  STAGE_OVERLAY_FILE,
  stageOverlayClashMessage,
} from './stages';
import { HAR_LOCAL_DIR, resolveHarPath } from './line-scope';
import { findPhantomVerificationStageIds } from './verification';
import { LIFECYCLE_HOOKS } from '../runtime/hooks';
import { AGENT_ENV_TEMPLATE_VARS, findUnsubstitutedTemplateVars } from '../runtime/agent-env';
import { LEGACY_MACHINERY_FILES } from './migrations';
import { findStaleRunnerCopy, staleRunnerHint } from './stage-runner';
import {
  describeRequirements,
  nodeInstallRemedy,
  NodeToolchainChoice,
  planNodeToolchain,
  PlanNodeToolchainOptions,
  unmetNodeRequirements,
} from './node-toolchain';
import { findPathNode, probeNodeVersion } from '../utils/node-installs';
import { ignoredHarnessPathFix, listHarnessPathsIgnoredByRepo } from '../core/worktree-untracked';

/**
 * `har env doctor` — harness contract validation (#232).
 *
 * Validates the customization surface (harness.env, stages.json, stage
 * scripts, port lanes, slot registry) so a broken adaptation is caught with a
 * specific, actionable message before an agent hits it mid-session.
 */

export type DoctorCheckId =
  | 'cli-version'
  | 'harness-env'
  | 'stages-registry'
  | 'stage-files'
  | 'lifecycle-stages'
  | 'verification-ids'
  | 'port-lanes'
  | 'env-template'
  | 'slot-registry'
  | 'hooks'
  | 'retired-machinery'
  | 'ejected-runtime'
  | 'factory-lines'
  | 'node-toolchain'
  | 'ignored-files'
  /** Added by `core/telemetry-health.ts` for `har env doctor`; runDoctor itself never reports it. */
  | 'telemetry-destinations'
  | 'ingest-destinations';

/** The checks runDoctor evaluates itself. */
type HarnessDoctorCheckId = Exclude<DoctorCheckId, 'telemetry-destinations' | 'ingest-destinations'>;

export type DoctorContract = '1.0' | 'pre-1.0' | 'none';

export interface DoctorFinding {
  check: DoctorCheckId;
  severity: 'error' | 'warning';
  /** File the finding is about, relative to .har/ (or repo root when noted). */
  file?: string;
  /** 1-indexed line when the issue is tied to a line. */
  line?: number;
  message: string;
  /** What to do about it. */
  remedy?: string;
}

export interface DoctorCheck {
  id: DoctorCheckId;
  label: string;
  status: 'pass' | 'warn' | 'fail' | 'skip';
  /** Informational lines (not findings), e.g. the resolved Node constraint. */
  details?: string[];
}

/** What the node-toolchain check resolved (same data on CLI --json and MCP). */
export interface DoctorNodeToolchain {
  /** Combined constraint, e.g. `>=20 (package.json engines.node) and >=22.23.4 (docs/package.json engines.node)`. */
  constraint: string;
  requirements: { source: string; field: string; range: string }[];
  ignored: { source: string; value: string; reason: string }[];
  pathNode: { nodeBin: string; version: string | null } | null;
  /** How the next launch resolves Node. */
  choice: NodeToolchainChoice;
  /** The Node the next launch would pin. */
  nextLaunch: { version: string | null; nodeBin: string; source: string } | null;
  slots: {
    agentId: number;
    envFile: string;
    nodeBin: string;
    version: string | null;
    /**
     * The `node` stage commands actually resolve from the env file's PATH,
     * when it is a different binary than NODE_BIN.
     */
    pathNode?: { nodeBin: string; version: string | null };
    satisfies: boolean;
  }[];
}

export interface DoctorReport {
  /** True when no error-severity findings exist (warnings allowed). */
  ok: boolean;
  /**
   * Which harness.env contract the harness follows. Pre-1.0 harnesses (shell
   * helper functions / port triplets still in harness.env) degrade contract
   * findings to warnings until they migrate (#241); 'none' means no
   * harness.env at all (init not finished).
   */
  contract: DoctorContract;
  checks: DoctorCheck[];
  findings: DoctorFinding[];
  /** Advisory one-liners (never a warning, never the verdict): e.g. how to get the hosted receiver's full experience. */
  hints?: string[];
  /** Present when the harness declares a Node requirement (engines/.nvmrc/…). */
  nodeToolchain?: DoctorNodeToolchain;
}

export interface DoctorOptions {
  /** Node discovery seam (env/HOME/PATH node) for the node-toolchain check — tests. */
  node?: PlanNodeToolchainOptions;
}

/**
 * Every shell script inside .har/ that a user could run or that runs during a
 * lifecycle op: harness-root scripts plus stages/ and hooks/. Paths are
 * relative to the harness dir.
 */
function listHarnessShellScripts(harnessDir: string): string[] {
  const out: string[] = [];
  const push = (dir: string, prefix: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir).sort()) {
      if (!entry.endsWith('.sh')) continue;
      const full = path.join(dir, entry);
      if (!fs.statSync(full).isFile()) continue;
      out.push(prefix ? `${prefix}/${entry}` : entry);
    }
  };
  push(harnessDir, '');
  push(path.join(harnessDir, 'stages'), 'stages');
  push(path.join(harnessDir, 'hooks'), 'hooks');
  return out;
}

const CHECK_LABELS: Record<HarnessDoctorCheckId, string> = {
  'cli-version': 'CLI vs harness writer',
  'harness-env': 'harness.env schema',
  'stages-registry': 'stages.json registry',
  'stage-files': 'stage scripts & commands',
  'lifecycle-stages': 'lifecycle stages (launch/verify/teardown)',
  'verification-ids': 'verificationStages ids',
  'port-lanes': 'infra port lanes',
  'env-template': 'env.template placeholders',
  'slot-registry': 'slot registry worktrees',
  hooks: 'lifecycle hooks (.har/hooks)',
  'retired-machinery': 'no references to retired runtime machinery',
  'ejected-runtime': 'ejected runtime (user-owned)',
  'factory-lines': 'only the verify pipeline joins verify',
  'node-toolchain': 'Node toolchain satisfies engines',
  'ignored-files': 'no HAR files hidden by the repo\'s ignore rules',
};

/** Legacy helper functions whose presence marks a pre-1.0 harness.env. */
const PRE_1_0_FUNCTION_RE =
  /^\s*(har_infra_enabled|har_pg|har_node_[a-z_]+|har_pkg_exec)\s*\(\)/m;
const LEGACY_TRIPLET_RE = /^export\s+HARNESS_[A-Z0-9_]+_PORT_(DEFAULT|SCAN_START|SCAN_END)=/m;

function detectContract(harnessDir: string): DoctorContract {
  const envPath = path.join(harnessDir, 'harness.env');
  if (!fs.existsSync(envPath)) return 'none';
  const content = fs.readFileSync(envPath, 'utf8');
  if (PRE_1_0_FUNCTION_RE.test(content) || LEGACY_TRIPLET_RE.test(content)) {
    return 'pre-1.0';
  }
  return '1.0';
}

/**
 * Resolve the file a stage executes, when it names one. Kind-dispatched
 * lifecycle stages and command stages that run arbitrary shell (e.g. `npm test`)
 * resolve to null and are not file-checked.
 */
function resolveStageFile(repoPath: string, stage: HarnessStage): { rel: string; file: string } | null {
  if (PACKAGE_RUNTIME_KINDS.has(stage.kind) && (!stage.command && !stage.script || stagePointsAtLifecycleShim(stage))) {
    return null;
  }
  // `.har/`-relative; personal (`local/…`) files resolve from the main checkout inside a slot.
  const at = (rel: string) => ({ rel: path.normalize(rel), file: resolveHarPath(repoPath, rel) });
  if (stage.script) return at(stage.script);
  if (stage.command) {
    const first = stage.command.trim().split(/\s+/)[0];
    if (first.startsWith('./.har/')) {
      return at(first.replace(/^\.\/\.har\//, ''));
    }
    if (first.startsWith('.har/')) {
      return at(first.replace(/^\.har\//, ''));
    }
    return null;
  }
  return at(path.join('stages', `${stage.id}.sh`));
}

function checkStatus(findings: DoctorFinding[], id: HarnessDoctorCheckId): DoctorCheck {
  const mine = findings.filter((f) => f.check === id);
  if (mine.some((f) => f.severity === 'error')) return { id, label: CHECK_LABELS[id], status: 'fail' };
  if (mine.length > 0) return { id, label: CHECK_LABELS[id], status: 'warn' };
  return { id, label: CHECK_LABELS[id], status: 'pass' };
}

export function runDoctor(repoPath: string, options: DoctorOptions = {}): DoctorReport {
  const harnessDir = getHarnessDir(repoPath);
  const findings: DoctorFinding[] = [];
  const skipped = new Set<HarnessDoctorCheckId>();

  if (!fs.existsSync(harnessDir)) {
    return {
      ok: false,
      contract: 'none',
      checks: (Object.keys(CHECK_LABELS) as HarnessDoctorCheckId[]).map((id) => ({
        id,
        label: CHECK_LABELS[id],
        status: 'skip',
      })),
      findings: [
        {
          check: 'stages-registry',
          severity: 'error',
          file: '.har',
          message: 'Harness directory .har/ not found',
          remedy: 'Run `har onboard` to scaffold the harness',
        },
      ],
    };
  }

  const contract = detectContract(harnessDir);
  // Pre-1.0 harnesses keep working until they migrate (#241): contract
  // findings degrade to warnings so maintain/launch report instead of block.
  const contractSeverity: 'error' | 'warning' = contract === '1.0' ? 'error' : 'warning';

  // 0. Stale CLI vs a newer harness (#344): one upgrade error, then stop.
  // Missing-stage noise is wrong once the writer is newer than this binary.
  const writerVersion = readManifest(repoPath)?.cliVersion;
  const runningVersion = getHarPackageVersion();
  if (!writerVersion) {
    skipped.add('cli-version');
  }
  if (writerVersion && compareSemver(runningVersion, writerVersion) < 0) {
    const finding: DoctorFinding = {
      check: 'cli-version',
      severity: 'error',
      file: 'manifest.json',
      message: `This harness was written by @osfactory/har ${writerVersion}; you are running ${runningVersion}.`,
      remedy:
        'npm install -g @osfactory/har@latest   (or run the repo\'s local build: node dist/index.js)',
    };
    return {
      ok: false,
      contract,
      checks: (Object.keys(CHECK_LABELS) as HarnessDoctorCheckId[]).map((id) =>
        id === 'cli-version'
          ? { id, label: CHECK_LABELS[id], status: 'fail' as const }
          : { id, label: CHECK_LABELS[id], status: 'skip' as const },
      ),
      findings: [finding],
    };
  }

  // 0b. Newer CLI than the harness writer with slots still running: they keep
  // the old version's launch-time files until relaunched (warning, never fatal).
  const upgradeSlots = upgradeSlotWarning(repoPath, writerVersion, runningVersion);
  if (upgradeSlots) {
    const { lines, slots } = upgradeSlots;
    findings.push({
      check: 'cli-version',
      severity: 'warning',
      file: 'manifest.json',
      // lines: headline, one per slot, then the guidance.
      message: lines.slice(0, 1 + slots.length).map((line) => line.trim()).join(' '),
      remedy: lines.slice(1 + slots.length).join(' '),
    });
  }

  // 1. harness.env against HarnessEnvSchema
  const envValidation = readValidatedHarnessEnv(repoPath);
  let portLanes: Record<string, PortLane> = {};
  if (!envValidation) {
    findings.push({
      check: 'harness-env',
      severity: 'error',
      file: 'harness.env',
      message: 'harness.env not found',
      remedy: 'Run `har env maintain` to regenerate it from the template',
    });
  } else {
    portLanes = envValidation.portLanes;
    for (const issue of envValidation.issues) {
      findings.push({
        check: 'harness-env',
        severity: issue.severity === 'error' ? contractSeverity : 'warning',
        file: 'harness.env',
        line: issue.line,
        message: issue.message,
        remedy:
          contract === 'pre-1.0'
            ? 'Pre-1.0 harness — run `har env maintain` to generate the MIGRATE prompt, then `har env maintain --migrate`'
            : undefined,
      });
    }
  }

  // 2. stages.json parses against the registry schema
  let registry: HarnessStageRegistry | null = null;
  try {
    const stagesPath = path.join(harnessDir, 'stages.json');
    if (fs.existsSync(stagesPath)) {
      // The registry schema is deliberately lenient (defaults + passthrough),
      // so a structurally gutted stages.json would otherwise parse as empty.
      const raw = JSON.parse(fs.readFileSync(stagesPath, 'utf8'));
      if (typeof raw !== 'object' || raw === null || !Array.isArray(raw.stages)) {
        throw new Error('stages.json has no `stages` array — the registry is structurally invalid');
      }
    }
    registry = readCommittedStageRegistry(repoPath);
    if (registry.stages.length === 0) {
      findings.push({
        check: 'stages-registry',
        severity: contractSeverity,
        file: 'stages.json',
        message: 'No stages registered',
        remedy: 'Run `har env maintain` to restore the default stages',
      });
    }
  } catch (err) {
    // Corrupt/unparseable stages.json breaks every surface — always an error.
    findings.push({
      check: 'stages-registry',
      severity: 'error',
      file: 'stages.json',
      message: err instanceof Error ? err.message : String(err),
      remedy: 'Fix .har/stages.json or restore it from git, then re-run `har env doctor`',
    });
    skipped.add('stage-files');
    skipped.add('lifecycle-stages');
    skipped.add('verification-ids');
  }

  // 2b. Personal stage overlay (.har/local/stages.json, gitignored): valid,
  // no id shared with the committed registry, never on the verify plan.
  let overlayStages: HarnessStage[] = [];
  try {
    overlayStages = readStageOverlay(repoPath)?.stages ?? [];
  } catch (err) {
    findings.push({
      check: 'stages-registry',
      severity: 'error',
      file: STAGE_OVERLAY_FILE,
      message: err instanceof Error ? err.message : String(err),
      remedy: `Fix .har/${STAGE_OVERLAY_FILE} (it holds personal pipeline stages only) or delete it and reinstall your personal pipelines`,
    });
  }
  if (registry && overlayStages.length > 0) {
    const clashes = findStageOverlayClashes(registry, { version: '1', stages: overlayStages });
    if (clashes.length > 0) {
      findings.push({
        check: 'stages-registry',
        severity: 'error',
        file: STAGE_OVERLAY_FILE,
        message: stageOverlayClashMessage(clashes),
        remedy: `Remove the duplicate from .har/${STAGE_OVERLAY_FILE} or from .har/stages.json`,
      });
      overlayStages = overlayStages.filter((s) => !clashes.includes(s.id));
    }
    const overlayIds = new Set(overlayStages.map((s) => s.id));
    for (const id of registry.verificationStages ?? []) {
      if (overlayIds.has(id)) {
        findings.push({
          check: 'factory-lines',
          severity: 'error',
          file: 'stages.json',
          message: `verificationStages lists \`${id}\`, a personal stage from .har/${STAGE_OVERLAY_FILE}`,
          remedy: `Remove \`${id}\` from verificationStages — personal stages never run on verify, and teammates do not have them`,
        });
      }
    }
  }
  if (registry) {
    for (const stage of registry.stages) {
      if ((stage.script ?? '').replace(/^\.\//, '').startsWith(`${HAR_LOCAL_DIR}/`)) {
        findings.push({
          check: 'factory-lines',
          severity: 'warning',
          file: 'stages.json',
          message: `committed stage \`${stage.id}\` runs ${stage.script}, a gitignored personal script — teammates do not have it`,
          remedy: `Reinstall the personal pipeline (\`har pipeline add <id> --personal --force\`) to move the stage to .har/${STAGE_OVERLAY_FILE}, then commit .har/stages.json`,
        });
      }
    }
  }

  if (registry) {
    // 3. Every registered stage's script/command file exists and is executable
    // (committed stages plus this machine's personal overlay).
    for (const stage of [...registry.stages, ...overlayStages]) {
      const resolvedFile = resolveStageFile(repoPath, stage);
      if (!resolvedFile) continue;
      const { rel, file } = resolvedFile;
      if (!fs.existsSync(file)) {
        findings.push({
          check: 'stage-files',
          severity: contractSeverity,
          file: rel,
          message: `Stage \`${stage.id}\` points at ${rel}, which does not exist`,
          remedy: `Restore .har/${rel} or remove/fix the \`${stage.id}\` entry in stages.json`,
        });
        continue;
      }
      if (rel.endsWith('.sh') && !(fs.statSync(file).mode & 0o111)) {
        findings.push({
          check: 'stage-files',
          severity: 'warning',
          file: rel,
          message: `Stage \`${stage.id}\` script ${rel} is not executable`,
          remedy: `chmod +x .har/${rel}`,
        });
      }
    }

    // 4. Required lifecycle stages resolve
    for (const kind of ['launch', 'verify', 'teardown'] as const) {
      const stage = registry.stages.find((s) => s.kind === kind);
      if (!stage) {
        findings.push({
          check: 'lifecycle-stages',
          severity: contractSeverity,
          file: 'stages.json',
          message: `No stage of kind \`${kind}\` is registered — \`har env ${kind}\` cannot run`,
          remedy: 'Run `har env maintain` to restore the default lifecycle stages',
        });
        continue;
      }
      const resolvedFile = resolveStageFile(repoPath, stage);
      if (resolvedFile && !fs.existsSync(resolvedFile.file)) {
        findings.push({
          check: 'lifecycle-stages',
          severity: contractSeverity,
          file: resolvedFile.rel,
          message: `Lifecycle stage \`${stage.id}\` (${kind}) points at a missing file`,
          remedy: `Restore .har/${resolvedFile.rel} or fix the \`${stage.id}\` entry in stages.json`,
        });
      }
    }

    // 5. verificationStages is a fully resolvable namespace
    for (const id of findPhantomVerificationStageIds(registry)) {
      findings.push({
        check: 'verification-ids',
        severity: contractSeverity,
        file: 'stages.json',
        message: `verificationStages id \`${id}\` does not resolve to a registered runnable stage`,
        remedy: `Register a stage with id \`${id}\` (har plugin create ${id}, or a command stage in .har/stages.json) or remove it from verificationStages`,
      });
    }

    // HAR now runs verify from the `verify` pipeline (BE-3859): maintain moves the list there.
    if (contract === '1.0' && Array.isArray(registry.verificationStages)) {
      findings.push({
        check: 'verification-ids',
        severity: 'warning',
        file: 'stages.json',
        message: 'stages.json still lists verificationStages; HAR now runs verify from the verify pipeline',
        remedy: 'Run `har env maintain` to move the list to the required verify pipeline (.har/lines/verify/), then commit .har/',
      });
    }
  }

  // 6. Port lanes are coherent
  const laneEntries = Object.entries(portLanes);
  for (const [service, lane] of laneEntries) {
    if (lane.default < lane.scanStart || lane.default > lane.scanEnd) {
      findings.push({
        check: 'port-lanes',
        severity: 'warning',
        file: 'harness.env',
        message: `Port lane \`${service}\` default ${lane.default} is outside its scan range ${lane.scanStart}-${lane.scanEnd}`,
        remedy: 'Adjust HARNESS_INFRA_PORT_LANES so the default falls inside the scan range',
      });
    }
  }
  for (let i = 0; i < laneEntries.length; i++) {
    for (let j = i + 1; j < laneEntries.length; j++) {
      const [aName, a] = laneEntries[i];
      const [bName, b] = laneEntries[j];
      if (a.scanStart <= b.scanEnd && b.scanStart <= a.scanEnd) {
        findings.push({
          check: 'port-lanes',
          severity: contractSeverity,
          file: 'harness.env',
          message: `Port lanes \`${aName}\` (${a.scanStart}-${a.scanEnd}) and \`${bName}\` (${b.scanStart}-${b.scanEnd}) overlap — parallel slots would collide`,
          remedy: 'Give each service a disjoint scan range in HARNESS_INFRA_PORT_LANES',
        });
      }
    }
  }

  // 6b. env.template placeholders (#361): launch runs envsubst over the
  // launch-time vars only; every other reference — and any `${VAR…}` with
  // shell parameter syntax — is copied verbatim into .env.agent.<id>.
  // Warn (not error) so existing adapted harnesses keep launching.
  const envTemplatePath = path.join(harnessDir, 'env.template');
  if (!fs.existsSync(envTemplatePath)) {
    skipped.add('env-template');
  } else {
    const allowed = new Set<string>(AGENT_ENV_TEMPLATE_VARS);
    const allowedVars = AGENT_ENV_TEMPLATE_VARS.join(', ');
    const template = fs.readFileSync(envTemplatePath, 'utf8');
    for (const { name, reason, lines } of findUnsubstitutedTemplateVars(template)) {
      const rest = lines.slice(1);
      const more = rest.length
        ? ` (also line${rest.length > 1 ? 's' : ''} ${rest.join(', ')})`
        : '';
      const literalDollar =
        'A literal `$` cannot be written in env.template: envsubst has no escape and keeps `\\$` as-is';
      findings.push({
        check: 'env-template',
        severity: 'warning',
        file: 'env.template',
        line: lines[0],
        message:
          reason === 'parameter-syntax'
            ? `\${${name}…} uses shell parameter syntax, which launch never expands — ` +
              `the whole reference is written literally to .env.agent.<id>${more}`
            : `\${${name}} is not substituted at launch and will be written literally ` +
              `to .env.agent.<id>${more}`,
        remedy:
          reason === 'parameter-syntax' && allowed.has(name)
            ? `Write a plain \${${name}}; :- / :? / # / % are not supported by envsubst`
            : `Use one of ${allowedVars} (plain \${NAME}, no modifiers), or hard-code the value ` +
              `(variables in harness.env are not substituted into env.template). ${literalDollar}`,
      });
    }
  }

  // 7. Ejected runtime (#239 / #314): the vendored bundle must exist.
  // Invocation is `har env …` or `node .har/runtime/har.cjs env …`.
  const manifest = readManifest(repoPath);
  if (!manifest?.ejected) {
    skipped.add('ejected-runtime');
  } else {
    const runtimeRel = path.join(EJECTED_RUNTIME_DIR, EJECTED_RUNTIME_BUNDLE);
    const runtimePath = path.join(harnessDir, runtimeRel);
    if (!fs.existsSync(runtimePath)) {
      findings.push({
        check: 'ejected-runtime',
        severity: 'error',
        file: runtimeRel,
        message: `Harness is ejected but the vendored runtime .har/${runtimeRel} is missing`,
        remedy: 'Restore it from git, re-run `har env eject`, or return to the packaged runtime with `har env adopt`',
      });
    }
  }

  // 8. Slot registry entries point at existing worktrees
  for (const entry of listSlotRegistryEntries(repoPath)) {
    if (entry.status === 'completed') continue;
    const dir = entry.worktreePath ?? entry.workDir;
    if (dir && !fs.existsSync(dir)) {
      findings.push({
        check: 'slot-registry',
        severity: 'warning',
        file: `slots/agent-${entry.agentId}.json`,
        message: `Slot ${entry.agentId} (${entry.status}) points at a missing worktree: ${dir}`,
        remedy: `Run \`har env teardown ${entry.agentId}\` (or \`har env cleanup\`) to clear the stale session`,
      });
    }
  }

  // 8. Lifecycle hooks (#238): user-owned scripts — validated for shape only
  // (recognized name, executable), never compared against templates.
  const hooksDir = path.join(harnessDir, 'hooks');
  if (fs.existsSync(hooksDir)) {
    for (const file of fs.readdirSync(hooksDir).sort()) {
      const full = path.join(hooksDir, file);
      if (!fs.statSync(full).isFile() || !file.endsWith('.sh')) continue;
      if (!(LIFECYCLE_HOOKS as readonly string[]).includes(file.replace(/\.sh$/, ''))) {
        findings.push({
          check: 'hooks',
          severity: 'warning',
          file: `hooks/${file}`,
          message: `hooks/${file} is not a recognized lifecycle hook (expected one of: ${LIFECYCLE_HOOKS.map((h) => `${h}.sh`).join(', ')})`,
          remedy: 'Rename it to a supported hook, or keep helper scripts outside .har/hooks/',
        });
        continue;
      }
      if (!(fs.statSync(full).mode & 0o111)) {
        findings.push({
          check: 'hooks',
          severity: 'warning',
          file: `hooks/${file}`,
          message: `Hook hooks/${file} is not executable`,
          remedy: `chmod +x .har/hooks/${file}`,
        });
      }
    }
  }

  // 9. Retired machinery references (#297): the 1.0 migration deletes the
  // pre-1.0 runtime bash, so any surviving script that still sources it is a
  // script that will fail the moment someone runs it. This is exactly how a
  // vendored attach.sh shipped broken through the #242 dogfood migration —
  // nothing in the contract asked the question.
  for (const rel of listHarnessShellScripts(harnessDir)) {
    const full = path.join(harnessDir, rel);
    let content: string;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    for (const machinery of LEGACY_MACHINERY_FILES) {
      if (fs.existsSync(path.join(harnessDir, machinery))) continue; // still present — not retired here
      const base = machinery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const loadRe = new RegExp(
        `(?:\\bsource\\b|\\bbash\\b|\\bexec\\b|(?:^|[;&|(])\\s*\\.\\s)[^\\n#]*${base}`,
      );
      const lines = content.split('\n');
      const idx = lines.findIndex((line) => !/^\s*#/.test(line) && loadRe.test(line));
      if (idx === -1) continue;
      findings.push({
        check: 'retired-machinery',
        severity: 'error',
        file: rel,
        line: idx + 1,
        message: `${rel} loads .har/${machinery}, which 1.0 retired and this harness no longer has`,
        remedy:
          'Rewrite the script against the 1.0 stage surface (WORK_DIR, ENV_FILE, AGENT_ID and the slot env file are already exported), or run `har env maintain --migrate`',
      });
      break; // one finding per script is enough to act on
    }
  }

  // Verification pipelines (#304): a line registers stages but must never put them on
  // the verify plan. A hand edit (or a bad bundle) that leaks one there turns
  // an opt-in station gate into a tax on every `verify --full` — the exact
  // failure mode the separate bundle kind exists to prevent. The verify plan
  // is the verificationStages list, or the `verify` pipeline's gate when the repo
  // has no list: only the `verify` pipeline itself joins verify.
  // Team (.har/lines.json) and personal (.har/local/lines.json) ledgers alike.
  const lineEntries = readAllLineLedgerEntries(repoPath);
  if (lineEntries.length > 0) {
    const onList = registry ? hasVerificationStagesList(registry) : false;
    const verifyPlanIds = onList
      ? (registry?.verificationStages ?? [])
      : (readVerifyLineProgram(repoPath)?.gate.stages.map((stage) => stage.id) ?? []);
    const verifyPlanName = onList ? 'verificationStages' : "the verify pipeline's gate (.har/lines/verify/line.json)";
    const registeredIds = new Set(
      [...(registry?.stages ?? []), ...overlayStages].map((stage) => stage.id),
    );
    // CI sees only the committed registry, never the personal overlay.
    const committedIds = new Set((registry?.stages ?? []).map((stage) => stage.id));
    const reportedClashes = new Set<string>();

    for (const line of lineEntries) {
      if (installedLineScopes(repoPath, line.id).length > 1) {
        if (!reportedClashes.has(line.id)) {
          reportedClashes.add(line.id);
          findings.push({
            check: 'factory-lines',
            severity: 'error',
            file: line.programPath,
            message: lineScopeClashMessage(line.id),
            remedy: `Delete the copy you do not want (team: .har/lines/${line.id}, personal: .har/local/lines/${line.id}) and its ledger entry`,
          });
        }
        continue;
      }

      for (const stageId of line.id === VERIFY_LINE_ID ? [] : line.stageIds) {
        if (verifyPlanIds.includes(stageId)) {
          findings.push({
            check: 'factory-lines',
            severity: 'error',
            file: onList ? 'stages.json' : 'lines/verify/line.json',
            message: `pipeline "${line.id}" stage "${stageId}" is in ${verifyPlanName}`,
            remedy: `Remove it from ${verifyPlanName} — pipeline gate stages run via \`har pipeline gate <station>\`. If it must gate every verify, ship it as a verification plugin instead.`,
          });
        }
      }

      const ledgerFile = line.scope === 'personal' ? '.har/local/lines.json' : '.har/lines.json';
      // Required lines (BE-3803): CI checks them, so the policy must be one CI can see and satisfy.
      if (line.required && line.scope === 'personal') {
        findings.push({
          check: 'factory-lines',
          severity: 'error',
          file: ledgerFile,
          message: `personal pipeline "${line.id}" is marked required — only team pipelines can be required (CI and teammates cannot see it)`,
          remedy: `Share it with \`har pipeline promote ${line.id}\` and then \`har pipeline require ${line.id}\`, or drop "required" from ${ledgerFile}`,
        });
      }
      const program = readInstalledLineProgram(repoPath, line.id, line.scope);
      if (!program) {
        findings.push({
          check: 'factory-lines',
          // BE-4015: without the verify pipeline, verify has nothing to run.
          severity: line.id === VERIFY_LINE_ID && line.scope === 'team' ? 'error' : 'warning',
          file: line.programPath,
          message: `pipeline "${line.id}" is in ${ledgerFile} but its program is missing or invalid${line.id === VERIFY_LINE_ID && line.scope === 'team' ? ', so verify runs no stage' : ''}`,
          remedy: `Reinstall it (\`har pipeline add ${line.id}${line.scope === 'personal' ? ' --personal' : ''}\`) or drop the entry from ${ledgerFile}`,
        });
        continue;
      }

      // Gate stages up to the required station must be runnable — a required
      // gate that cannot run can never be attested. Later ones stay a warning.
      const stationIndex = new Map(program.stations.map((s, i) => [s.id, i]));
      const requiredIndex =
        line.required && line.scope === 'team' ? stationIndex.get(line.required.station) : undefined;
      if (line.required && line.scope === 'team' && requiredIndex === undefined) {
        findings.push({
          check: 'factory-lines',
          severity: 'error',
          file: ledgerFile,
          message: `pipeline "${line.id}" is required up to station "${line.required.station}", which its program does not have (stations: ${program.stations.map((s) => s.id).join(', ')})`,
          remedy: `Re-run \`har pipeline require ${line.id} --station <station>\` with an existing station, or \`har pipeline unrequire ${line.id}\``,
        });
      }

      for (const gateStage of program.gate.stages) {
        const from = stationIndex.get(gateStage.fromStation);
        const blocksRequired = requiredIndex !== undefined && from !== undefined && from <= requiredIndex;
        if (!(blocksRequired ? committedIds : registeredIds).has(gateStage.id)) {
          findings.push({
            check: 'factory-lines',
            severity: blocksRequired ? 'error' : 'warning',
            file: line.programPath,
            message: blocksRequired
              ? `required pipeline "${line.id}" gate stage "${gateStage.id}" (from ${gateStage.fromStation}, required up to ${line.required?.station}) is not registered in the committed .har/stages.json`
              : `pipeline "${line.id}" gate stage "${gateStage.id}" (from ${gateStage.fromStation}) is not registered in stages.json`,
            remedy:
              'Install the plugin that provides it, add it to the pipeline bundle, or drop the gate tag',
          });
        }
      }
    }
  }

  // HAR files the repo's own ignore rules hide are never committed, so slots
  // and teammates never get them (BE-4015).
  for (const hidden of listHarnessPathsIgnoredByRepo(repoPath)) {
    findings.push({
      check: 'ignored-files',
      severity: 'error',
      file: hidden.path,
      message: `${hidden.path} is hidden by "${hidden.pattern}" (${hidden.source}:${hidden.line}), so git never commits it and a slot starts without it`,
      remedy: `${ignoredHarnessPathFix(hidden)} Then commit it.`,
    });
  }

  // 13. Node toolchain vs the harness's declared Node requirements.
  const nodeToolchain = checkNodeToolchain(repoPath, findings, options.node ?? {});
  if (!nodeToolchain) skipped.add('node-toolchain');

  const checks: DoctorCheck[] = (Object.keys(CHECK_LABELS) as HarnessDoctorCheckId[]).map((id) =>
    skipped.has(id) ? { id, label: CHECK_LABELS[id], status: 'skip' as const } : checkStatus(findings, id),
  );
  if (nodeToolchain) {
    const check = checks.find((c) => c.id === 'node-toolchain');
    if (check) check.details = nodeToolchainDetails(nodeToolchain);
  }

  // Advisory: a stage-runner copy in .har/lib/ that verify no longer runs.
  const runnerHint = staleRunnerHint(findStaleRunnerCopy(repoPath));

  return {
    ok: !findings.some((f) => f.severity === 'error'),
    contract,
    checks,
    findings,
    ...(runnerHint ? { hints: [runnerHint] } : {}),
    ...(nodeToolchain ? { nodeToolchain } : {}),
  };
}

/** Unquote a `KEY=value` line written by quoteEnvValue (single-quote style). */
function readEnvFileValue(envFile: string, key: string): string | null {
  let content: string;
  try {
    content = fs.readFileSync(envFile, 'utf8');
  } catch {
    return null;
  }
  let value: string | null = null;
  for (const line of content.split('\n')) {
    const m = line.match(new RegExp(`^(?:export\\s+)?${key}=(.*)$`));
    if (!m) continue;
    let raw = m[1].trim();
    if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
      raw = raw.slice(1, -1).replace(/'\\''/g, "'");
    } else if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
      raw = raw.slice(1, -1);
    }
    value = raw; // last assignment wins, as when sourced
  }
  return value;
}

function sameFile(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return a === b;
  }
}

function checkNodeToolchain(
  repoPath: string,
  findings: DoctorFinding[],
  options: PlanNodeToolchainOptions,
): DoctorNodeToolchain | null {
  const plan = planNodeToolchain(repoPath, options);
  const reqs = plan.requirements.requirements;
  if (reqs.length === 0) return null;
  const constraint = describeRequirements(reqs);

  if (plan.choice === 'unsatisfied') {
    findings.push({
      check: 'node-toolchain',
      severity: 'warning',
      message: plan.summary,
      remedy: plan.remedy,
    });
  }

  const pinned = plan.choice === 'pinned' || plan.choice === 'path' ? plan.node : null;
  const slots: DoctorNodeToolchain['slots'] = [];
  for (const entry of listSlotRegistryEntries(repoPath)) {
    if (entry.status === 'completed' || !entry.workDir) continue;
    const envFile = path.join(entry.workDir, `.env.agent.${entry.agentId}`);
    const nodeBin = readEnvFileValue(envFile, 'NODE_BIN');
    if (!nodeBin || !path.isAbsolute(nodeBin)) continue;
    const version = probeNodeVersion(nodeBin);
    const unmet = version ? unmetNodeRequirements(version, reqs) : reqs;
    // Stage commands run a bare `node` off the env file's PATH, not NODE_BIN:
    // a hand-edited env file can pin one and still run the other.
    const envPath = readEnvFileValue(envFile, 'PATH');
    const pathBin = envPath ? findPathNode({ PATH: envPath }) : null;
    const stageNode =
      pathBin && !sameFile(pathBin, nodeBin) ? { nodeBin: pathBin, version: probeNodeVersion(pathBin) } : null;
    const stageUnmet = stageNode
      ? stageNode.version
        ? unmetNodeRequirements(stageNode.version, reqs)
        : reqs
      : [];
    slots.push({
      agentId: entry.agentId,
      envFile,
      nodeBin,
      version,
      ...(stageNode ? { pathNode: stageNode } : {}),
      satisfies: unmet.length === 0 && stageUnmet.length === 0,
    });
    if (unmet.length === 0 && stageUnmet.length === 0) continue;
    const envRel = path.relative(repoPath, envFile) || envFile;
    const edit =
      pinned && pinned.source !== 'path'
        ? `, or edit ${envFile}: set NODE_BIN=${pinned.nodeBin}, NPM_BIN=${path.join(pinned.binDir, 'npm')} and prepend ${pinned.binDir}: to PATH`
        : pinned
          ? `, or edit ${envFile}: set NODE_BIN=${pinned.nodeBin}`
          : '';
    const message =
      unmet.length > 0
        ? `Slot ${entry.agentId} pins node ${version ?? `of unknown version (${nodeBin})`}, which does not satisfy ${describeRequirements(unmet)}`
        : `Slot ${entry.agentId} pins NODE_BIN ${version ?? nodeBin}, but its PATH resolves \`node\` to ${stageNode?.version ?? 'an unknown version'} (${stageNode?.nodeBin}), which does not satisfy ${describeRequirements(stageUnmet)} — stage commands run that one`;
    findings.push({
      check: 'node-toolchain',
      severity: 'warning',
      file: envRel.startsWith('..') ? envFile : envRel,
      message,
      remedy: pinned
        ? `Relaunch the slot (\`har env complete ${entry.agentId}\` / \`teardown\`, then \`har env launch ${entry.agentId}\`) so it pins ${pinned.version ?? pinned.nodeBin}${edit}`
        : nodeInstallRemedy(reqs),
    });
  }

  return {
    constraint,
    requirements: reqs.map((r) => ({ source: r.source, field: r.field, range: r.range })),
    ignored: plan.requirements.ignored,
    pathNode: plan.pathNode,
    choice: plan.choice,
    nextLaunch: plan.node ? { version: plan.node.version, nodeBin: plan.node.nodeBin, source: plan.node.source } : null,
    slots,
  };
}

function nodeToolchainDetails(node: DoctorNodeToolchain): string[] {
  const lines = [`constraint: ${node.constraint}`];
  for (const ignored of node.ignored) {
    lines.push(`ignored: ${ignored.source} "${ignored.value}" (${ignored.reason})`);
  }
  lines.push(
    node.pathNode
      ? `PATH node: ${node.pathNode.version ?? 'unknown version'} (${node.pathNode.nodeBin})`
      : 'PATH node: none',
  );
  if (node.nextLaunch && node.choice !== 'unsatisfied') {
    lines.push(
      `next launch pins: ${node.nextLaunch.version ?? 'unknown version'} (${node.nextLaunch.source}, ${node.nextLaunch.nodeBin})`,
    );
  } else {
    lines.push('next launch pins: nothing satisfies — keeps the PATH node');
  }
  for (const slot of node.slots) {
    const onPath = slot.pathNode
      ? `; PATH node ${slot.pathNode.version ?? 'unknown'} (${slot.pathNode.nodeBin})`
      : '';
    lines.push(
      `slot ${slot.agentId}: node ${slot.version ?? 'unknown'} ${slot.satisfies ? '✓' : '✗'} (${slot.nodeBin}${onPath})`,
    );
  }
  return lines;
}

const STATUS_SYMBOL: Record<DoctorCheck['status'], string> = {
  pass: '✓',
  warn: '⚠',
  fail: '✗',
  skip: '−',
};

/** Render a doctor report as a human-readable pass/fail summary. */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  for (const check of report.checks) {
    lines.push(`${STATUS_SYMBOL[check.status]} ${check.label}`);
    for (const detail of check.details ?? []) lines.push(`    · ${detail}`);
    for (const finding of report.findings.filter((f) => f.check === check.id)) {
      const where = finding.file
        ? ` [${finding.file}${finding.line !== undefined ? `:${finding.line}` : ''}]`
        : '';
      lines.push(`    ${finding.severity === 'error' ? 'ERROR' : 'warn '}${where} ${finding.message}`);
      if (finding.remedy) lines.push(`      → ${finding.remedy}`);
    }
  }
  if (report.contract !== '1.0') {
    lines.push(
      report.contract === 'pre-1.0'
        ? 'Contract: pre-1.0 harness — contract findings reported as warnings until migrated (`har env maintain` → MIGRATE-PROMPT.md → `--migrate`).'
        : 'Contract: no harness.env found.',
    );
  }
  for (const hint of report.hints ?? []) lines.push(`hint: ${hint}`);
  lines.push(report.ok ? 'Doctor: PASS' : 'Doctor: FAIL');
  return lines.join('\n');
}

/**
 * One-line doctor summary for auto-runs inside maintain/launch; null when
 * there is nothing worth reporting.
 */
export function summarizeDoctorReport(report: DoctorReport): string | null {
  const errors = report.findings.filter((f) => f.severity === 'error').length;
  const warnings = report.findings.filter((f) => f.severity === 'warning').length;
  if (errors === 0 && warnings === 0) return null;
  const parts: string[] = [];
  if (errors) parts.push(`${errors} error${errors === 1 ? '' : 's'}`);
  if (warnings) parts.push(`${warnings} warning${warnings === 1 ? '' : 's'}`);
  return `doctor: ${parts.join(', ')} — run \`har env doctor\` for the full report`;
}
