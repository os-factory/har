import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The plugin logic ships as plain CommonJS inside the template so target repos
// run it without an install step; tests load the same file.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const review = require('../src/templates/plugins/ticket-review/.har/stages/ticket-review.cjs');

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'ticket-review', name), 'utf8');

interface Criterion {
  id: string;
  text: string;
  derived: boolean;
  checkedInTicket?: boolean;
  origin: { kind: string; section?: string; line: number };
}

describe('ticket-review extraction', () => {
  it('reads an explicit Acceptance criteria section first', () => {
    const { mode, criteria } = review.extractCriteria(fixture('explicit-section.md')) as {
      mode: string;
      criteria: Criterion[];
    };
    expect(mode).toBe('explicit-section');
    expect(criteria.map((c) => c.text)).toEqual([
      "Clicking **Export** downloads a CSV of the user's records.; Columns match the table view",
      'The export respects the active filters.',
      'Large exports (>10k rows) stream instead of buffering in memory.',
    ]);
    expect(criteria.map((c) => c.id)).toEqual(['AC-1', 'AC-2', 'AC-3']);
    expect(criteria.every((c) => !c.derived)).toBe(true);
    expect(criteria[0].origin).toMatchObject({ kind: 'explicit-section', section: 'Acceptance criteria' });
    expect(criteria[0].checkedInTicket).toBe(false);
    expect(criteria[1].checkedInTicket).toBe(true);
    expect(criteria[2].checkedInTicket).toBeUndefined();
  });

  it('falls back to a task list, ignoring code fences and comments', () => {
    const { mode, criteria } = review.extractCriteria(fixture('task-list.md'));
    expect(mode).toBe('task-list');
    expect(criteria.map((c: Criterion) => c.text)).toEqual([
      'GET /health returns 200 with {"status":"ok"}',
      'The endpoint does not require auth',
    ]);
  });

  it('derives criteria from the description and marks them derived', () => {
    const { mode, criteria } = review.extractCriteria(fixture('derived.md'));
    expect(mode).toBe('derived');
    expect(criteria.length).toBeGreaterThan(0);
    expect(criteria.every((c: Criterion) => c.derived)).toBe(true);
    expect(criteria.map((c: Criterion) => c.text).join(' ')).toContain('paginate the members list');
    expect(criteria.map((c: Criterion) => c.text)).not.toContain('Thanks!');
  });

  it('accepts a bold "Acceptance criteria" line and an indented list (issue #534 shape)', () => {
    const body = [
      '# Proposal',
      '',
      '  1. A new plugin',
      '',
      '  Acceptance criteria',
      '',
      '  - [ ] installs the plugin',
      '  - [ ] skips cleanly with no ticket',
      '',
      '  +++ Agent notes',
      '  - [ ] ignored',
      '  +++',
    ].join('\n');
    const { mode, criteria } = review.extractCriteria(body);
    expect(mode).toBe('explicit-section');
    expect(criteria.map((c: Criterion) => c.text)).toEqual([
      'installs the plugin',
      'skips cleanly with no ticket',
    ]);
  });

  it('returns none for an empty ticket', () => {
    expect(review.extractCriteria('')).toEqual({ mode: 'none', criteria: [] });
  });
});

