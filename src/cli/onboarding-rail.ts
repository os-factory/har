import chalk from 'chalk';
import { describeTelemetryLevel, type TelemetryLevel } from '../core/telemetry-config';
import { getLinePrefix } from '../utils/logging';

/**
 * How `har onboard` looks at a terminal: the steps drawn as a git graph. Each
 * step opens a node (◉), its lines run down a rail (│), and answering closes
 * it into a filled commit (●) with a one-line summary. The previews (slots,
 * what telemetry records and where it goes, what a proof carries) are drawn
 * from the answers and the repository, never invented.
 *
 * Motion is decoration only: every animation ends on exactly the static frame,
 * which is all that is printed without a terminal, in CI, with
 * HAR_NO_ANIMATION=1 or TERM=dumb. Nothing waits on it longer than ~0.5s.
 */

export const railColor = {
  /** HAR green (docs --accent-bright): verified, done. */
  green: chalk.hex('#7dcaa2'),
  bright: chalk.hex('#cdf8e1'),
  moss: chalk.hex('#5c7e64'),
  muted: chalk.hex('#7a847e'),
};

/** The left margin of a step's lines. */
export function railGutter(): string {
  return `  ${railColor.moss('│')}  `;
}

/** Animate only for a person at a terminal. */
export function motionAllowed(
  stream: { isTTY?: boolean } = process.stderr,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!stream.isTTY) return false;
  if (env.CI || env.HAR_NO_ANIMATION || env.TERM === 'dumb') return false;
  return true;
}

// ---------------------------------------------------------------------------
// Drawing in place
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
const visibleWidth = (line: string) => line.replace(ANSI, '').length;

/**
 * Play `frames` in place on stderr, then leave `final`. Without motion, or
 * when a line would wrap (redrawing would then go wrong), only `final` is
 * printed. Every line goes behind the current line prefix.
 */
