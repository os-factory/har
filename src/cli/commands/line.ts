import * as path from 'path';
import type { Argv } from 'yargs';
import { finishCommand, finishWithError } from '../finish-command';
import {
  addLine,
  createLineBundle,
  describeLine,
  describeLines,
  listLines,
  promoteLine,
  requireLine,
  runLineGate,
  runLineGates,
  unrequireLine,
  type LineDescription,
  type RunLineGateResult,
} from '../../core/lines';
import { dim, divider, error, header, info, success, warn } from '../../utils/logging';
import { reportIgnoredHarnessPaths } from '../ignored-harness';
import { LINE_SCOPES, lineScopeAudience, type LineScope } from '../../harness/line-scope';
import { noteSessionWorktreeRedirect } from '../session-worktree-note';
import { noteDeprecatedLineCommand, noteDeprecatedLineFlag } from '../deprecated-names';
import { cliLineHint, shellArg } from '../../core/line-programs';
import { verifyLineRunner } from '../../core/run-service';

function handleLineCreate(argv: {
  id?: string;
  repo: string;
  title?: string;
  description?: string;
  stations?: string[];
  gateStage: boolean;
  optInEnv?: string;
  force: boolean;
  personal: boolean;
}): Promise<void> | void {
  if (!argv.id) {
    error('Missing pipeline id. Usage: har pipeline create <id> [--stations S1,S2] [--title "..."]');
    return finishCommand(1);
  }

  const repoPath = path.resolve(argv.repo);
  header('har pipeline create');
  info(`Repository: ${repoPath}`);
  info(`Pipeline: ${argv.id}`);

  try {
    const result = createLineBundle(repoPath, {
      id: argv.id,
      title: argv.title,
      description: argv.description,
      stations: argv.stations,
      gateStage: argv.gateStage,
      optInEnv: argv.optInEnv,
      force: argv.force,
      scope: argv.personal ? 'personal' : 'team',
    });

    divider();
    success(`Verification pipeline scaffolded: ${result.lineDirRel}/ [${result.scope}]`);
    info(`Who sees it: ${lineScopeAudience(result.scope)}`);
    for (const file of result.filesWritten) {
      info(`  + ${file}`);
    }
    console.error('');
    console.error('  Next steps:');
    for (const step of result.nextSteps) {
      console.error(`    ${step}`);
    }
    console.error('');
    console.error(`  Docs: ${result.lineDirRel}/README.md`);
    console.error('');
    if (reportIgnoredHarnessPaths(repoPath)) return finishCommand(1);
  } catch (err: unknown) {
    return finishWithError(err);
  }
}

function handleLineAdd(argv: {
  spec?: string;
  repo: string;
  force: boolean;
  personal: boolean;
}): Promise<void> | void {
  if (!argv.spec) {
    error('Missing pipeline spec. Usage: har pipeline add <id|path|npm|git>');
    return finishCommand(1);
  }

  const repoPath = path.resolve(argv.repo);
  header('har pipeline add');
  info(`Repository: ${repoPath}`);
  info(`Pipeline: ${argv.spec}`);

  try {
    const result = addLine(repoPath, argv.spec, {
      force: argv.force,
      spec: argv.spec,
      scope: argv.personal ? 'personal' : 'team',
    });
    info(`Scope: ${result.scope} — who sees it: ${lineScopeAudience(result.scope)}`);
    divider();
    console.error('');
    console.error('  verificationStages unchanged — pipeline gate stages are opt-in.');
    console.error(
      `  Run the gate with: har pipeline gate ${result.firstGatedStationId} --pipeline ${result.lineId}`,
    );
    console.error('');
    console.error('  Next steps:');
    for (const step of result.nextSteps) {
      console.error(`    ${step}`);
    }
    console.error('');
    if (reportIgnoredHarnessPaths(repoPath)) return finishCommand(1);
  } catch (err: unknown) {
    return finishWithError(err);
  }
}