describe('ticket-review report', () => {
  const criteria = [
    { id: 'AC-1', text: 'Export downloads a CSV', derived: false, origin: { kind: 'task-list', line: 1 } },
    { id: 'AC-2', text: 'Respects filters', derived: false, origin: { kind: 'task-list', line: 2 } },
    { id: 'AC-3', text: 'Streams | large exports', derived: true, origin: { kind: 'derived', line: 3 } },
    { id: 'AC-4', text: 'Works offline', derived: false, origin: { kind: 'task-list', line: 4 } },
  ];
  const assessment = {
    criteria: {
      'AC-1': { result: 'met', evidence: ['src/export.ts:10-40', 'test: tests/export.test.ts › csv'] },
      'AC-2': { result: 'met', evidence: ['src/untouched.ts'] },
      'AC-3': { result: 'not_met', evidence: [], notes: 'Out of scope, follow-up ticket.' },
      'AC-9': { result: 'met', evidence: [] },
    },
  };
  const input = {
    criteria,
    assessment,
    changedFiles: ['src/export.ts', 'tests/export.test.ts'],
    fileExists: () => true,
    ticket: { source: 'github', url: 'https://github.com/o/r/issues/1', title: 'Export' },
    extraction: { mode: 'task-list' },
    now: '2026-01-01T00:00:00.000Z',
  };

  it('gives every criterion a result, flags gaps, and passes by default', () => {
    const report = review.buildReport({ ...input, strict: false });
    expect(report.status).toBe('pass');
    expect(report.counts).toEqual({ met: 2, partial: 0, not_met: 1, not_verifiable: 0, unassessed: 1 });
    // AC-2 claims met, but its only evidence is a file this session did not change.
    expect(report.blocking).toEqual(['AC-2', 'AC-3', 'AC-4']);
    expect(report.unknownAssessmentIds).toEqual(['AC-9']);
    const byId = Object.fromEntries(report.criteria.map((r: { id: string }) => [r.id, r]));
    expect(byId['AC-1'].warnings).toEqual([]);
    expect(byId['AC-1'].evidence).toEqual([
      { type: 'file', ref: 'src/export.ts:10-40', path: 'src/export.ts', check: 'ok' },
      { type: 'test', ref: 'tests/export.test.ts › csv', path: 'tests/export.test.ts', name: 'csv' },
    ]);
    expect(byId['AC-2'].warnings).toEqual(['evidence file not changed in this session: src/untouched.ts']);
    expect(byId['AC-4'].result).toBe('unassessed');
  });

  it('fails in strict mode when a criterion is not met or unassessed', () => {
    expect(review.buildReport({ ...input, strict: true }).status).toBe('fail');
    const allMet = {
      criteria: Object.fromEntries(
        criteria.map((c) => [c.id, { result: 'met', evidence: ['src/export.ts'] }]),
      ),
    };
    expect(review.buildReport({ ...input, assessment: allMet, strict: true }).status).toBe('pass');
  });

  it('warns on met without evidence and non-met without notes', () => {
    const report = review.buildReport({
      ...input,
      assessment: { criteria: { 'AC-1': { result: 'met' }, 'AC-2': { result: 'partial', evidence: ['stage: unit-tests'] } } },
      strict: false,
    });
    expect(report.criteria[0].warnings).toEqual(['met without evidence']);
    expect(report.criteria[1].warnings).toEqual(['partial without notes explaining why']);
    expect(report.blocking).toEqual(expect.arrayContaining(['AC-1', 'AC-2']));
  });

  it('renders a Markdown summary table with gaps and escaped pipes', () => {
    const md = review.renderMarkdown(review.buildReport({ ...input, strict: false }));
    expect(md).toContain('## Ticket review');
    expect(md).toContain('[Export](https://github.com/o/r/issues/1)');
    expect(md).toContain('Coverage: **2/4 met** · 1 not met · 1 unassessed');
    expect(md).toContain('| ID | Criterion | Result | Evidence |');
    expect(md).toContain('| AC-1 | Export downloads a CSV | ✅ met | `src/export.ts:10-40` ✓<br>test: tests/export.test.ts › csv |');
    expect(md).toContain('Streams \\| large exports _(derived)_');
    expect(md).toContain('### Not covered');
    expect(md).toContain('- **AC-3** (❌ not met): Out of scope, follow-up ticket.');
    expect(md).toContain('### Review warnings');
    expect(md).toContain('| AC-2 | Respects filters | ⚠️ met, unconfirmed | `src/untouched.ts` |');
  });
});

