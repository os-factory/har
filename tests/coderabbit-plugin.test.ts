import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The plugin logic ships as plain CommonJS inside the template so target repos
// run it without an install step; tests load the same file.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const review = require('../src/templates/plugins/coderabbit/.har/stages/code-review.cjs');

const ndjson = (events: object[]) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
const finding = (severity: string, fileName: string, title: string) => ({
  type: 'finding',
  severity,
  fileName,
  title,
  codegenInstructions: `Fix: ${title}`,
  startLine: 3,
  endLine: 4,
});
const COMPLETE = { type: 'complete', status: 'review_completed', findings: 0 };

describe('coderabbit review parsing', () => {
  it('reads findings, the complete event and errors, and skips non-JSON lines', () => {
    const parsed = review.parseReview(
      [
        JSON.stringify({ type: 'review_context', workingDirectory: '/w' }),
        JSON.stringify({ type: 'heartbeat' }),
        JSON.stringify(finding('major', 'a.ts', 'Null check')),
        'progress text',
        JSON.stringify(COMPLETE),
      ].join('\n'),
    );
    expect(parsed.context).toMatchObject({ workingDirectory: '/w' });
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.complete).toMatchObject({ status: 'review_completed' });
    expect(parsed.badLines).toBe(1);
  });

  it('flags errors, a missing complete event, failed outcomes and unreviewed files', () => {
    expect(review.incompleteReasons(review.parseReview(ndjson([COMPLETE])))).toEqual([]);
    expect(review.incompleteReasons(review.parseReview(ndjson([])))[0]).toMatch(/did not finish/);
    expect(
      review.incompleteReasons(review.parseReview(ndjson([{ type: 'error', errorType: 'auth', message: 'sign in' }, COMPLETE]))),
    ).toEqual(['CodeRabbit reported an error (auth): sign in']);
    expect(
      review.incompleteReasons(review.parseReview(ndjson([{ ...COMPLETE, outcome: 'failed', unreviewedFileCount: 2 }]))),
    ).toEqual(['the review failed: outcome "failed"', 'CodeRabbit did not review 2 file(s)']);
    expect(review.incompleteReasons(review.parseReview(ndjson([{ ...COMPLETE, outcome: 'completed_with_warnings' }])))).toEqual([]);
  });

  it('says why when CodeRabbit stopped to wait for sign-in (CLI 0.9.9 output, URLs removed)', () => {
    const notSignedIn = ndjson([
      { type: 'status', phase: 'auth', status: 'starting_login' },
      { type: 'action_required', phase: 'auth', action: 'open_fallback_url', message: 'Present this URL to the user now.' },
      { type: 'status', phase: 'auth', status: 'automatic_login_failed', message: 'Automatic login was cancelled.' },
      {
        type: 'action_required',
        phase: 'auth',
        action: 'run_interactive_login',
        message: 'This login attempt is closed. Ask the user to run coderabbit auth login in a user-controlled terminal.',
        command: 'coderabbit auth login',
      },
    ]);
    expect(review.incompleteReasons(review.parseReview(notSignedIn))).toEqual([
      'CodeRabbit is waiting for a person (run: coderabbit auth login): This login attempt is closed. Ask the user to run coderabbit auth login in a user-controlled terminal.',
      'the review did not finish: no "complete" event in review.ndjson',
    ]);
  });

  it('gives the same finding the same id across reviews', () => {
    const a = finding('major', 'a.ts', 'Null check');
    expect(review.findingId(a)).toBe(review.findingId({ ...a, startLine: 40, severity: 'minor' }));
    expect(review.findingId(a)).not.toBe(review.findingId({ ...a, fileName: 'b.ts' }));
  });

  it('blocks findings at or above the gate unless declined with a reason', () => {
    const parsed = review.parseReview(
      ndjson([finding('critical', 'a.ts', 'SQL injection'), finding('major', 'b.ts', 'Race'), finding('minor', 'c.ts', 'Naming'), COMPLETE]),
    );
    const raceId = review.findingId(finding('major', 'b.ts', 'Race'));
    const { declined } = review.normalizeDeclined({ [raceId]: 'Guarded by the lock in b.ts', stale: 'gone' });
    const outcome = review.evaluate({ parsed, gate: 'major', declined });
    expect(outcome.blocking.map((f: { file: string }) => f.file)).toEqual(['a.ts']);
    expect(outcome.declinedAtGate.map((f: { file: string }) => f.file)).toEqual(['b.ts']);
    expect(outcome.unknownDeclined).toEqual(['stale']);
    expect(review.evaluate({ parsed, gate: 'critical', declined: new Map() }).blocking).toHaveLength(1);
    expect(review.evaluate({ parsed, gate: 'minor', declined: new Map() }).blocking).toHaveLength(3);
  });

  it('rejects declined entries without a reason', () => {
    expect(review.normalizeDeclined({ abc: '  ' }).problems).toEqual(['declined.json: finding abc has no reason']);
    expect(review.normalizeDeclined(['x']).problems[0]).toMatch(/must be an object/);
  });
});

