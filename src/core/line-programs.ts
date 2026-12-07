import { listInstalledLineIds, readInstalledLineProgram } from '../harness/lines';
import { HarUsageError } from './expected-errors';

/**
 * `--line` was left out and more than one line is installed. Written for an agent as much as a
 * person: it names every line and shows the command again with `--line`, so the next call works.
 * The example names a line that has the station, so pasting it doesn't fail on "Unknown station".
 */
export function multipleLinesError(
  repoPath: string,
  ids: readonly string[],
  station: string,
  example: (lineId: string) => string,
): HarUsageError {
  const withStation = ids.filter((id) => {
    try {
      return readInstalledLineProgram(repoPath, id)?.stations.some((s) => s.id === station) ?? false;
    } catch {
      return false;
    }
  });
  if (withStation.length === 0) {
    return new HarUsageError(`No installed factory line has station "${station}" (installed: ${ids.join(', ')}).`);
  }
  return new HarUsageError(
    `Multiple factory lines are installed (${ids.join(', ')}). Pass one with --line, e.g. ${example(withStation[0])}`,
  );
}

/**
 * The factory line and station a verify runs under (`har env verify --line
 * <id> --station <id>`), checked against the installed program. Both null when
 * neither is given. `--line` may be omitted when exactly one line is installed.
 */
export function resolveVerifyLineStation(
  repoPath: string,
  input: { line?: string; station?: string; agentId?: number },
): { factoryLine: string | null; station: string | null } {
  if (!input.line && !input.station) return { factoryLine: null, station: null };
  if (!input.station) throw new HarUsageError('--line needs --station <id>: a factory run is verified at one station.');
  let lineId = input.line;
  if (!lineId) {
    const ids = listInstalledLineIds(repoPath);
    if (ids.length === 0) {
      throw new HarUsageError('No factory line installed; --station needs one (har line add <spec>).');
    }
    if (ids.length > 1) {
      const station = input.station;
      throw multipleLinesError(
        repoPath,
        ids,
        station,
        (id) => `har env verify ${input.agentId ?? '<slot>'} --line ${id} --station ${station}`,
      );
    }
    lineId = ids[0];
  }
  const program = readInstalledLineProgram(repoPath, lineId);
  if (!program) throw new HarUsageError(`Line not installed: ${lineId}`);
  if (!program.stations.some((station) => station.id === input.station)) {
    throw new HarUsageError(
      `Unknown station "${input.station}" on line ${lineId}. Stations: ${program.stations.map((s) => s.id).join(', ')}`,
    );
  }
  return { factoryLine: lineId, station: input.station };
}