describe('ticket-review evidence checks', () => {
  it('parses test references with and without a file', () => {
    expect(review.parseTestRef('tests/a.test.ts › suite › handles x')).toEqual({
      path: 'tests/a.test.ts',
      name: 'suite › handles x',
    });
    expect(review.parseTestRef('tests/a_test.py::test_x')).toEqual({ path: 'tests/a_test.py', name: 'test_x' });
    expect(review.parseTestRef('src/a.spec.ts')).toEqual({ path: 'src/a.spec.ts' });
    expect(review.parseTestRef('skip test')).toEqual({ name: 'skip test' });
  });

  it('confirms test and stage evidence and blocks met criteria whose evidence does not check out', () => {
    const criteria = [
      { id: 'AC-1', text: 'a', derived: false, origin: { kind: 'task-list', line: 1 } },
      { id: 'AC-2', text: 'b', derived: false, origin: { kind: 'task-list', line: 2 } },
    ];
    const report = review.buildReport({
      criteria,
      assessment: {
        criteria: {
          'AC-1': { result: 'met', evidence: ['test: tests/a.test.ts › works', 'stage: unit-tests'] },
          'AC-2': { result: 'met', evidence: ['test: skip test', 'stage: lint'] },
        },
      },
      changedFiles: [],
      checkTest: (ev: { name?: string }) =>
        ev.name === 'works' ? { ok: true } : { ok: false, reason: `test not found in the repo: "${ev.name}"` },
      checkStage: (id: string) =>
        id === 'unit-tests' ? { ok: true, source: 'this verify' } : { ok: false, reason: `stage ${id} failed in this verify` },
      strict: true,
    });
    expect(report.criteria[0].warnings).toEqual([]);
    expect(report.criteria[0].evidence.map((ev: { check?: string }) => ev.check)).toEqual(['ok', 'ok']);
    expect(report.criteria[1].warnings).toEqual([
      'test not found in the repo: "skip test"',
      'stage lint failed in this verify',
    ]);
    expect(report.blocking).toEqual(['AC-2']);
    expect(report.status).toBe('fail');
  });

  describe('against a real work dir and harness', () => {
    let root: string;
    let workDir: string;
    let harnessDir: string;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'har-ticket-evidence-'));
      workDir = path.join(root, 'wt');
      harnessDir = path.join(root, 'main', '.har');
      fs.mkdirSync(path.join(workDir, 'tests'), { recursive: true });
      fs.mkdirSync(path.join(harnessDir, 'slots'), { recursive: true });
      fs.writeFileSync(
        path.join(workDir, 'tests', 'health.test.ts'),
        "describe('health', () => { it('returns ok', () => {}); });\n",
      );
      execFileSync('git', ['init', '-q'], { cwd: workDir });
      execFileSync('git', ['add', '.'], { cwd: workDir });
      fs.writeFileSync(
        path.join(harnessDir, 'stages.json'),
        JSON.stringify({ stages: [{ id: 'unit-tests' }, { id: 'lint' }, { id: 'e2e' }, { id: 'docs' }] }),
      );
      fs.writeFileSync(
        path.join(harnessDir, 'slots', 'agent-1.json'),
        JSON.stringify({ createdAt: '2026-01-02T00:00:00.000Z' }),
      );
      const day = path.join(harnessDir, 'runs', '2026-01-02');
      fs.mkdirSync(day, { recursive: true });
      fs.writeFileSync(
        path.join(day, '10-00-00_verify_agent-1.json'),
        JSON.stringify({
          stageId: 'verify',
          status: 'fail',
          workDir,
          startedAt: '2026-01-02T10:00:00.000Z',
          result: { stages: [{ name: 'e2e', pass: true }, { name: 'docs', pass: false }] },
        }),
      );
      // Before the slot was launched: must be ignored.
      fs.writeFileSync(
        path.join(day, '09-00-00_lint_agent-1.json'),
        JSON.stringify({ stageId: 'lint', status: 'pass', workDir, startedAt: '2026-01-01T09:00:00.000Z' }),
      );
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('finds tests by file + name, or by name with git grep', () => {
      const check = review.makeTestChecker(workDir);
      expect(check({ path: 'tests/health.test.ts', name: 'health › returns ok' })).toEqual({ ok: true });
      expect(check({ path: 'tests/health.test.ts', name: 'returns 500' })).toEqual({
        ok: false,
        reason: 'test "returns 500" not found in tests/health.test.ts',
      });
      expect(check({ path: 'tests/missing.test.ts' })).toEqual({
        ok: false,
        reason: 'test file not found: tests/missing.test.ts',
      });
      expect(check({ name: 'returns ok' })).toEqual({ ok: true, path: 'tests/health.test.ts' });
      expect(check({ name: 'skip test' })).toEqual({ ok: false, reason: 'test not found in the repo: "skip test"' });
    });

    it('checks stages against this verify, then this session\'s run records', () => {
      const check = review.makeStageChecker({
        harnessDir,
        agentId: '1',
        workDir,
        env: { HAR_VERIFY_RESULTS: JSON.stringify([{ name: 'unit-tests', pass: true, ms: 5 }]) },
      });
      expect(check('unit-tests')).toEqual({ ok: true, source: 'this verify' });
      expect(check('e2e')).toEqual({ ok: true, source: path.join('runs', '2026-01-02', '10-00-00_verify_agent-1.json') });
      expect(check('docs').reason).toMatch(/^stage docs failed in its last run/);
      expect(check('lint')).toEqual({ ok: false, reason: 'stage lint has not run in this session' });
      expect(check('nope')).toEqual({ ok: false, reason: 'unknown stage: nope (not in .har/stages.json)' });
      expect(check('ticket-review').ok).toBe(false);
    });
  });
});

