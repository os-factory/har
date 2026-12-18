import { readInstalledLineProgram } from '../harness/lines';
import { listImplicitLineIds } from '../harness/verify-line';
import { HarUsageError } from './expected-errors';

/**
 * How to name a line on the surface the caller used: the CLI repeats the caller's own command
 * with `--pipeline` added, an MCP tool asks for its `line` argument.
 */
export type LineHint = (lineId: string) => string;

export const toolArgumentLineHint: LineHint = (lineId) => `Pass one as the "pipeline" argument, e.g. pipeline: "${lineId}".`;

/** A CLI hint: `command(lineId)` is the caller's command again, every flag kept, with `--pipeline`. */
export function cliLineHint(command: (lineId: string) => string): LineHint {
  return (lineId) => `Pass one with --pipeline, e.g. ${command(lineId)}`;
}

/** A CLI argument as typed in a shell: quoted when it holds a space or quote. */
export function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * `--pipeline` was left out and more than one line is installed. Written for an agent as much as a
 * person: it names every line and how to name one, so the next call works. The example names a
 * line that has the station, so following it doesn't fail on "Unknown station".
 */
export function multipleLinesError(
  repoPath: string,
  ids: readonly string[],
  station: string,
  hint: LineHint,
): HarUsageError {
  const withStation = ids.filter((id) => {
    try {
      return readInstalledLineProgram(repoPath, id)?.stations.some((s) => s.id === station) ?? false;
    } catch {
      return false;
    }
  });
  if (withStation.length === 0) {
    return new HarUsageError(`No installed verification pipeline has station "${station}" (installed: ${ids.join(', ')}).`);
  }
  return new HarUsageError(
    `Multiple verification pipelines are installed (${ids.join(', ')}). ${hint(withStation[0])}`,
  );
}

/**
 * The verification pipeline and station a verify runs under (`har env verify --pipeline
 * <id> --station <id>`), checked against the installed program. Both null when
 * neither is given. `--pipeline` may be omitted when exactly one line other
 * than `verify` is installed.
 */
export function resolveVerifyLineStation(
  repoPath: string,
  input: { line?: string; station?: string; lineHint?: LineHint },
): { factoryLine: string | null; station: string | null } {
  if (!input.line && !input.station) return { factoryLine: null, station: null };
  if (!input.station) throw new HarUsageError('--pipeline needs --station <id>: a factory run is verified at one station.');
  let lineId = input.line;
  if (!lineId) {
    const ids = listImplicitLineIds(repoPath);
    if (ids.length === 0) {
      throw new HarUsageError('No verification pipeline installed; --station needs one (har pipeline add <spec>).');
    }
    if (ids.length > 1) {
      throw multipleLinesError(repoPath, ids, input.station, input.lineHint ?? toolArgumentLineHint);
    }
    lineId = ids[0];
  }
  const program = readInstalledLineProgram(repoPath, lineId);
  if (!program) throw new HarUsageError(`Pipeline not installed: ${lineId}`);
  if (!program.stations.some((station) => station.id === input.station)) {
    throw new HarUsageError(
      `Unknown station "${input.station}" on pipeline ${lineId}. Stations: ${program.stations.map((s) => s.id).join(', ')}`,
    );
  }
  return { factoryLine: lineId, station: input.station };
}