export async function play(
  frames: ReadonlyArray<readonly string[]>,
  final: readonly string[],
  options: { motion: boolean; delayMs: number },
): Promise<void> {
  const prefix = getLinePrefix();
  const columns = process.stderr.columns ?? 80;
  const fits = [...frames, final].every((frame) => frame.every((line) => visibleWidth(prefix + line) < columns));
  if (!options.motion || !fits || frames.length === 0) {
    for (const line of final) console.error(prefix + line);
    return;
  }
  const out = process.stderr;
  let drawn = 0;
  const draw = (lines: readonly string[]) => {
    out.write(`${drawn ? `\x1b[${drawn}F` : ''}\x1b[0J${lines.map((line) => prefix + line).join('\n')}\n`);
    drawn = lines.length;
  };
  // Ctrl-C mid-animation: give the cursor back, then exit as the default handler would.
  const onSigint = () => {
    out.write('\x1b[?25h\n');
    process.exit(130);
  };
  process.once('SIGINT', onSigint);
  out.write('\x1b[?25l');
  try {
    for (const frame of frames) {
      draw(frame);
      await sleep(options.delayMs);
    }
    draw(final);
  } finally {
    out.write('\x1b[?25h');
    process.removeListener('SIGINT', onSigint);
  }
}

/** Frames that reveal `lines` one row at a time. */
function rowByRow(lines: readonly string[]): string[][] {
  return lines.slice(0, -1).map((_, index) => lines.slice(0, index + 1));
}

// ---------------------------------------------------------------------------
// Banner: a verify run turns a git graph green, then the wordmark shimmers in.
// ---------------------------------------------------------------------------

const GRAPH = ['●──┬──●─────●──┬──●──●', '   ├──●──●──●──┤', '   ╰───●──●────╯'];
const GRAPH_WIDTH = GRAPH[0].length;
const WORDMARK = ['█   █ ▄▀▀▀▄ █▀▀▀▄', '█▀▀▀█ █▀▀▀█ █▀█▀', '█   █ █   █ █  ▀▄'];
const WORDMARK_WIDTH = WORDMARK[0].length;

export const BANNER_TAGLINE = 'a reproducible place for your agents to work, and a record of what they did';

/** `head`: the column a verify run has reached; `band`: the shimmer's column on the wordmark. */
function bannerFrame(head: number, band: number | undefined): string[] {
  return GRAPH.map((row, r) => {
    let line = '  ';
    for (let c = 0; c < GRAPH_WIDTH; c++) {
      const ch = row[c] ?? ' ';
      if (ch === ' ') line += ' ';
      else if (c < head) line += ch === '●' ? railColor.green(ch) : railColor.moss(ch);
      else if (c <= head + 1) line += railColor.bright(ch);
      else line += railColor.muted(ch === '●' ? '○' : ch);
    }
    line += '    ';
    const word = WORDMARK[r];
    for (let c = 0; c < word.length; c++) {
      const ch = word[c];
      if (ch === ' ') line += ' ';
      else if (band === undefined || c >= band + 4) line += railColor.muted(ch);
      else if (c >= band) line += railColor.bright(ch);
      else line += chalk.bold(ch);
    }
    return line;
  });
}

export function staticBanner(): string[] {
  return [...bannerFrame(GRAPH_WIDTH + 2, WORDMARK_WIDTH + 4), '', `  ${railColor.muted(BANNER_TAGLINE)}`];
}

export async function showBanner(motion: boolean): Promise<void> {
  const frames: string[][] = [];
  for (let head = -1; head <= GRAPH_WIDTH + 1; head += 2) frames.push(bannerFrame(head, undefined));
  for (let band = -4; band <= WORDMARK_WIDTH; band += 3) frames.push(bannerFrame(GRAPH_WIDTH + 2, band));
  console.error('');
  await play(frames, staticBanner(), { motion, delayMs: 22 });
}

// ---------------------------------------------------------------------------
// Step nodes
// ---------------------------------------------------------------------------

/** `●─●─◉─○─○`: the steps done, this one, and the ones ahead. */
export function stepProgress(index: number, total: number): string {
  return Array.from({ length: total }, (_, k) =>
    k < index ? railColor.green('●') : k === index ? railColor.bright('◉') : railColor.muted('○'),
  ).join(railColor.moss('─'));
}

/** A step opening: `◉  Step 2 of 7 — This repository   ●─◉─○─○─○─○─○`. */
export function railHeader(title: string, position?: { index: number; total: number }): string {
  const progress = position ? `   ${stepProgress(position.index, position.total)}` : '';
  return `  ${railColor.bright('◉')}  ${chalk.bold(position ? title.padEnd(44) : title)}${progress}`;
}

/** A step closing into a commit: the node fills, then the summary of the answers. */
export async function closeNode(summary: string, motion: boolean): Promise<void> {
  const line = (node: string) => `  ${node}  ${railColor.muted(summary)}`;
  await play(
    ['◌', '○', '◎'].map((node) => [line(railColor.bright(node))]),
    [line(railColor.green('●'))],
    { motion, delayMs: 45 },
  );
}

/** The hand-off: the rail turns into an arrow pointing at what to do next. */
export function railArrow(): string {
  return `  ${railColor.green('╰──▶')}`;
}

// ---------------------------------------------------------------------------
// Previews
// ---------------------------------------------------------------------------

const MAX_SLOT_ROWS = 6;

/** Each parallel agent forks its own slot (a worktree) off main. */
export function slotForkLines(slots: number): string[] {
  const label = (slot: number) => railColor.muted(`slot ${slot}`);
  if (slots <= 1) {
    return [`${railColor.green('main')} ${railColor.moss('──●─────')} ${label(1)}  ${chalk.dim('its own worktree, ports and data')}`];
  }
  const shown: Array<number | 'gap'> =
    slots <= MAX_SLOT_ROWS
      ? Array.from({ length: slots }, (_, k) => k + 1)
      : [...Array.from({ length: MAX_SLOT_ROWS - 2 }, (_, k) => k + 1), 'gap', slots];
  const indent = ' '.repeat(10);
  return shown.map((slot, row) => {
    if (row === 0) {
      return `${railColor.green('main')} ${railColor.moss('──●──┬──')} ${label(1)}  ${chalk.dim('its own worktree, ports and data')}`;
    }
    if (slot === 'gap') return `${indent}${railColor.moss('┆')}`;
    return `${indent}${railColor.moss(row === shown.length - 1 ? '╰──' : '├──')} ${label(slot)}`;
  });
}

export async function showSlotFork(slots: number, motion: boolean): Promise<void> {
  const lines = slotForkLines(slots);
  await play(rowByRow(lines), lines, { motion, delayMs: 60 });
}

/**
 * One agent turn as the chosen level records it, from the level descriptions
 * in core/telemetry-config.ts: Usage is tokens and cost; Outline adds a row
 * per step with its timing and outcome; Full adds the text.
 */
export function telemetryLevelPreview(level: TelemetryLevel): string[] {
  const { label } = describeTelemetryLevel(level);
  if (level === 'off') return [];
  const head = `What one agent turn records at ${label}:`;
  const row = (glyph: string, name: string, what: string, text?: string) =>
    `  ${railColor.moss(glyph)} ${name.padEnd(11)} ${railColor.muted(what)}${text && level === 'full' ? ` ${railColor.green(`+ ${text}`)}` : ''}`;
  if (level === 'usage') {
    return [head, `  turn          ${railColor.muted('tokens, per subagent too · cost, priced where it is received')}`, chalk.dim('  no steps, no text')];
  }
  return [
    head,
    `  turn          ${railColor.muted('tokens · cost')}`,
    row('├', 'prompt', 'when · how long', 'your prompt'),
    row('├', 'generation', 'how long · outcome', 'the reply'),
    row('├', 'tool call', 'how long · outcome', 'its input and output'),
    row('╰', 'subagent', 'how long · outcome'),
    chalk.dim(level === 'full' ? '  everything, text included' : '  no text: no prompt, reply or tool input and output'),
  ];
}

export async function showTelemetryLevelPreview(level: TelemetryLevel, motion: boolean): Promise<void> {
  const lines = telemetryLevelPreview(level);
  if (lines.length > 0) await play(rowByRow(lines), lines, { motion, delayMs: 40 });
}

export interface RouteDestination {
  name: string;
  detail: string;
}

/** Where agent sessions go: the hooked agents, branching to each destination. */
export function telemetryRouteLines(sources: readonly string[], destinations: readonly RouteDestination[]): string[] {
  const from = sources.length > 0 ? sources.join(', ') : 'your agents';
  if (destinations.length === 0) {
    return [from, `  ${railColor.moss('╰─────▶')} ${chalk.yellow('nowhere yet')}`];
  }
  const width = Math.max(...destinations.map((destination) => destination.name.length)) + 2;
  const to = (destination: RouteDestination) =>
    `${railColor.green('▶')} ${chalk.bold(destination.name.padEnd(width))}${railColor.muted(destination.detail)}`;
  if (destinations.length === 1) return [from, `  ${railColor.moss('╰─────')}${to(destinations[0])}`];
  return [
    from,
    `  ${railColor.moss('╰──┬──')}${to(destinations[0])}`,
    ...destinations
      .slice(1)
      .map((destination, k) => `     ${railColor.moss(k === destinations.length - 2 ? '╰──' : '├──')}${to(destination)}`),
  ];
}

export async function showTelemetryRoute(
  sources: readonly string[],
  destinations: readonly RouteDestination[],
  motion: boolean,
): Promise<void> {
  const lines = telemetryRouteLines(sources, destinations);
  await play(rowByRow(lines), lines, { motion, delayMs: 70 });
}

/** Where each proof goes: local notes always, then what was chosen. */
export function proofRouteLines(destinations: readonly RouteDestination[]): string[] {
  return telemetryRouteLines(['each proof'], destinations);
}

export async function showProofRoute(destinations: readonly RouteDestination[], motion: boolean): Promise<void> {
  const lines = proofRouteLines(destinations);
  await play(rowByRow(lines), lines, { motion, delayMs: 70 });
}

const MAX_PREVIEW_STAGES = 5;

/**
 * What a proof carries, on this repository's own last commit and verify
 * stages: the fields of the `factory-run` predicate (core/proof.ts) in the
 * git note git-factory writes, the trailers that point at it, and the check
 * that reads both. Labelled as a preview: nothing is attested, and the
 * trailer values are placeholders, never invented ids.
 */
export function proofPreviewLines(input: {
  commit?: { sha: string; subject: string };
  stages: readonly string[];
  harVersion: string;
}): string[] {
  const subject = input.commit
    ? input.commit.subject.length > 44
      ? `${input.commit.subject.slice(0, 43)}…`
      : input.commit.subject
    : '';
  const commit = input.commit
    ? `${railColor.green('●')}  ${chalk.yellow(input.commit.sha)}  ${subject}   ${railColor.green('✓ verified')}`
    : `${railColor.green('●')}  your next commit   ${railColor.green('✓ verified')}`;
  const stages =
    input.stages.length === 0
      ? 'your verify stages'
      : input.stages.length > MAX_PREVIEW_STAGES
        ? `${input.stages.slice(0, MAX_PREVIEW_STAGES).join(' · ')} +${input.stages.length - MAX_PREVIEW_STAGES}`
        : input.stages.join(' · ');
  const field = (name: string, value: string) => `${railColor.moss('┆')}    ${name.padEnd(8)} ${value}`;
  const trailer = (name: string, value: string, note = '') =>
    `${railColor.green('│')}  ${`${chalk.bold(`${name}:`)} ${value}`}${note ? `${' '.repeat(Math.max(2, 50 - name.length - value.length))}${railColor.muted(note)}` : ''}`;
  return [
    chalk.dim(`Preview — ${input.commit ? 'your last commit' : 'a commit'} once it passes a full verify, with a proof:`),
    commit,
    trailer('Work-Unit', '<source>:<id>', 'commit message trailers (notes+trailers)'),
    trailer('Factory-Run', '<run-id>; trace=<trace-id>', 'the verify run, and its trace'),
    trailer('Factory-Attestation', 'sha256:<digest>', 'seals the note below'),
    `${railColor.moss('┆')}  git note in refs/notes/factory${' '.repeat(22)}${railColor.muted('notes and notes+trailers')}`,
    field('stages', `${stages}  ${railColor.muted('results, timings, log digests')}`),
    field('tree', railColor.muted('the exact git tree that passed')),
    field('work', railColor.muted('its work unit (har env launch --work-id …)')),
    field('har', railColor.muted(input.harVersion)),
    field('never', railColor.muted('your code or log text')),
    `${railColor.moss('╰──▶')} ${chalk.bold('har proof verify main..HEAD')}  ${railColor.green('✓ L1')}  ${railColor.muted('the check a reviewer or CI runs')}`,
  ];
}