describe('ticket-review stage run', () => {
  let workDir: string;
  let harnessDir: string;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: workDir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'har-ticket-review-'));
    workDir = path.join(root, 'wt');
    harnessDir = path.join(root, 'main', '.har');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(harnessDir, { recursive: true });
    git('init', '-q');
    fs.writeFileSync(path.join(workDir, 'README.md'), 'hi\n');
    git('add', '.');
    git('commit', '-qm', 'init');
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workDir, encoding: 'utf8' }).trim();
    fs.mkdirSync(path.join(harnessDir, 'slots'));
    fs.writeFileSync(path.join(harnessDir, 'slots', 'agent-1.json'), JSON.stringify({ baseCommit: base }));
  });

  afterEach(() => {
    fs.rmSync(path.dirname(workDir), { recursive: true, force: true });
  });

  const env = (extra: Record<string, string> = {}) => ({
    AGENT_ID: '1',
    WORK_DIR: workDir,
    HAR_HARNESS_DIR: harnessDir,
    ...extra,
  });

  it('skips cleanly and passes when no ticket is bound', () => {
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const result = review.run([], env());
    stderr.mockRestore();
    expect(result.status).toBe('pass');
    expect(result.data).toMatchObject({ skipped: true, reason: 'no-ticket' });
    expect(fs.existsSync(path.join(workDir, '.har', 'artifacts', 'ticket-review'))).toBe(false);
  });

  it('skips a non-GitHub ticket without failing', () => {
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const result = review.run([], env({ HAR_WORK_URL: 'https://linear.app/acme/issue/ENG-1' }));
    stderr.mockRestore();
    expect(result.status).toBe('pass');
    expect(result.data).toMatchObject({ skipped: true });
  });

  it('pulls manual criteria, writes a skeleton assessment, and renders the report', () => {
    fs.writeFileSync(path.join(workDir, 'ticket.md'), fixture('task-list.md'));
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const first = review.run([], env({ TICKET_REVIEW_CRITERIA_FILE: 'ticket.md' }));
    expect(first.status).toBe('pass');
    expect(first.data.counts.unassessed).toBe(2);

    const outDir = path.join(workDir, '.har', 'artifacts', 'ticket-review');
    const criteriaDoc = JSON.parse(fs.readFileSync(path.join(outDir, 'criteria.json'), 'utf8'));
    expect(criteriaDoc.extraction.mode).toBe('task-list');
    expect(criteriaDoc.criteria).toHaveLength(2);
    const skeleton = JSON.parse(fs.readFileSync(path.join(outDir, 'assessment.json'), 'utf8'));
    expect(Object.keys(skeleton.criteria)).toEqual(['AC-1', 'AC-2']);

    // Agent implements and assesses.
    fs.mkdirSync(path.join(workDir, 'src'));
    fs.writeFileSync(path.join(workDir, 'src', 'health.ts'), 'export const ok = 1;\n');
    fs.writeFileSync(
      path.join(outDir, 'assessment.json'),
      JSON.stringify({
        criteria: {
          'AC-1': { result: 'met', evidence: ['src/health.ts'] },
          'AC-2': { result: 'not_verifiable', evidence: [], notes: 'Auth middleware is configured outside this repo.' },
        },
      }),
    );
    const strict = review.run([], env({ TICKET_REVIEW_CRITERIA_FILE: 'ticket.md', TICKET_REVIEW_STRICT: '1' }));
    stderr.mockRestore();
    expect(strict.status).toBe('pass');
    expect(strict.data.blocking).toEqual([]);

    const report = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
    expect(report.changedFiles).toEqual(expect.arrayContaining(['src/health.ts', 'ticket.md']));
    expect(report.criteria[0].warnings).toEqual([]);
    // Mirrored into the main checkout for har env artifacts.
    expect(fs.existsSync(path.join(harnessDir, 'artifacts', 'ticket-review', 'report.md'))).toBe(true);
    expect(fs.existsSync(path.join(harnessDir, 'artifacts', 'ticket-review', 'criteria.json'))).toBe(true);
  });

  it('keeps edited criteria on later runs until --refresh', () => {
    fs.writeFileSync(path.join(workDir, 'ticket.md'), fixture('task-list.md'));
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    review.run([], env({ TICKET_REVIEW_CRITERIA_FILE: 'ticket.md' }));
    const file = path.join(workDir, '.har', 'artifacts', 'ticket-review', 'criteria.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.criteria[0].text = 'Edited by the user';
    fs.writeFileSync(file, JSON.stringify(doc));
    review.run([], env({ TICKET_REVIEW_CRITERIA_FILE: 'ticket.md' }));
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).criteria[0].text).toBe('Edited by the user');
    review.run(['--refresh'], env({ TICKET_REVIEW_CRITERIA_FILE: 'ticket.md' }));
    stderr.mockRestore();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).criteria[0].text).toContain('GET /health');
  });

  it('fetches a GitHub issue through gh', () => {
    const calls: string[][] = [];
    const fake = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return JSON.stringify({ title: 'T', body: '- [ ] one', url: 'https://github.com/o/r/issues/7' });
    };
    const ticket = review.fetchGithubTicket('https://github.com/o/r/issues/7', fake);
    expect(calls[0]).toEqual(['gh', 'issue', 'view', '7', '--repo', 'o/r', '--json', 'title,body,url']);
    expect(ticket).toMatchObject({ source: 'github', title: 'T', body: '- [ ] one' });
  });
});
