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
  source: string;
  checkedInTicket?: boolean;
  origin: { kind: string; section?: string; line: number };
}

interface Row {
  id: string;
  title: string;
  result: string;
  unverified?: boolean;
  evidence: Array<{ check?: string; stale?: boolean }>;
  warnings: string[];
}

describe('ticket-review extraction (rules only)', () => {
  it('reads an explicit Acceptance criteria section first', () => {
    const { mode, criteria } = review.extractCriteria(fixture('explicit-section.md')) as {
      mode: string;
      criteria: Criterion[];
    };
    expect(mode).toBe('ticket-section');
    expect(criteria.map((c) => c.text)).toEqual([
      "Clicking **Export** downloads a CSV of the user's records.; Columns match the table view",
      'The export respects the active filters.',
      'Large exports (>10k rows) stream instead of buffering in memory.',
    ]);
    expect(criteria.map((c) => c.id)).toEqual(['AC-1', 'AC-2', 'AC-3']);
    expect(criteria.every((c) => c.source === 'ticket')).toBe(true);
    expect(criteria[0].origin).toMatchObject({ kind: 'section', section: 'Acceptance criteria' });
    expect(criteria[0].checkedInTicket).toBe(false);
    expect(criteria[1].checkedInTicket).toBe(true);
  });

  it('falls back to a task list, ignoring code fences and comments', () => {
    const { mode, criteria } = review.extractCriteria(fixture('task-list.md'));
    expect(mode).toBe('ticket-task-list');
    expect(criteria.map((c: Criterion) => c.text)).toEqual([
      'GET /health returns 200 with {"status":"ok"}',
      'The endpoint does not require auth',
    ]);
  });

  it('does not guess when the ticket states no criteria', () => {
    expect(review.extractCriteria(fixture('no-criteria.md'))).toEqual({ mode: 'none', criteria: [] });
    expect(review.extractCriteria('')).toEqual({ mode: 'none', criteria: [] });
  });

  it('accepts a bare "Acceptance criteria" line and skips +++ / >>> collapsibles (#534 shape)', () => {
    const body = [
      '  Acceptance criteria',
      '',
      '  - [ ] installs the plugin',
      '  - [ ] skips cleanly with no ticket',
      '',
      '  +++ Agent notes',
      '  - [ ] ignored',
      '  +++',
      '>>> Linear notes',
      '- [ ] also ignored',
      '>>>',
    ].join('\n');
    const { mode, criteria } = review.extractCriteria(body);
    expect(mode).toBe('ticket-section');
    expect(criteria.map((c: Criterion) => c.text)).toEqual(['installs the plugin', 'skips cleanly with no ticket']);
  });
});

describe('ticket-review criteria lifecycle', () => {
  const criteria = [
    { id: 'AC-1', text: 'Members list is paginated', source: 'agent' },
    { id: 'AC-2', text: 'Sort order is kept across pages', source: 'agent' },
  ];

  it('locks once, ignores formatting edits, and flags real changes', () => {
    const doc: { criteria: typeof criteria; lock?: { hash: string; codeChangedBeforeLock: boolean } } = {
      criteria: criteria.map((c) => ({ ...c })),
    };
    expect(review.applyLock(doc, { now: 't0', head: 'abc', codeChanged: false })).toEqual({
      lockedNow: true,
      changedAfterLock: false,
    });
    expect(doc.lock?.codeChangedBeforeLock).toBe(false);

    doc.criteria[0].text = '  Members   list is paginated ';
    expect(review.applyLock(doc, { now: 't1', head: 'def', codeChanged: true }).changedAfterLock).toBe(false);

    doc.criteria[1].text = 'Sort order is reset when paging';
    expect(review.applyLock(doc, { now: 't2', head: 'def', codeChanged: true }).changedAfterLock).toBe(true);
  });

  it('records when criteria were set after coding started', () => {
    const doc: { criteria: typeof criteria; lock?: { codeChangedBeforeLock: boolean } } = { criteria };
    review.applyLock(doc, { now: 't0', head: 'abc', codeChanged: true });
    expect(doc.lock?.codeChangedBeforeLock).toBe(true);
  });

  it('shortens long criteria into a table title', () => {
    expect(review.shortTitle('Short one')).toBe('Short one');
    const title = review.shortTitle(
      'har env verify --full produces report.json and report.md, giving each criterion a result and evidence.',
    );
    expect(title.length).toBeLessThanOrEqual(61);
    expect(title.endsWith('…')).toBe(true);
  });

  it('reads a ticket.md the agent saved', () => {
    expect(review.parseTicketFile('# Export CSV\n\nSome body\n')).toEqual({ title: 'Export CSV', body: '\nSome body\n' });
    expect(review.parseTicketFile('No title')).toEqual({ title: undefined, body: 'No title' });
  });
});

