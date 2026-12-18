import * as fs from 'fs';
import * as path from 'path';
import { cumulativeGateStages, lineProgramPathRel, listInstalledLineIds, readInstalledLineProgram } from './lines';
import { readLineLedger, writeLineLedger } from './line-ledger';
import { getVerificationStageIds, readCommittedStageRegistry } from './stages';
import {
  LINE_BUNDLE_KIND,
  LINE_CONTRACT_VERSION,
  LineManifestSchema,
  LineProgramSchema,
  type HarnessStageRegistry,
  type LineProgram,
} from './schema';

/**
 * The `verify` pipeline (BE-3857, BE-3858): in a repo without `verificationStages`,
 * `har env verify` runs this team line's gate — up to `quick` by default, up
 * to `full` with `--full`. Repos that still list `verificationStages` keep
 * running that list, unchanged.
 */
export const VERIFY_LINE_ID = 'verify';
export const VERIFY_QUICK_STATION = 'quick';
export const VERIFY_FULL_STATION = 'full';

export interface VerifyLinePlan {
  lineId: string;
  /** Station verify runs up to. */
  station: string;
  /** Registered stage ids the station's cumulative gate requires, in gate order. */
  stageIds: string[];
}

/** The team `verify` pipeline's program, when it is installed and readable. */
export function readVerifyLineProgram(repoPath: string): LineProgram | null {
  try {
    return readInstalledLineProgram(repoPath, VERIFY_LINE_ID, 'team');
  } catch {
    return null;
  }
}

/**
 * The station a verify runs up to: `quick`/`full` when the line has them,
 * else its first (quick) or last (full) station.
 */
export function verifyLineStation(program: LineProgram, full: boolean): string {
  const ids = program.stations.map((s) => s.id);
  const named = full ? VERIFY_FULL_STATION : VERIFY_QUICK_STATION;
  if (ids.includes(named)) return named;
  return full ? ids[ids.length - 1] : ids[0];
}

/** Whether the registry still carries the legacy `verificationStages` list (even an empty one). */
export function hasVerificationStagesList(registry: HarnessStageRegistry): boolean {
  return Array.isArray(registry.verificationStages);
}

/**
 * What `har env verify [--full]` runs from the `verify` pipeline, or undefined when
 * verify runs `verificationStages` instead (the repo lists them, or has no
 * `verify` pipeline). `repoPath` is the definition root whose `.har/` is verified.
 */
export function resolveVerifyLinePlan(repoPath: string, options: { full: boolean }): VerifyLinePlan | undefined {
  const program = readVerifyLineProgram(repoPath);
  if (!program) return undefined;
  try {
    if (hasVerificationStagesList(readCommittedStageRegistry(repoPath))) return undefined;
  } catch {
    // No readable stages.json: verify reports that on its own.
    return undefined;
  }
  const station = verifyLineStation(program, options.full);
  const stageIds = [...new Set(cumulativeGateStages(program, station).map((stage) => stage.id))];
  return { lineId: program.id, station, stageIds };
}

/**
 * The registry as the verify engine and proofs see it: with `verificationStages`
 * filled from the `verify` pipeline's full station when the repo has the line
 * instead of the list. A registry that lists `verificationStages` is returned
 * as is.
 */
export function withVerifyLinePlan(registry: HarnessStageRegistry, repoPath: string): HarnessStageRegistry {
  if (hasVerificationStagesList(registry)) return registry;
  const plan = resolveVerifyLinePlan(repoPath, { full: true });
  return plan ? { ...registry, verificationStages: plan.stageIds } : registry;
}

/** The stage ids full verify runs: the `verify` pipeline's full station, else `verificationStages`. */
export function getVerifyStageIds(repoPath: string): string[] {
  const plan = resolveVerifyLinePlan(repoPath, { full: true });
  return plan ? plan.stageIds : getVerificationStageIds(repoPath);
}

/**
 * The lines a command picks from when `--pipeline` is omitted: every installed
 * line except `verify`, which every onboarded repo has — so "the only line"
 * still means the repo's own line. `verify` counts only when it is the sole line.
 */
export function listImplicitLineIds(repoPath: string): string[] {
  const ids = listInstalledLineIds(repoPath);
  const own = ids.filter((id) => id !== VERIFY_LINE_ID);
  return own.length > 0 ? own : ids;
}

type VerifyGateStage = LineProgram['gate']['stages'][number];

