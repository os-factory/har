import { setTimeout as sleep } from 'timers/promises';
import chalk from 'chalk';
import { collectEnvironmentStatus, repoLabel, slotBase, slotLocation } from '../core/slot-status';
import { withStatusSnapshot } from '../core/status-snapshot';
import type { AgentSlotStatus, EnvironmentStatus } from '../harness/schema';

const REFRESH_MS = 1000;
const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const BAR_WIDTH = 12;

function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Gradle's `<=====------>`. */
function bar(done: number, total: number): string {
  const filled = Math.round((done / total) * BAR_WIDTH);
  return `<${'='.repeat(filled)}${'-'.repeat(BAR_WIDTH - filled)}>`;
}

function slotCells(slot: AgentSlotStatus, now: number, tick: number): { color: (s: string) => string; state: string; detail: string } {
  if (slot.running) {
    const { stageId, startedAt, step, done, total } = slot.running;
    const progress = done !== undefined && total !== undefined ? `${bar(done, total)} ${done}/${total}` : undefined;
    return {
      color: chalk.cyan,
      state: `${SPINNER[tick % SPINNER.length]} ${stageId}`,
      detail: [progress, step, formatElapsed(now - Date.parse(startedAt))].filter(Boolean).join(' '),
    };
  }
  if (!slot.active) return { color: chalk.dim, state: '· free', detail: '' };
  const state = slot.sessionStatus ?? 'active';
  const detail = slot.lastError
    ? slot.lastError.trim().split('\n')[0]
    : [
        slot.lastVerifyStatus ? `verify ${slot.lastVerifyStatus}` : undefined,
        slot.lastRunAt ? `last run ${formatElapsed(now - Date.parse(slot.lastRunAt))} ago` : undefined,
      ].filter(Boolean).join(' · ');
  if (state === 'failed' || slot.lastVerifyStatus === 'fail' || slot.lastVerifyStatus === 'error') {
    return { color: chalk.red, state: `✗ ${state}`, detail };
  }
  if (slot.lastVerifyStatus === 'pass') return { color: chalk.green, state: `✓ ${state}`, detail };
  return { color: (s) => s, state: `● ${state}`, detail };
}

/** One header line and one row per slot, at most `maxLines` lines. */
export function renderWatchFrame(status: EnvironmentStatus, now: number, tick: number, maxLines: number): string[] {
  const running = status.slots.filter((s) => s.running).length;
  const free = status.slots.filter((s) => !s.running && !s.active).length;
  const rows = status.slots.map((slot) => ({ slot, where: slot.active ? slotLocation(slot) : '', ...slotCells(slot, now, tick) }));
  const width = (key: 'state' | 'detail' | 'where') => Math.max(0, ...rows.map((row) => row[key].length));
  const idWidth = Math.max(0, ...rows.map((row) => String(row.slot.agentId).length));

  const lines = [
    `${chalk.bold(repoLabel(status))} · ${running} running · ${status.slots.length - running - free} active · ${free} free  ${chalk.dim('^C to stop')}`,
    ...rows.map(({ slot, where, color, state, detail }) => {
      const base = slotBase(slot);
      const whereColor = where === 'main checkout' ? chalk.yellow : chalk.blue;
      const context = [
        whereColor(where.padEnd(width('where'))),
        slot.branch && chalk.magenta(slot.branch) + (base ? chalk.dim(` from ${base}`) : ''),
        slot.dirty && chalk.yellow('dirty'),
        slot.stale && chalk.yellow('stale'),
        slot.detachedHead && chalk.yellow('detached HEAD'),
        slot.ahead && `ahead ${slot.ahead}`,
        slot.workUnitId,
      ].filter(Boolean).join('  ');
      return ` ${String(slot.agentId).padStart(idWidth)}  ${color(`${state.padEnd(width('state'))}  ${detail.padEnd(width('detail'))}`)}  ${context}`.trimEnd();
    }),
  ];
  if (lines.length <= maxLines) return lines;
  const kept = maxLines - 1;
  return [...lines.slice(0, kept), chalk.dim(`… ${lines.length - kept} more`)];
}

/** Why `--watch` cannot redraw here, or undefined when it can. */
export function watchUnavailable(
  stream: { isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (stream.isTTY && env.TERM !== 'dumb') return undefined;
  return '--watch needs an interactive terminal. For scripts use: har env status --json';
}

/** Redraw slot status in place until ^C. The last frame stays on screen. */
export async function watchStatus(repoPath: string): Promise<void> {
  // chalk 5 detects the terminal's color support but not NO_COLOR.
  if (process.env.NO_COLOR) chalk.level = 0;
  const out = process.stdout;
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  // `once`: a second ^C gets the default handler.
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let status: EnvironmentStatus | undefined;
  let drawn = 0;
  try {
    for (let tick = 0; !stop.signal.aborted; tick++) {
      try {
        status = withStatusSnapshot(() => collectEnvironmentStatus(repoPath));
      } catch (err) {
        // E.g. a run record caught half-written: keep the last status.
        if (!status) throw err;
      }
      const lines = renderWatchFrame(status, Date.now(), tick, (out.rows || 24) - 1);
      // Cursor hidden and autowrap off: a row wider than the terminal is cut, not wrapped.
      // ponytail: narrowing the window mid-watch can reflow old rows; track resize if it bothers anyone.
      out.write(
        `\x1b[?25l\x1b[?7l${drawn ? `\x1b[${drawn}F` : ''}${lines.map((line) => `${line}\x1b[K\n`).join('')}\x1b[0J\x1b[?7h`,
      );
      drawn = lines.length;
      await sleep(REFRESH_MS, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  } finally {
    if (drawn) out.write('\x1b[?25h');
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}