describe('ticket-review report', () => {
  const criteria = [
    { id: 'AC-1', text: 'Export downloads a CSV', source: 'ticket' },
    { id: 'AC-2', text: 'Respects | filters', source: 'ticket' },
    { id: 'AC-3', text: 'Streams large exports', source: 'agent' },
    { id: 'AC-4', text: 'Works offline', source: 'agent' },
  ];
  const assessment = {
    criteria: {
      'AC-1': { result: 'met', title: 'CSV export', evidence: ['src/export.ts:10-40', 'stage: unit-tests'] },
      'AC-2': { result: 'met', evidence: ['src/untouched.ts'] },
      'AC-3': { result: 'not_met', title: 'Streaming', evidence: [], notes: 'Moved to #612.' },
    },
  };
  const base = {
    criteria,
    assessment,
    changedFiles: ['src/export.ts'],
    fileExists: () => true,
    checkStage: (id: string) => (id === 'unit-tests' ? { ok: true, source: 'this verify' } : { ok: false, reason: 'no' }),
    ticket: { source: 'github', url: 'https://github.com/o/r/issues/1', title: 'Export' },
    unconfirmed: ['AC-3', 'AC-4'],
    now: '2026-01-01T00:00:00.000Z',
  };

  it('gives every criterion a result and passes by default', () => {
    const report = review.buildReport({ ...base, strict: false, confirm: 'ask' });
    expect(report.status).toBe('pass');
    expect(report.counts).toEqual({ met: 2, partial: 0, not_met: 1, not_verifiable: 0, unassessed: 1 });
    const byId: Record<string, Row> = Object.fromEntries(report.criteria.map((r: Row) => [r.id, r]));
    expect(byId['AC-1'].title).toBe('CSV export');
    expect(byId['AC-1'].evidence.map((e) => e.check)).toEqual(['ok', 'ok']);
    expect(byId['AC-2'].unverified).toBe(true);
    expect(byId['AC-2'].warnings).toEqual(['evidence file not changed in this session: src/untouched.ts']);
    expect(byId['AC-4'].title).toBe('Works offline');
    expect(report.blocking).toEqual(['AC-2', 'AC-3', 'AC-4']);
  });

  it('fails on gaps in strict mode, and on unconfirmed drafts when confirmation is required', () => {
    expect(review.buildReport({ ...base, strict: true, confirm: 'ask' }).status).toBe('fail');
    const allMet = {
      criteria: Object.fromEntries(criteria.map((c) => [c.id, { result: 'met', evidence: ['src/export.ts'] }])),
    };
    expect(review.buildReport({ ...base, assessment: allMet, strict: true, confirm: 'ask' }).status).toBe('pass');
    expect(review.buildReport({ ...base, assessment: allMet, strict: false, confirm: 'required' }).status).toBe('fail');
    expect(
      review.buildReport({ ...base, assessment: allMet, unconfirmed: [], strict: false, confirm: 'required' }).status,
    ).toBe('pass');
    expect(
      review.buildReport({ ...base, assessment: allMet, strict: true, confirm: 'none', changedAfterLock: true }).status,
    ).toBe('fail');
  });

  it('flags evidence that changed after the assessment', () => {
    const report = review.buildReport({ ...base, fileChangedAfter: (p: string) => p === 'src/export.ts' });
    expect(report.criteria[0].warnings).toEqual(['src/export.ts changed after the assessment was written']);
    expect(report.criteria[0].evidence[0].stale).toBe(true);
  });

  it('renders a short PR table: AC, title, result, and why only for gaps', () => {
    const md = review.renderMarkdown(
      review.buildReport({ ...base, confirm: 'ask', changedAfterLock: true, lock: { codeChangedBeforeLock: false } }),
    );
    expect(md).toBe(
      [
        '## Ticket review: 1/4 met',
        '',
        '[Export](https://github.com/o/r/issues/1)',
        '',
        '| AC | What | Result | Why |',
        '|----|------|--------|-----|',
        '| AC-1 | CSV export | ✅ Met |  |',
        '| AC-2 | Respects \\| filters | ⚠️ Met, unverified | Evidence could not be confirmed |',
        '| AC-3 | Streaming | ❌ Not met | Moved to #612. |',
        '| AC-4 | Works offline | ❔ Not assessed | Not assessed yet |',
        '',
        '_AC-3, AC-4 drafted by the agent from the ticket, not confirmed by a person._',
        '_The criteria were edited after they were first locked._',
        '',
      ].join('\n'),
    );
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
      fs.writeFileSync(path.join(harnessDir, 'slots', 'agent-1.json'), JSON.stringify({ createdAt: '2026-01-02T00:00:00.000Z' }));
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
      // Before the slot was launched: ignored.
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
      expect(check({ path: 'tests/missing.test.ts' })).toEqual({ ok: false, reason: 'test file not found: tests/missing.test.ts' });
      expect(check({ name: 'returns ok' })).toEqual({ ok: true, path: 'tests/health.test.ts' });
      expect(check({ name: 'skip test' })).toEqual({ ok: false, reason: 'test not found in the repo: "skip test"' });
    });

    it("checks stages against this verify, then this session's run records", () => {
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

    it('also reads run records a worktree wrote to its own .har/runs', () => {
      const day = path.join(workDir, '.har', 'runs', '2026-01-03');
      fs.mkdirSync(day, { recursive: true });
      fs.writeFileSync(
        path.join(day, '08-00-00_verify_agent-1.json'),
        JSON.stringify({ stageId: 'verify', status: 'pass', workDir, startedAt: '2026-01-03T08:00:00.000Z', result: { stages: [{ name: 'lint', pass: true }] } }),
      );
      const check = review.makeStageChecker({ harnessDir, agentId: '1', workDir, env: {} });
      expect(check('lint')).toEqual({ ok: true, source: path.join('runs', '2026-01-03', '08-00-00_verify_agent-1.json') });
    });
  });
});