function handleLinePromote(argv: { id?: string; repo: string; json: boolean }): Promise<void> | void {
  if (!argv.id) {
    error('Missing pipeline id. Usage: har pipeline promote <id>');
    return finishCommand(1);
  }
  const repoPath = path.resolve(argv.repo);
  try {
    const result = promoteLine(repoPath, argv.id);
    if (argv.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    header('har pipeline promote');
    success(`Promoted ${result.lineId} to a team pipeline: ${result.lineDirRel}/`);
    info(
      result.stageIds.length > 0
        ? `Moved stage(s) to .har/stages.json (NOT on verify): ${result.stageIds.join(', ')}`
        : 'No stages to move',
    );
    for (const warning of result.warnings) warn(warning);
    divider();
    console.error('');
    console.error('  Teammates and CI see it once you commit:');
    for (const step of result.nextSteps) {
      console.error(`    ${step}`);
    }
    console.error('');
  } catch (err: unknown) {
    return finishWithError(err);
  }
}

/**
 * A gate run's stages and proof, under its one-line verdict. A reused pass ran
 * nothing: one line saying which run it reused, or nothing at all when that run
 * is `thisRun` (the verify that just ran the `verify` pipeline).
 */
export function printGateStages(result: RunLineGateResult, options: { thisRun?: string } = {}): void {
  if (result.reusedFrom) {
    if (result.reusedFrom !== options.thisRun) {
      dim(`  nothing ran: reuses gate run ${result.reusedFrom.slice(0, 8)} (--rerun runs it again)`);
    }
    return;
  }
  if (result.skipped) {
    info(result.skipReason ?? 'Gate skipped.');
    for (const stage of result.stages) {
      info(`  · ${stage.stageId} (from ${stage.fromStation}) — skipped`);
    }
    return;
  }
  for (const stage of result.stages) {
    const mark = stage.status === 'pass' ? '✓' : stage.status === 'skipped' ? '·' : '✗';
    const detail = stage.reason ? ` — ${stage.reason}` : '';
    const ms = stage.reused
      ? ' (reused: ran earlier in this call)'
      : stage.durationMs !== undefined
        ? ` (${Math.round(stage.durationMs / 100) / 10}s)`
        : '';
    console.error(`  ${mark} ${stage.stageId}  from ${stage.fromStation}  ${stage.status}${ms}${detail}`);
  }
  for (const outcome of [result.proof, result.proofNote]) {
    if (!outcome) continue;
    if (outcome.status === 'attested') info(`  ${outcome.message}`);
    else warn(`  ${outcome.message}`);
  }
}

/** Several lines in one call: required (default), named (--pipeline, repeatable) or every team line (--all). */
async function handleLineGates(argv: {
  station?: string;
  repoPath: string;
  lines: string[];
  all: boolean;
  agent?: number;
  force: boolean;
  rerun: boolean;
  json: boolean;
}): Promise<void> {
  const result = await runLineGates({
    repoPath: argv.repoPath,
    lineIds: argv.lines,
    all: argv.all,
    station: argv.station,
    agentId: argv.agent,
    force: argv.force,
    rerun: argv.rerun,
    requireLinesInCi: true,
    runVerifyLine: verifyLineRunner,
  });

  if (argv.json) {
    console.log(JSON.stringify(result, null, 2));
    return finishCommand(result.pass ? 0 : 1);
  }

  header(`har pipeline gate (${result.selection === 'required' ? 'required pipelines' : result.selection === 'all' ? 'all team pipelines' : 'named pipelines'})`);
  if (result.ciLines === 'rerun') {
    info('CI (ci.lines: rerun): running every line, never taking a pass recorded earlier for this tree');
  }
  if (result.message) {
    if (!result.pass) error(result.message);
    else if (result.warning) warn(result.message);
    else info(result.message);
    return finishCommand(result.pass ? 0 : 1);
  }
  for (const line of result.lines) {
    const required = result.targets.find((t) => t.lineId === line.lineId)?.required ? ', required' : '';
    const verdict = line.skipped ? 'skipped' : line.reusedFrom ? 'already passed on this tree' : line.pass ? 'passed' : 'FAILED';
    console.error(`${line.pass && !line.skipped ? '✓' : line.skipped ? '·' : '✗'} ${line.lineId} @ ${line.station} (${line.scope}${required}) — ${verdict}`);
    printGateStages(line);
  }
  for (const failure of result.errors) {
    console.error(`✗ ${failure.lineId} @ ${failure.station} — could not run: ${failure.error}`);
  }
  divider();
  const ran = result.lines.length + result.errors.length;
  if (result.pass) {
    success(`All ${ran} pipeline gate(s) passed`);
  } else {
    error(`Pipeline gates failed: ${result.lines.filter((l) => !l.pass && !l.skipped).length + result.errors.length} of ${ran} did not pass`);
  }
  return finishCommand(result.pass ? 0 : 1);
}

async function handleLineGate(argv: {
  station?: string;
  repo: string;
  line?: string | string[];
  all: boolean;
  agent?: number;
  force: boolean;
  rerun: boolean;
  json: boolean;
}): Promise<void> {
  const repoPath = path.resolve(argv.repo);
  const lines = argv.line === undefined ? [] : ([] as string[]).concat(argv.line);
  try {
    // `har pipeline gate <station> [--pipeline <id>]` keeps its single-line output and JSON;
    // everything else (no station, several --pipeline, --all) runs several lines.
    if (!argv.station || lines.length > 1 || argv.all) {
      return await handleLineGates({
        station: argv.station,
        repoPath,
        lines,
        all: argv.all,
        agent: argv.agent,
        force: argv.force,
        rerun: argv.rerun,
        json: argv.json,
      });
    }

    const result = await runLineGate({
      repoPath,
      lineId: lines[0],
      station: argv.station,
      agentId: argv.agent,
      force: argv.force,
      rerun: argv.rerun,
      runVerifyLine: verifyLineRunner,
      lineHint: cliLineHint((id) =>
        [
          `har pipeline gate ${shellArg(argv.station as string)} --pipeline ${id}`,
          argv.agent !== undefined ? `--agent ${argv.agent}` : '',
          argv.repo !== '.' ? `--repo ${shellArg(argv.repo)}` : '',
          argv.force ? '--force' : '',
          argv.rerun ? '--rerun' : '',
          argv.json ? '--json' : '',
        ]
          .filter(Boolean)
          .join(' '),
      ),
    });

    if (argv.json) {
      console.log(JSON.stringify(result, null, 2));
      return finishCommand(result.pass ? 0 : 1);
    }

    header(`har pipeline gate ${result.station} (${result.lineId}, ${result.scope})`);
    printGateStages(result);
    if (result.skipped) return;
    divider();
    if (result.pass) {
      success(`Gate passed for station ${result.station}`);
    } else {
      error(`Gate failed for station ${result.station}`);
    }
    return finishCommand(result.pass ? 0 : 1);
  } catch (err: unknown) {
    return finishWithError(err);
  }
}

/** First sentence of a description, for one-line listings. */
function firstSentence(text: string): string {
  const match = /^(.+?[.!?])(\s|$)/s.exec(text.trim());
  return (match ? match[1] : text.trim()).replace(/\s+/g, ' ');
}

function handleLineRequire(argv: {
  id?: string;
  station?: string;
  repo: string;
  json: boolean;
}): Promise<void> | void {
  if (!argv.id) {
    error('Missing pipeline id. Usage: har pipeline require <id> [--station S]');
    return finishCommand(1);
  }
  try {
    const result = requireLine(path.resolve(argv.repo), argv.id, argv.station);
    if (argv.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    success(
      result.previousStation && result.previousStation !== result.station
        ? `${result.lineId} is now required up to ${result.station} (was ${result.previousStation})`
        : `${result.lineId} is required up to ${result.station}`,
    );
    info(`Policy recorded in ${result.ledgerPath} — commit it so teammates and CI see it.`);
  } catch (err: unknown) {
    error((err as Error).message);
    return finishCommand(1);
  }
}

function handleLineUnrequire(argv: { id?: string; repo: string; json: boolean }): Promise<void> | void {
  if (!argv.id) {
    error('Missing pipeline id. Usage: har pipeline unrequire <id>');
    return finishCommand(1);
  }
  try {
    const result = unrequireLine(path.resolve(argv.repo), argv.id);
    if (argv.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (!result.previousStation) {
      info(`${result.lineId} was not required — nothing to change.`);
      return;
    }
    success(`${result.lineId} is no longer required (was up to ${result.previousStation})`);
    info(`Policy removed from ${result.ledgerPath} — commit it.`);
  } catch (err: unknown) {
    error((err as Error).message);
    return finishCommand(1);
  }
}

function handleLineList(argv: { repo: string; json: boolean; scope?: string }): Promise<void> | void {
  if (argv.scope !== undefined && !(LINE_SCOPES as readonly string[]).includes(argv.scope)) {
    error(`Invalid --scope "${argv.scope}". Use one of: ${LINE_SCOPES.join(', ')}`);
    return finishCommand(1);
  }
  const list = listLines(path.resolve(argv.repo), { scope: argv.scope as LineScope | undefined });
  if (argv.json) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }

  if (list.installed.length === 0) {
    console.log('No verification pipeline installed.');
  } else {
    console.log('Installed pipelines (never run by "har env verify" unless picked):');
    for (const line of list.installed) {
      if (line.unreadable) {
        console.log(`  ✗ ${line.lineId}  unreadable — ${line.unreadable}`);
        continue;
      }
      const progress = line.allGreen ? 'all stations green' : `next: ${line.nextStationId}`;
      const scope = line.scope ? `  [${line.scope}]` : '';
      const required = line.required ? `  [required ≤ ${line.required.station}]` : '';
      console.log(
        `  ${line.lineId}  ${line.title}${scope}${required}  (${line.stationIds.join(' → ')}; ${progress})`,
      );
      if (line.description) console.log(`      ${firstSentence(line.description)}`);
      if (line.runAll) console.log(`      run every station: ${line.runAll.command}`);
    }
  }

  if (list.available.length > 0) {
    console.log('');
    console.log('Available to install (har pipeline add <id>):');
    for (const line of list.available) {
      const where =
        line.source !== 'local'
          ? 'bundled'
          : line.scope === 'personal'
            ? `personal: .har/local/lines/${line.lineId} — add with --personal`
            : `local: .har/lines/${line.lineId}`;
      console.log(`  ${line.lineId}  (${where})`);
    }
  }

  console.log('');
  console.log(
    list.installed.length > 0
      ? 'What a pipeline checks: har pipeline describe <id>'
      : 'Scaffold one: har pipeline create <id>   •   Install one: har pipeline add <spec>',
  );
}

function renderDescription(line: LineDescription): void {
  console.log(`${line.lineId} — ${line.title}`);
  console.log(`Scope: ${line.scope} — who sees it: ${lineScopeAudience(line.scope)}`);
  console.log(`Program: ${line.programPath}${line.source ? ` (source: ${line.source})` : ''}`);
  if (line.required) {
    console.log(`Required: up to ${line.required.station} (team policy in .har/lines.json — CI checks it)`);
  }
  if (line.description) {
    console.log('');
    console.log(line.description);
  }

  console.log('');
  console.log('Stations (each one\'s gate includes every earlier station\'s stages):');
  for (const station of line.stations) {
    const marker = station.green ? '✓' : station.id === line.nextStationId ? '▶' : '·';
    const gate = station.gateStageIds.length > 0 ? station.gateStageIds.join(', ') : 'no gate stages';
    console.log(`  ${marker} ${station.id}  ${station.title}  — gate: ${gate}`);
    if (station.description) console.log(`      ${station.description}`);
  }

  console.log('');
  console.log('Gate stages:');
  if (line.gateStages.length === 0) console.log('  none');
  for (const stage of line.gateStages) {
    const state = !stage.registered
      ? 'not registered in .har/stages.json'
      : `last run: ${stage.lastRunStatus ?? 'never'}`;
    console.log(`  ${stage.id}  from ${stage.fromStation}  (${state})`);
    if (stage.description) console.log(`      ${stage.description}`);
  }

  console.log('');
  if (line.optInEnv) {
    console.log(`Opt-in: the gate only runs when ${line.optInEnv}=1, or with --force (used below).`);
  }
  console.log(
    line.registeredStageIds.length > 0
      ? `Registered stages (off verify): ${line.registeredStageIds.join(', ')}`
      : 'Registered stages (off verify): none',
  );
  if (line.slotsInFlight.length > 0) {
    console.log('Slots in flight:');
    for (const slot of line.slotsInFlight) {
      const work = slot.workUnitId ? ` work=${slot.workUnitId}` : '';
      console.log(`  agent ${slot.agentId}: ${slot.branch ?? slot.workDir}${work}`);
    }
  }

  console.log('');
  if (line.runAll) console.log(`Run every station: ${line.runAll.command}`);
  console.log(`Run one station:   ${line.runStationCommand}`);
  console.log(
    line.nextStationId
      ? `Next station: ${line.nextStationId}`
      : 'All stations green — hand off for human review (autonomousShip: false).',
  );
  // Warnings include any line stage that leaked onto verificationStages.
  for (const warning of line.warnings) {
    warn(`⚠ ${warning}`);
  }
}

function handleLineDescribe(argv: { id?: string; repo: string; json: boolean }): Promise<void> | void {
  const repoPath = path.resolve(argv.repo);
  try {
    if (argv.id) {
      const line = describeLine(repoPath, argv.id);
      if (argv.json) {
        console.log(JSON.stringify(line, null, 2));
        return;
      }
      renderDescription(line);
      return;
    }

    const lines = describeLines(repoPath);
    if (argv.json) {
      console.log(JSON.stringify({ lines }, null, 2));
      return;
    }
    if (lines.length === 0) {
      info('No verification pipeline installed.');
      info('Scaffold one: har pipeline create <id>   •   Install one: har pipeline add <spec>');
      return;
    }
    lines.forEach((line, index) => {
      if (index > 0) console.log(`\n${'─'.repeat(60)}\n`);
      if ('unreadable' in line) {
        console.log(`✗ ${line.lineId}  unreadable — ${line.unreadable}`);
      } else {
        renderDescription(line);
      }
    });
  } catch (err: unknown) {
    error((err as Error).message);
    return finishCommand(1);
  }
}

function parseStations(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export const lineCommand = {
  command: 'pipeline <subcommand>',
  aliases: ['line'],
  describe:
    'Verification pipelines: multi-station programs with a cumulative gate that never joins verificationStages',
  builder: (yargs: Argv) =>
    yargs
      .middleware(noteDeprecatedLineCommand)
      .middleware(noteSessionWorktreeRedirect)
      .command(
        'create [id]',
        'Scaffold a project-owned line at .har/lines/<id>/ (or .har/local/lines/<id>/ with --personal)',
        (y: Argv) =>
          y
            .positional('id', { type: 'string', describe: 'Pipeline id (lowercase slug, e.g. onboarding-line)' })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('title', { type: 'string', describe: 'Human-readable pipeline title' })
            .option('description', { type: 'string', describe: 'One-paragraph description of the program' })
            .option('stations', {
              type: 'string',
              describe: 'Comma-separated station ids in order (default: S1,S2)',
            })
            .option('gate-stage', {
              type: 'boolean',
              default: true,
              describe: 'Scaffold one registered-but-off-verify gate stage',
            })
            .option('opt-in-env', {
              type: 'string',
              describe: 'Env var that must be "1" for the gate to run (e.g. HAR_FIXTURE_E2E)',
            })
            .option('force', { type: 'boolean', default: false, describe: 'Overwrite an existing pipeline' })
            .option('personal', {
              type: 'boolean',
              default: false,
              describe: 'Scaffold under the gitignored .har/local/lines/ (yours only, not the team or CI)',
            }),
        (argv) =>
          handleLineCreate({
            id: argv.id as string | undefined,
            repo: argv.repo as string,
            title: argv.title as string | undefined,
            description: argv.description as string | undefined,
            stations: parseStations(argv.stations),
            gateStage: argv['gate-stage'] as boolean,
            optInEnv: argv['opt-in-env'] as string | undefined,
            force: argv.force as boolean,
            personal: argv.personal as boolean,
          }),
      )
      .command(
        'add [spec]',
        'Install a pipeline bundle (local id, path, npm package, or git URL) — never touches verificationStages',
        (y: Argv) =>
          y
            .positional('spec', {
              type: 'string',
              describe: 'Pipeline id, path (./line), npm package (@org/pkg), or git URL (github:org/repo)',
            })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('force', {
              type: 'boolean',
              default: false,
              describe: 'Overwrite existing pipeline files and stage entries',
            })
            .option('personal', {
              type: 'boolean',
              default: false,
              describe: 'Install under the gitignored .har/local/ (yours only, not the team or CI)',
            }),
        (argv) =>
          handleLineAdd({
            spec: argv.spec as string | undefined,
            repo: argv.repo as string,
            force: argv.force as boolean,
            personal: argv.personal as boolean,
          }),
      )
      .command(
        'gate [station]',
        'Run pipeline gates (never widens the verify plan; a run of the verify line with --agent is a verify): every required pipeline by default, the pipelines named with --pipeline (repeatable), or every team line with --all',
        (y: Argv) =>
          y
            .positional('station', {
              type: 'string',
              describe: "Station id (e.g. S1); with one --pipeline, run up to it (default: the pipeline's last station)",
            })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('pipeline', {
              alias: 'line',
              type: 'string',
              describe: 'Pipeline to run (repeatable); default: every required pipeline',
            })
            .option('all', { type: 'boolean', default: false, describe: 'Run every team pipeline to its last station' })
            .option('agent', { type: 'number', describe: 'Agent slot to run the stages in' })
            .option('force', {
              type: 'boolean',
              default: false,
              describe: 'Run even when the program declares an opt-in env var that is not set',
            })
            .option('rerun', {
              type: 'boolean',
              default: false,
              describe:
                'Run everything: do not skip a line that already passed on this tree, nor share a stage between pipelines',
            })
            .option('json', { type: 'boolean', default: false, describe: 'Emit structured JSON' }),
        (argv) => {
          noteDeprecatedLineFlag();
          return handleLineGate({
            station: argv.station as string | undefined,
            repo: argv.repo as string,
            line: argv.pipeline as string | string[] | undefined,
            all: argv.all as boolean,
            agent: argv.agent as number | undefined,
            force: argv.force as boolean,
            rerun: argv.rerun as boolean,
            json: argv.json as boolean,
          });
        },
      )
      .command(
        'promote [id]',
        'Share a personal line with the team: move it from .har/local/ into the committed .har/ (one way — there is no demote)',
        (y: Argv) =>
          y
            .positional('id', { type: 'string', describe: 'Personal pipeline id' })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('json', { type: 'boolean', default: false, describe: 'Emit structured JSON' }),
        (argv) =>
          handleLinePromote({
            id: argv.id as string | undefined,
            repo: argv.repo as string,
            json: argv.json as boolean,
          }),
      )
      .command(
        'require [id]',
        'Mark a team pipeline as required up to a station (default: its last). Committed in .har/lines.json; CI checks it, nothing runs here',
        (y: Argv) =>
          y
            .positional('id', { type: 'string', describe: 'Team pipeline id' })
            .option('station', { type: 'string', describe: "Required up to this station (default: the pipeline's last)" })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('json', { type: 'boolean', default: false, describe: 'Emit structured JSON' }),
        (argv) =>
          handleLineRequire({
            id: argv.id as string | undefined,
            station: argv.station as string | undefined,
            repo: argv.repo as string,
            json: argv.json as boolean,
          }),
      )
      .command(
        'unrequire [id]',
        "Drop a team pipeline's required policy from .har/lines.json",
        (y: Argv) =>
          y
            .positional('id', { type: 'string', describe: 'Team pipeline id' })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('json', { type: 'boolean', default: false, describe: 'Emit structured JSON' }),
        (argv) =>
          handleLineUnrequire({
            id: argv.id as string | undefined,
            repo: argv.repo as string,
            json: argv.json as boolean,
          }),
      )
      .command(
        'list',
        'List installed pipelines (what each covers, progress, how to run it) and pipelines available to install',
        (y: Argv) =>
          y
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('json', { type: 'boolean', default: false, describe: 'Emit structured JSON' })
            .option('scope', {
              type: 'string',
              choices: [...LINE_SCOPES],
              describe: 'Only team (committed) or personal (gitignored) pipelines',
            }),
        (argv) =>
          handleLineList({
            repo: argv.repo as string,
            json: argv.json as boolean,
            scope: argv.scope as string | undefined,
          }),
      )
      .command(
        'describe [id]',
        'Show what an installed pipeline checks and where it stands: stations, gate progress, gate stages, slots in flight, how to run it (all pipelines when no id)',
        (y: Argv) =>
          y
            .positional('id', { type: 'string', describe: 'Pipeline id (default: every installed pipeline)' })
            .option('repo', { type: 'string', default: '.', describe: 'Path to the repository' })
            .option('json', { type: 'boolean', default: false, describe: 'Emit structured JSON' }),
        (argv) =>
          handleLineDescribe({
            id: argv.id as string | undefined,
            repo: argv.repo as string,
            json: argv.json as boolean,
          }),
      )
      .demandCommand(1, 'Please specify a subcommand: create, add, list, describe, gate'),
  handler: () => {},
};