describe('coderabbit code-review stage run', () => {
  let root: string;
  let workDir: string;
  let harnessDir: string;
  let stderr: jest.SpyInstance;
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

  const out = (name: string) => path.join(workDir, '.har', 'artifacts', 'code-review', name);
  const saveReview = (events: object[], context = true) => {
    fs.mkdirSync(path.dirname(out('x')), { recursive: true });
    const all = context ? [{ type: 'review_context', workingDirectory: workDir }, ...events] : events;
    fs.writeFileSync(out('review.ndjson'), ndjson(all));
  };
  const run = (extra: Record<string, string> = {}) =>
    review.run({ AGENT_ID: '1', WORK_DIR: workDir, HAR_HARNESS_DIR: harnessDir, PATH: '', ...extra });
  const change = (file = 'src.ts', body = 'export const x = 1;\n') => fs.writeFileSync(path.join(workDir, file), body);
  const age = (file: string, seconds: number) => {
    const t = new Date(Date.now() - seconds * 1000);
    fs.utimesSync(file, t, t);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'har-coderabbit-'));
    fs.mkdirSync(path.join(root, 'wt'));
    workDir = fs.realpathSync(path.join(root, 'wt'));
    harnessDir = path.join(root, 'main', '.har');
    fs.mkdirSync(path.join(harnessDir, 'slots'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: workDir });
    fs.writeFileSync(path.join(workDir, '.gitignore'), '.har/artifacts/\n');
    fs.writeFileSync(path.join(workDir, 'README.md'), 'hi\n');
    execFileSync('git', ['add', '.'], { cwd: workDir, env: gitEnv });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: workDir, env: gitEnv });
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workDir, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(harnessDir, 'slots', 'agent-1.json'), JSON.stringify({ baseCommit }));
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stderr.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('skips and passes when the session changed nothing', () => {
    expect(run()).toMatchObject({ status: 'pass', skipped: true });
  });

  it('fails with install help when no review is saved and the CLI is missing', () => {
    change();
    const result = run();
    expect(result.status).toBe('fail');
    expect(result.error).toMatch(/coderabbit CLI not found/);
    expect(result.command).toMatch(/^coderabbit review --agent --base-commit [0-9a-f]{40} --include-untracked > /);
  });

  it('fails with the command to run when the CLI is installed but no review is saved', () => {
    change();
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'coderabbit'), '#!/bin/sh\n', { mode: 0o755 });
    const result = run({ PATH: bin });
    expect(result.status).toBe('fail');
    expect(result.error).toMatch(/no review at/);
    expect(result.actions[0]).toContain(result.command);
  });

  it('passes a current, complete review with only findings below the gate, and writes the report', () => {
    change();
    age(path.join(workDir, 'src.ts'), 60);
    saveReview([finding('minor', 'src.ts', 'Prefer const'), COMPLETE]);
    const result = run();
    expect(result).toMatchObject({ status: 'pass', findings_count: 1, blocking_count: 0, by_severity: { minor: 1 } });
    expect(fs.readFileSync(out('report.md'), 'utf8')).toMatch(/\*\*Pass\.\*\*[\s\S]*below gate/);
    expect(JSON.parse(fs.readFileSync(out('findings.json'), 'utf8'))).toHaveLength(1);
  });

  it('fails on a blocking finding, and passes once it is declined with a reason', () => {
    change();
    age(path.join(workDir, 'src.ts'), 60);
    const f = finding('major', 'src.ts', 'Unchecked input');
    saveReview([f, COMPLETE]);
    const failed = run();
    expect(failed.status).toBe('fail');
    expect(failed.blocking).toEqual([{ id: review.findingId(f), severity: 'major', location: 'src.ts:3-4', title: 'Unchecked input' }]);

    fs.writeFileSync(out('declined.json'), JSON.stringify({ [review.findingId(f)]: 'Validated by the caller' }));
    expect(run()).toMatchObject({ status: 'pass', declined_count: 1 });
    expect(fs.readFileSync(out('report.md'), 'utf8')).toContain('declined: Validated by the caller');
  });

  it('CODE_REVIEW_GATE changes which findings block, and a bad value warns', () => {
    change();
    age(path.join(workDir, 'src.ts'), 60);
    saveReview([finding('major', 'src.ts', 'Unchecked input'), COMPLETE]);
    expect(run({ CODE_REVIEW_GATE: 'critical' }).status).toBe('pass');
    const bad = run({ CODE_REVIEW_GATE: 'severe' });
    expect(bad).toMatchObject({ status: 'fail', gate: 'major' });
    expect(bad.warnings[0]).toMatch(/CODE_REVIEW_GATE=severe/);
  });

  it('fails when a changed file is newer than the review', () => {
    change();
    saveReview([COMPLETE]);
    age(out('review.ndjson'), 60);
    const result = run();
    expect(result.status).toBe('fail');
    expect(result.stale_files).toEqual(['src.ts']);
  });

  it('fails an incomplete review and one run in another directory', () => {
    change();
    age(path.join(workDir, 'src.ts'), 60);
    saveReview([{ type: 'error', errorType: 'rate_limit', message: 'Try again in 5 minutes' }]);
    expect(run().incomplete).toEqual([
      'CodeRabbit reported an error (rate_limit): Try again in 5 minutes',
      'the review did not finish: no "complete" event in review.ndjson',
    ]);

    saveReview([{ type: 'review_context', workingDirectory: '/somewhere/else' }, COMPLETE], false);
    const elsewhere = run();
    expect(elsewhere.status).toBe('fail');
    expect(elsewhere.incomplete[0]).toMatch(/ran in \/somewhere\/else/);
  });

  it('fails on a file that is not agent output', () => {
    change();
    fs.mkdirSync(path.dirname(out('x')), { recursive: true });
    fs.writeFileSync(out('review.ndjson'), 'Review completed. 2 findings.\n');
    expect(run().error).toMatch(/not coderabbit review --agent output/);
  });
});
