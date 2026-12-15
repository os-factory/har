import type { LineScope } from '../harness/line-scope';
import { readAllLineLedgerEntries } from '../harness/line-ledger';
import { VERIFY_LINE_ID } from '../harness/verify-line';
import { listLines, type LineRunAll, type RunLineGatesResult } from './lines';

/**
 * Verification pipelines as an optional next step after `har env verify` (BE-3795).
 *
 * Verify never runs a line and never asks which one to run: a TTY does not tell
 * a human from an agent driving a PTY, so a prompt would hang agents. Instead
 * every surface (text, --json, MCP) lists the installed lines with the command
 * that runs each one against the slot that was just verified.
 */

/** One installed line offered as a next step. */
export interface VerifyNextStepLine {
  lineId: string;
  title: string;
  /** `team` or `personal` — a personal line is only on this machine. */
  scope: LineScope;
  stationIds: string[];
  /** First station that is not green; undefined when every station is green. */
  nextStationId?: string;
  allGreen: boolean;
  /** Runs every station (the last station's cumulative gate) in the verified slot. */
  runAll: LineRunAll;
}

/**
 * Installed lines that can be run, with commands targeting `agentId`. Lines
 * that cannot be read are left out (`har pipeline list` shows them). Never throws:
 * a broken line must not break verify.
 */
export function verifyLinesNextStep(
  repoPath: string,
  agentId: number,
  options: { optionalOnly?: boolean } = {},
): VerifyNextStepLine[] {
  let installed;
  try {
    installed = listLines(repoPath, { agentId }).installed;
  } catch {
    return [];
  }
  // With the `verify` pipeline (BE-3858), verify --full already ran it and every
  // required line: offer only the optional lines that are not green yet.
  const required = options.optionalOnly
    ? new Set(readAllLineLedgerEntries(repoPath).filter((e) => e.scope === 'team' && e.required).map((e) => e.id))
    : new Set<string>();
  return installed.flatMap((line) =>
    line.unreadable ||
    !line.runAll ||
    !line.scope ||
    (options.optionalOnly && (line.lineId === VERIFY_LINE_ID || required.has(line.lineId) || line.allGreen))
      ? []
      : [
          {
            lineId: line.lineId,
            title: line.title,
            scope: line.scope,
            stationIds: line.stationIds,
            nextStationId: line.nextStationId,
            allGreen: line.allGreen,
            runAll: line.runAll,
          },
        ],
  );
}

/** The required lines a full verify ran, for --json and MCP. */
export function summarizeRequiredLines(result: RunLineGatesResult): {
  pass: boolean;
  lines: Array<{ lineId: string; station: string; pass: boolean; skipped: boolean; reusedFrom?: string; failed: string[] }>;
  errors: RunLineGatesResult['errors'];
} {
  return {
    pass: result.pass,
    lines: result.lines.map((line) => ({
      lineId: line.lineId,
      station: line.station,
      pass: line.pass,
      skipped: line.skipped,
      ...(line.reusedFrom ? { reusedFrom: line.reusedFrom } : {}),
      failed: line.stages.filter((stage) => stage.status !== 'pass' && stage.status !== 'skipped').map((s) => s.stageId),
    })),
    errors: result.errors,
  };
}

