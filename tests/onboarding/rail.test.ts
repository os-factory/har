import {
  motionAllowed,
  play,
  proofPreviewLines,
  proofRouteLines,
  slotForkLines,
  staticBanner,
  stepProgress,
  telemetryLevelPreview,
  telemetryRouteLines,
} from '../../src/cli/onboarding-rail';
import { getLinePrefix, setLinePrefix } from '../../src/utils/logging';

describe('onboarding rail', () => {
  afterEach(() => {
    setLinePrefix('');
    jest.restoreAllMocks();
  });

  it('animates only for a person at a terminal', () => {
    expect(motionAllowed({ isTTY: true }, {})).toBe(true);
    expect(motionAllowed({ isTTY: false }, {})).toBe(false);
    expect(motionAllowed({ isTTY: true }, { CI: 'true' })).toBe(false);
    expect(motionAllowed({ isTTY: true }, { HAR_NO_ANIMATION: '1' })).toBe(false);
    expect(motionAllowed({ isTTY: true }, { TERM: 'dumb' })).toBe(false);
  });

  it('prints only the final frame without motion, behind the line prefix', async () => {
    const lines: string[] = [];
    jest.spyOn(console, 'error').mockImplementation((line: string) => void lines.push(line));
    const write = jest.spyOn(process.stderr, 'write');
    setLinePrefix('> ');

    await play([['frame 1'], ['frame 2']], ['final a', 'final b'], { motion: false, delayMs: 0 });

    expect(lines).toEqual(['> final a', '> final b']);
    expect(write).not.toHaveBeenCalled();
    expect(getLinePrefix()).toBe('> ');
  });

  it('settles the banner on the graph, the wordmark and the tagline', () => {
    const banner = staticBanner();
    expect(banner[0]).toContain('●──┬──●');
    expect(banner[0]).toContain('█   █ ▄▀▀▀▄ █▀▀▀▄');
    expect(banner[banner.length - 1]).toContain('a reproducible place for your agents to work');
    expect(banner.join('\n')).not.toContain('○');
  });

  it('draws progress as done, current and ahead', () => {
    expect(stepProgress(2, 5)).toBe('●─●─◉─○─○');
  });

  it('forks one slot per parallel agent off main, eliding long runs', () => {
    expect(slotForkLines(1)).toEqual([expect.stringContaining('main ──●───── slot 1')]);
    const three = slotForkLines(3);
    expect(three).toHaveLength(3);
    expect(three[0]).toContain('main ──●──┬── slot 1');
    expect(three[1]).toBe('          ├── slot 2');
    expect(three[2]).toBe('          ╰── slot 3');
    const twelve = slotForkLines(12);
    expect(twelve).toHaveLength(6);
    expect(twelve[4]).toBe('          ┆');
    expect(twelve[5]).toBe('          ╰── slot 12');
  });

  it('previews one agent turn at each level, as the level descriptions say', () => {
    expect(telemetryLevelPreview('off')).toEqual([]);
    const usage = telemetryLevelPreview('usage').join('\n');
    expect(usage).toContain('records at Usage only');
    expect(usage).toContain('no steps, no text');
    expect(usage).not.toContain('tool call');
    const outline = telemetryLevelPreview('outline').join('\n');
    expect(outline).toContain('tool call');
    expect(outline).toContain('no text');
    expect(outline).not.toContain('+ your prompt');
    const full = telemetryLevelPreview('full').join('\n');
    expect(full).toContain('+ your prompt');
    expect(full).toContain('+ its input and output');
  });

  it('routes the hooked agents to each destination, or says nowhere', () => {
    expect(telemetryRouteLines(['Claude Code'], [])).toEqual(['Claude Code', '  ╰─────▶ nowhere yet']);
    expect(telemetryRouteLines([], [{ name: 'Mission Control', detail: 'here' }])).toEqual([
      'your agents',
      '  ╰─────▶ Mission Control  here',
    ]);
    expect(
      telemetryRouteLines(
        ['Claude Code', 'Codex'],
        [
          { name: 'Mission Control', detail: 'here' },
          { name: 'Kerno', detail: 'scope outline' },
        ],
      ),
    ).toEqual([
      'Claude Code, Codex',
      '  ╰──┬──▶ Mission Control  here',
      '     ╰──▶ Kerno            scope outline',
    ]);
  });

  it('previews a proof on the last commit with the repository’s own stages', () => {
    const lines = proofPreviewLines({
      commit: { sha: 'abc1234', subject: 'feat: login' },
      stages: ['typecheck', 'build', 'unit-tests', 'lint', 'e2e', 'docs', 'drift'],
      harVersion: '2.1.0',
    });
    expect(lines[0]).toContain('Preview — your last commit');
    expect(lines[1]).toBe('●  abc1234  feat: login   ✓ verified');
    expect(lines.join('\n')).toContain('typecheck · build · unit-tests · lint · e2e +2');
    expect(lines.join('\n')).toContain('refs/notes/factory');
    expect(lines.join('\n')).toContain('2.1.0');
    // The trailers that point at the note, as placeholders (no invented ids), and the check that reads both.
    expect(lines[2]).toMatch(/^│ {2}Work-Unit: <source>:<id> +commit message trailers \(notes\+trailers\)$/);
    expect(lines[3]).toContain('Factory-Run: <run-id>; trace=<trace-id>');
    expect(lines[4]).toContain('Factory-Attestation: sha256:<digest>');
    expect(lines.at(-1)).toContain('╰──▶ har proof verify main..HEAD  ✓ L1');

    const fresh = proofPreviewLines({ stages: [], harVersion: '2.1.0' });
    expect(fresh[1]).toContain('your next commit');
    expect(fresh.join('\n')).toContain('your verify stages');
  });

  it('routes each proof to local notes and the chosen destinations', () => {
    expect(
      proofRouteLines([
        { name: 'refs/notes/factory', detail: 'this machine, always' },
        { name: 'Kerno', detail: 'with its verify runs and agent telemetry' },
      ]),
    ).toEqual([
      'each proof',
      '  ╰──┬──▶ refs/notes/factory  this machine, always',
      '     ╰──▶ Kerno               with its verify runs and agent telemetry',
    ]);
  });
});
