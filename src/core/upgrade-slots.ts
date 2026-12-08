import { compareSemver } from '../utils/semver';
import { getHarPackageVersion } from './package-version';
import { listSlotRegistryEntries } from './slot-registry';

/** A slot still running (registry status other than `completed`). */
export interface OccupiedSlot {
  agentId: number;
  status: string;
  workDir: string;
}

/** Slots that outlived a HAR upgrade: launched by `from`, now driven by `to`. */
export interface UpgradeSlotWarning {
  from: string;
  to: string;
  slots: OccupiedSlot[];
  /** The warning, one line each, for text output. */
  lines: string[];
}

export function listOccupiedSlots(repoPath: string): OccupiedSlot[] {
  return listSlotRegistryEntries(repoPath)
    .filter((entry) => entry.status !== 'completed')
    .map((entry) => ({ agentId: entry.agentId, status: entry.status, workDir: entry.workDir }))
    .sort((a, b) => a.agentId - b.agentId);
}

/** What an upgrade means for slots that keep running: shared by maintain, doctor and `har upgrade`. */
export function formatUpgradeSlotLines(from: string, to: string, slots: OccupiedSlot[]): string[] {
  const ids = slots.map((s) => s.agentId).join(' ');
  return [
    `HAR upgraded ${from} → ${to} with ${slots.length} slot${slots.length === 1 ? '' : 's'} still running:`,
    ...slots.map((s) => `  slot ${s.agentId} (${s.status}) — ${s.workDir}`),
    `They keep the env and PM2 files ${from} generated at launch: template changes from this upgrade reach a slot only after \`har env teardown <id>\` + \`har env launch <id>\` (${ids}).`,
    `Validations were recorded by ${from}: re-run \`har env verify <id> --full\` before you complete a slot.`,
    'Restart long-lived har processes so they run the new version: `har mcp` (your agent’s MCP server) and Mission Control (`har control up`).',
  ];
}

/**
 * The warning for a harness last written by `previousVersion` when this CLI is
 * newer and slots are occupied; null otherwise (no upgrade, or nothing running).
 */
export function upgradeSlotWarning(
  repoPath: string,
  previousVersion: string | undefined,
  currentVersion: string = getHarPackageVersion(),
): UpgradeSlotWarning | null {
  if (!previousVersion || compareSemver(currentVersion, previousVersion) <= 0) return null;
  const slots = listOccupiedSlots(repoPath);
  if (slots.length === 0) return null;
  return {
    from: previousVersion,
    to: currentVersion,
    slots,
    lines: formatUpgradeSlotLines(previousVersion, currentVersion, slots),
  };
}
