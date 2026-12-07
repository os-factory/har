import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyLine } from '../src/harness/lines';
import { createLine } from '../src/harness/line-create';
import { runLineGate } from '../src/core/lines';
import { cliLineHint, resolveVerifyLineStation, shellArg } from '../src/core/line-programs';
import { HarUsageError, isReportableError } from '../src/core/expected-errors';

// Leaving out --line is a usage mistake, by a person or an agent: it gets a message that names
// every line and the command to run again, and is never reported to Sentry (HAR-CLI-8).

const repos: string[] = [];
afterAll(() => repos.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function makeRepo(lines: 0 | 1 | 2): string {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'har-line-selection-'));
  repos.push(repoPath);
  fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }) + '\n');
  scaffoldHarnessBoilerplate(repoPath, { force: true, profile: 'cli' });
  if (lines >= 1) applyLine(repoPath, 'example-line');
  if (lines >= 2) {
    createLine(repoPath, { id: 'alpha-line', title: 'Alpha', stations: ['S1', 'S2'] });
    applyLine(repoPath, 'alpha-line');
  }
  return repoPath;
}

async function gateError(options: Parameters<typeof runLineGate>[0]): Promise<unknown> {
  return runLineGate(options).then(
    () => undefined,
    (err: unknown) => err,
  );
}

describe('choosing a factory line', () => {
  let silence: jest.SpyInstance[];
  beforeEach(() => {
    silence = [jest.spyOn(console, 'error').mockImplementation(() => undefined)];
  });
  afterEach(() => silence.forEach((spy) => spy.mockRestore()));

  describe('har line gate', () => {
    it('names every line and the line argument when several are installed (MCP)', async () => {
      const err = await gateError({ repoPath: makeRepo(2), station: 'S1' });

      expect(err).toBeInstanceOf(HarUsageError);
      expect((err as Error).message).toBe(
        'Multiple factory lines are installed (alpha-line, example-line). ' +
          'Pass one as the "line" argument, e.g. line: "alpha-line".',
      );
      expect(isReportableError(err)).toBe(false);
    });

    it("repeats the caller's command with --line on the CLI", async () => {
      const lineHint = cliLineHint((id) => `har line gate S2 --line ${id} --agent 3 --repo /x`);
      const err = await gateError({ repoPath: makeRepo(2), station: 'S2', agentId: 3, lineHint });
      expect((err as Error).message).toMatch(/Pass one with --line, e\.g\. har line gate S2 --line alpha-line --agent 3 --repo \/x$/);
    });

    it('suggests a line that has the station', async () => {
      const err = await gateError({ repoPath: makeRepo(2), station: 'S3' });
      expect((err as Error).message).toMatch(/e\.g\. line: "example-line"\.$/);
    });

    it('says so when no installed line has the station', async () => {
      const err = await gateError({ repoPath: makeRepo(2), station: 'S9' });
      expect(err).toBeInstanceOf(HarUsageError);
      expect((err as Error).message).toBe(
        'No installed factory line has station "S9" (installed: alpha-line, example-line).',
      );
    });

    it('is a usage mistake when no line is installed', async () => {
      const err = await gateError({ repoPath: makeRepo(0), station: 'S1' });
      expect(err).toBeInstanceOf(HarUsageError);
      expect((err as Error).message).toMatch(/^No factory line installed/);
    });

    it.each([
      ['an unknown line', { lineId: 'nope', station: 'S1' }, /^Line not installed: nope/],
      ['an unknown station', { lineId: 'example-line', station: 'S9' }, /^Unknown station "S9"/],
    ])('treats %s as a usage mistake', async (_case, input, message) => {
      const err = await gateError({ repoPath: makeRepo(2), ...input });
      expect(err).toBeInstanceOf(HarUsageError);
      expect((err as Error).message).toMatch(message);
    });

    it('does not ask for --line when exactly one line is installed', async () => {
      const err = await gateError({ repoPath: makeRepo(1), station: 'S1' });
      expect((err as Error | undefined)?.message ?? '').not.toMatch(/--line|No factory line/);
    });
  });

  describe('har env verify --station', () => {
    it('names every line and how to pass one when several are installed', () => {
      expect(() => resolveVerifyLineStation(makeRepo(2), { station: 'S1' })).toThrow(
        new HarUsageError(
          'Multiple factory lines are installed (alpha-line, example-line). ' +
            'Pass one as the "line" argument, e.g. line: "alpha-line".',
        ),
      );
      const lineHint = cliLineHint((id) => `har env verify 4 --line ${id} --station S1 --full`);
      expect(() => resolveVerifyLineStation(makeRepo(2), { station: 'S1', lineHint })).toThrow(
        /Pass one with --line, e\.g\. har env verify 4 --line alpha-line --station S1 --full$/,
      );
    });

    it('uses the only line when exactly one is installed', () => {
      expect(resolveVerifyLineStation(makeRepo(1), { station: 'S1' })).toEqual({
        factoryLine: 'example-line',
        station: 'S1',
      });
    });

    it.each([
      ['no line installed', 0 as const, { station: 'S1' }, /No factory line installed/],
      ['--line without --station', 1 as const, { line: 'example-line' }, /--line needs --station/],
      ['an unknown line', 1 as const, { line: 'nope', station: 'S1' }, /Line not installed: nope/],
      ['an unknown station', 1 as const, { line: 'example-line', station: 'S9' }, /Unknown station "S9"/],
    ])('treats %s as a usage mistake', (_case, lines, input, message) => {
      let thrown: unknown;
      try {
        resolveVerifyLineStation(makeRepo(lines), input);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(HarUsageError);
      expect((thrown as Error).message).toMatch(message);
    });
  });

  it('quotes shell arguments only when needed', () => {
    expect(shellArg('/repos/app')).toBe('/repos/app');
    expect(shellArg('/my repos/app')).toBe("'/my repos/app'");
    expect(shellArg("it's")).toBe("'it'\\''s'");
  });
});