describe('ticket-review stage run', () => {
  let root: string;
  let workDir: string;
  let harnessDir: string;
  let ghBody: string;
  let ghFails: boolean;
  let stderr: jest.SpyInstance;

  const GH_URL = 'https://github.com/o/r/issues/7';
  const exec = () => {
    if (ghFails) throw new Error('gh: not logged in');
    return JSON.stringify({ title: 'Paginate members', body: ghBody, url: GH_URL });
  };
  const run = (args: string[] = [], extra: Record<string, string> = {}) =>
    review.run(args, { AGENT_ID: '1', WORK_DIR: workDir, HAR_HARNESS_DIR: harnessDir, ...extra }, { exec });
  const out = (name: string) => path.join(workDir, '.har', 'artifacts', 'ticket-review', name);
  const readOut = (name: string) => JSON.parse(fs.readFileSync(out(name), 'utf8'));

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'har-ticket-review-'));
    workDir = path.join(root, 'wt');
    harnessDir = path.join(root, 'main', '.har');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(path.join(harnessDir, 'slots'), { recursive: true });
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    execFileSync('git', ['init', '-q'], { cwd: workDir });
    fs.writeFileSync(path.join(workDir, '.gitignore'), '.har/artifacts/\n');
    fs.writeFileSync(path.join(workDir, 'README.md'), 'hi\n');
    execFileSync('git', ['add', '.'], { cwd: workDir, env });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: workDir, env });
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workDir, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(harnessDir, 'slots', 'agent-1.json'), JSON.stringify({ baseCommit }));
    fs.writeFileSync(path.join(harnessDir, 'stages.json'), JSON.stringify({ stages: [{ id: 'unit-tests' }] }));
    ghBody = fixture('task-list.md');
    ghFails = false;
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stderr.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('skips and passes when no ticket is bound', () => {
    const result = run();
    expect(result.status).toBe('pass');
    expect(result.data).toMatchObject({ skipped: true, reason: 'no-ticket' });
    expect(fs.existsSync(out(''))).toBe(false);
  });

  it('takes ticket criteria, locks them, and writes the report only in the work dir', () => {
    const result = run([], { HAR_WORK_URL: GH_URL });
    expect(result.status).toBe('pass');
    const doc = readOut('criteria.json');
    expect(doc.extraction).toBe('ticket-task-list');
    expect(doc.criteria.map((c: Criterion) => c.source)).toEqual(['ticket', 'ticket']);
    expect(doc.lock).toMatchObject({ codeChangedBeforeLock: false });
    expect(result.data.unconfirmed).toEqual([]);
    expect(fs.readFileSync(out('ticket.md'), 'utf8')).toContain('# Paginate members');
    expect(Object.keys(readOut('assessment.json').criteria)).toEqual(['AC-1', 'AC-2']);
    expect(fs.readFileSync(out('report.md'), 'utf8')).toContain('## Ticket review: 0/2 met');
    expect(fs.existsSync(path.join(harnessDir, 'artifacts'))).toBe(false);
    expect(result.data.actions.at(-1)).toMatch(/paste .*report\.md into its description/);
  });

  it('asks the agent to draft criteria when the ticket has none, then to confirm them', () => {
    ghBody = fixture('no-criteria.md');
    const first = run([], { HAR_WORK_URL: GH_URL });
    expect(first.status).toBe('pass');
    expect(first.data.state).toBe('needs-draft');
    expect(first.data.actions[0]).toMatch(/write 3–8 testable criteria to .*criteria\.json/);
    expect(run([], { HAR_WORK_URL: GH_URL, TICKET_REVIEW_STRICT: '1' }).status).toBe('fail');

    // The agent drafts.
    const doc = readOut('criteria.json');
    doc.criteria = [
      { id: 'AC-1', title: 'Paginated list', text: 'Members list is paginated', source: 'agent' },
      { id: 'AC-2', title: 'Sort kept', text: 'Sort order is kept across pages', source: 'agent' },
    ];
    fs.writeFileSync(out('criteria.json'), JSON.stringify(doc));

    const drafted = run([], { HAR_WORK_URL: GH_URL });
    expect(drafted.data.state).toBe('ready');
    expect(drafted.data.unconfirmed).toEqual(['AC-1', 'AC-2']);
    expect(drafted.data.actions.join('\n')).toMatch(/Show AC-1, AC-2 to the user .*do not wait/);
    expect(run([], { HAR_WORK_URL: GH_URL, TICKET_REVIEW_CONFIRM: 'required' }).status).toBe('fail');
    expect(run([], { HAR_WORK_URL: GH_URL, TICKET_REVIEW_CONFIRM: 'none' }).data.actions.join('\n')).not.toMatch(/Show AC-1/);
    expect(fs.readFileSync(out('report.md'), 'utf8')).toContain('_AC-1, AC-2 drafted by the agent from the ticket, not confirmed by a person._');

    const confirmed = run(['--confirm'], { HAR_WORK_URL: GH_URL, TICKET_REVIEW_CONFIRM: 'required' });
    expect(confirmed.status).toBe('pass');
    expect(confirmed.data.unconfirmed).toEqual([]);
    expect(readOut('criteria.json').confirmedAt).toBeTruthy();
    expect(fs.readFileSync(out('report.md'), 'utf8')).toContain('_Criteria drafted by the agent from the ticket and confirmed._');
  });

  it('does not count lockfiles from an install as coding started', () => {
    fs.writeFileSync(path.join(workDir, 'package-lock.json'), '{}\n');
    run([], { HAR_WORK_URL: GH_URL });
    expect(readOut('criteria.json').lock.codeChangedBeforeLock).toBe(false);
  });

  it('flags criteria edited after the lock, and criteria set after coding started', () => {
    fs.writeFileSync(path.join(workDir, 'feature.ts'), 'export {};\n'); // coding already started
    run([], { HAR_WORK_URL: GH_URL });
    expect(readOut('criteria.json').lock.codeChangedBeforeLock).toBe(true);

    const doc = readOut('criteria.json');
    doc.criteria[1].text = 'The endpoint requires auth';
    fs.writeFileSync(out('criteria.json'), JSON.stringify(doc));
    const result = run([], { HAR_WORK_URL: GH_URL });
    expect(result.data.problems).toContain('criteria-changed-after-lock');
    const md = fs.readFileSync(out('report.md'), 'utf8');
    expect(md).toContain('_The criteria were edited after they were first locked._');
    expect(md).toContain('_The criteria were set after coding had started._');
  });

  it('notices a changed ticket and retakes the criteria on --refresh', () => {
    run([], { HAR_WORK_URL: GH_URL });
    ghBody = '- [ ] A brand new requirement';
    const changed = run([], { HAR_WORK_URL: GH_URL });
    expect(changed.data.problems).toContain('ticket-changed');
    expect(changed.data.actions.join('\n')).toMatch(/-- --refresh/);
    run(['--refresh'], { HAR_WORK_URL: GH_URL });
    expect(readOut('criteria.json').criteria.map((c: Criterion) => c.text)).toEqual(['A brand new requirement']);
  });

  it('keeps reviewing with stored criteria when gh fails later', () => {
    run([], { HAR_WORK_URL: GH_URL });
    ghFails = true;
    const result = run([], { HAR_WORK_URL: GH_URL });
    expect(result.data.state).toBe('ready');
    expect(result.data.total).toBe(2);
    expect(result.data.problems).not.toContain('ticket-changed');
  });

  it('asks the agent to fetch tickets from other trackers, then reads ticket.md', () => {
    const env = { HAR_WORK_URL: 'https://linear.app/acme/issue/BE-1/x', HAR_WORK_SOURCE: 'linear' };
    const first = run([], env);
    expect(first.status).toBe('pass');
    expect(first.data.state).toBe('needs-ticket');
    expect(first.data.actions[0]).toMatch(/Fetch https:\/\/linear\.app\/acme\/issue\/BE-1\/x with your tracker tool/);

    fs.writeFileSync(out('ticket.md'), `# Export CSV\n\n${fixture('explicit-section.md')}`);
    const second = run([], env);
    expect(second.data.state).toBe('ready');
    const doc = readOut('criteria.json');
    expect(doc.ticket).toMatchObject({ source: 'linear', title: 'Export CSV' });
    expect(doc.criteria).toHaveLength(3);
  });

  it('checks the assessment and warns when evidence changed after it', () => {
    run([], { HAR_WORK_URL: GH_URL });
    fs.mkdirSync(path.join(workDir, 'src'));
    fs.writeFileSync(path.join(workDir, 'src', 'health.ts'), 'export const ok = 1;\n');
    fs.writeFileSync(
      out('assessment.json'),
      JSON.stringify({
        criteria: {
          'AC-1': { result: 'met', title: 'Health endpoint', evidence: ['src/health.ts'] },
          'AC-2': { result: 'not_verifiable', title: 'No auth', notes: 'Auth is configured outside this repo.' },
        },
      }),
    );
    const assessedAt = fs.statSync(out('assessment.json')).mtime;
    const clean = run([], { HAR_WORK_URL: GH_URL, TICKET_REVIEW_STRICT: '1' });
    expect(clean.status).toBe('pass');
    expect(clean.data.blocking).toEqual([]);

    const later = new Date(assessedAt.getTime() + 60_000);
    fs.utimesSync(path.join(workDir, 'src', 'health.ts'), later, later);
    const stale = run([], { HAR_WORK_URL: GH_URL });
    expect(readOut('report.json').criteria[0].warnings).toEqual(['src/health.ts changed after the assessment was written']);
    expect(stale.status).toBe('pass');
  });

  it('fetches a GitHub issue through gh', () => {
    const calls: string[][] = [];
    const fake = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return JSON.stringify({ title: 'T', body: '- [ ] one', url: GH_URL });
    };
    const ticket = review.fetchGithubTicket(GH_URL, fake);
    expect(calls[0]).toEqual(['gh', 'issue', 'view', '7', '--repo', 'o/r', '--json', 'title,body,url']);
    expect(ticket).toMatchObject({ source: 'github', title: 'T', body: '- [ ] one' });
  });
});