const VERIFY_LINE_README = `# verify

The checks \`har env verify\` runs. This repository has this line instead of a
\`verificationStages\` list in \`.har/stages.json\`.

- \`quick\`: what \`har env verify <id>\` runs.
- \`full\`: everything in \`quick\` plus the rest. \`har env verify <id> --full\`
  runs it, then every other required line.

The pipeline is required up to \`full\`, so the commit gate refuses a change until
it has passed on exactly that change.

The stages themselves (commands, scripts) are defined in \`.har/stages.json\`.
\`line.json\` lists which ones run and from which station:
\`gate.stages[].fromStation\`. To add a check, register the stage in
\`.har/stages.json\`, then add \`{ "id": "<stage>", "fromStation": "full" }\`
to \`gate.stages\`. \`har env add-plugin\` does that for you.
`;

/**
 * Write the team \`verify\` line (\`.har/lines/verify/\`) with the given gate,
 * record it in \`.har/lines.json\` and require it up to \`full\`. Overwrites the
 * line's files: callers check that it does not exist yet.
 */
export function writeVerifyLine(repoPath: string, gate: VerifyGateStage[]): void {
  const program = LineProgramSchema.parse({
    contractVersion: LINE_CONTRACT_VERSION,
    id: VERIFY_LINE_ID,
    title: 'Verify',
    description: 'The checks har env verify runs: quick by default, full with --full. Required up to full.',
    stations: [
      { id: VERIFY_QUICK_STATION, title: 'Quick checks', description: 'What har env verify runs.' },
      {
        id: VERIFY_FULL_STATION,
        title: 'Full verification',
        description: 'Everything in quick plus the rest: what har env verify --full and the commit gate need.',
      },
    ],
    gate: { cumulative: true, optInEnv: null, stages: gate },
    handoff: { autonomousShip: false, waitFor: 'human review before merge or release' },
  });
  const manifest = LineManifestSchema.parse({
    kind: LINE_BUNDLE_KIND,
    id: VERIFY_LINE_ID,
    title: program.title,
    program: 'line.json',
    docsPath: `.har/lines/${VERIFY_LINE_ID}/README.md`,
  });
  const programPathRel = lineProgramPathRel(VERIFY_LINE_ID, 'team');
  const lineDir = path.dirname(path.join(repoPath, programPathRel));
  fs.mkdirSync(lineDir, { recursive: true });
  fs.writeFileSync(path.join(lineDir, 'line.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(lineDir, 'line.json'), `${JSON.stringify(program, null, 2)}\n`);
  fs.writeFileSync(path.join(lineDir, 'README.md'), VERIFY_LINE_README);

  const ledger = readLineLedger(repoPath, 'team') ?? { version: '1' as const, lines: [] };
  const entry = {
    id: VERIFY_LINE_ID,
    source: 'local' as const,
    spec: VERIFY_LINE_ID,
    stageIds: [],
    programPath: programPathRel,
    installedAt: new Date().toISOString(),
    required: { station: VERIFY_FULL_STATION },
  };
  writeLineLedger(
    repoPath,
    { ...ledger, lines: [...ledger.lines.filter((line) => line.id !== VERIFY_LINE_ID), entry] },
    'team',
  );
}

/**
 * Add stages to the \`verify\` line's gate (\`har env add-plugin\` in a repo with
 * the line): tier \`quick\` from \`quick\`, the rest from \`full\`, after the
 * stages already there. Ids already in the gate are kept as they are. Returns
 * false when the repo has no \`verify\` line.
 */
export function addVerifyLineStages(
  repoPath: string,
  stages: Array<{ id: string; tier?: 'quick' | 'full' }>,
): boolean {
  const programPath = path.join(repoPath, lineProgramPathRel(VERIFY_LINE_ID, 'team'));
  const program = readVerifyLineProgram(repoPath);
  if (!program || !fs.existsSync(programPath)) return false;
  // Edit the file as written, so fields this HAR does not know survive.
  const raw = JSON.parse(fs.readFileSync(programPath, 'utf8'));
  const gate: VerifyGateStage[] = Array.isArray(raw.gate?.stages) ? raw.gate.stages : [];
  let changed = false;
  for (const stage of stages) {
    if (gate.some((existing) => existing.id === stage.id)) continue;
    const tier = stage.tier === 'quick' ? 'quick' : 'full';
    gate.push({ id: stage.id, fromStation: verifyLineStation(program, tier === 'full'), tier });
    changed = true;
  }
  if (!changed) return true;
  raw.gate = { ...raw.gate, stages: gate };
  // Fails loudly rather than writing a program the line reader would reject.
  LineProgramSchema.parse(raw);
  fs.writeFileSync(programPath, `${JSON.stringify(raw, null, 2)}\n`);
  return true;
}
