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
  it('reads findings and the complete event, and skips non-JSON lines', () => {
    const parsed = review.parseReview(
      [
        JSON.stringify({ type: 'review_context', workingDirectory: '/w' }),
        JSON.stringify({ type: 'heartbeat' }),
        JSON.stringify(finding('major', 'a.ts', 'Null check')),
        'progress text',
        JSON.stringify(COMPLETE),
      ].join('\n'),
    );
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

  it('reads the sign-in state from auth status --agent', () => {
    expect(review.parseAuthStatus('{"type":"status","phase":"auth","status":"not_authenticated","authenticated":false}\n')).toBe(false);
    expect(review.parseAuthStatus('{"type":"status","authenticated":true}\n')).toBe(true);
    expect(review.parseAuthStatus('{"authenticated":true,"reviewCredentialStatus":"reauthentication_required"}')).toBe(false);
    expect(review.parseAuthStatus('not json')).toBeUndefined();
  });

  it('reviews the whole session from the slot base', () => {
    expect(review.reviewArgs('abc123')).toEqual(['review', '--agent', '--base-commit', 'abc123', '--include-untracked']);
    expect(review.reviewArgs('')).toEqual(['review', '--agent', '--include-untracked']);
    const withKey = review.reviewArgs('abc123', { apiKey: 'cr-secret', region: 'eu' });
    expect(withKey.slice(-4)).toEqual(['--region', 'eu', '--api-key', 'cr-secret']);
    expect(review.redactArgs(withKey).join(' ')).not.toContain('cr-secret');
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
  let fakeCli: string;
  let baseCommit: string;
  let stderr: jest.SpyInstance;
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

  const out = (name: string) => path.join(workDir, '.har', 'artifacts', 'code-review', name);
  /** What the fake CLI prints for `review`, and what it says for `auth status`. */
  const fake = (events: object[], opts: { signedIn?: boolean; exit?: number; sleep?: number } = {}) => {
    fs.writeFileSync(path.join(root, 'review.ndjson'), ndjson(events));
    fs.writeFileSync(path.join(root, 'auth.ndjson'), ndjson([{ type: 'status', phase: 'auth', authenticated: opts.signedIn ?? true }]));
    fs.writeFileSync(path.join(root, 'exit'), String(opts.exit ?? 0));
    fs.writeFileSync(path.join(root, 'sleep'), String(opts.sleep ?? 0));
  };
  const run = (extra: Record<string, string> = {}) =>
    review.run({ AGENT_ID: '1', WORK_DIR: workDir, HAR_HARNESS_DIR: harnessDir, PATH: '/usr/bin:/bin', HARNESS_CODERABBIT_BIN: fakeCli, ...extra });
  const change = (file = 'src.ts', body = 'export const x = 1;\n') => fs.writeFileSync(path.join(workDir, file), body);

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
    baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workDir, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(harnessDir, 'slots', 'agent-1.json'), JSON.stringify({ baseCommit }));
    fakeCli = path.join(root, 'coderabbit');
    fs.writeFileSync(
      fakeCli,
      [
        '#!/bin/sh',
        `D='${root}'`,
        'if [ "$1" = auth ]; then cat "$D/auth.ndjson"; exit 0; fi',
        'pwd > "$D/cwd"; echo "$@" > "$D/args"',
        'sleep "$(cat "$D/sleep")"',
        'cat "$D/review.ndjson"; echo "cli stderr $*" >&2',
        'exit "$(cat "$D/exit")"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    fake([COMPLETE]);
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stderr.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('skips and passes without calling CodeRabbit when the session changed nothing', () => {
    expect(run()).toMatchObject({ status: 'pass', skipped: true });
    expect(fs.existsSync(path.join(root, 'args'))).toBe(false);
  });

  it('runs coderabbit review on the slot diff from the work dir and saves its output', () => {
    change();
    fake([finding('minor', 'src.ts', 'Prefer const'), COMPLETE]);
    const result = run();
    expect(result).toMatchObject({ status: 'pass', findings_count: 1, blocking_count: 0, by_severity: { minor: 1 } });
    expect(fs.readFileSync(path.join(root, 'args'), 'utf8').trim()).toBe(`review --agent --base-commit ${baseCommit} --include-untracked`);
    expect(fs.realpathSync(fs.readFileSync(path.join(root, 'cwd'), 'utf8').trim())).toBe(workDir);
    expect(fs.readFileSync(out('review.ndjson'), 'utf8')).toContain('Prefer const');
    expect(fs.readFileSync(out('coderabbit.log'), 'utf8')).toContain('cli stderr');
    expect(fs.readFileSync(out('report.md'), 'utf8')).toMatch(/\*\*Pass\.\*\*[\s\S]*below gate/);
    expect(JSON.parse(fs.readFileSync(out('findings.json'), 'utf8'))).toHaveLength(1);
  });

  it('fails with install help when the CLI is missing', () => {
    change();
    const result = run({ HARNESS_CODERABBIT_BIN: '' });
    expect(result.status).toBe('fail');
    expect(result.error).toMatch(/coderabbit CLI not found on PATH[\s\S]*install\.sh/);
  });

  it('fails without starting a review when the CLI is not signed in', () => {
    change();
    fake([COMPLETE], { signedIn: false });
    const result = run();
    expect(result.status).toBe('fail');
    expect(result.error).toMatch(/not signed in. Run coderabbit auth login[\s\S]*CODERABBIT_API_KEY/);
    expect(fs.existsSync(path.join(root, 'args'))).toBe(false);
  });

  it('reviews with CODERABBIT_API_KEY without a saved sign-in, and never writes the key out', () => {
    change();
    fake([finding('minor', 'src.ts', 'Prefer const'), COMPLETE], { signedIn: false });
    const result = run({ CODERABBIT_API_KEY: 'cr-secret-123', HARNESS_CODERABBIT_REGION: 'eu' });
    expect(result).toMatchObject({ status: 'pass', auth: 'api-key' });
    expect(fs.readFileSync(path.join(root, 'args'), 'utf8').trim()).toBe(
      `review --agent --base-commit ${baseCommit} --include-untracked --region eu --api-key cr-secret-123`,
    );
    expect(result.command).toMatch(/--api-key \*\*\*$/);
    expect(JSON.stringify(result)).not.toContain('cr-secret-123');
    for (const file of fs.readdirSync(out(''))) {
      expect(fs.readFileSync(out(file), 'utf8')).not.toContain('cr-secret-123');
    }
    expect(fs.readFileSync(out('coderabbit.log'), 'utf8')).toContain('--api-key ***');
  });

  it('ignores an unknown HARNESS_CODERABBIT_REGION with a warning', () => {
    change();
    const result = run({ CODERABBIT_API_KEY: 'k', HARNESS_CODERABBIT_REGION: 'mars' });
    expect(result.warnings[0]).toMatch(/HARNESS_CODERABBIT_REGION=mars/);
    expect(fs.readFileSync(path.join(root, 'args'), 'utf8')).not.toContain('--region');
  });

  it('fails on a blocking finding, and passes once it is declined with a reason', () => {
    change();
    const f = finding('major', 'src.ts', 'Unchecked input');
    fake([f, COMPLETE]);
    const failed = run();
    expect(failed.status).toBe('fail');
    expect(failed.blocking).toEqual([{ id: review.findingId(f), severity: 'major', location: 'src.ts:3-4', title: 'Unchecked input' }]);

    fs.writeFileSync(out('declined.json'), JSON.stringify({ [review.findingId(f)]: 'Validated by the caller' }));
    expect(run()).toMatchObject({ status: 'pass', declined_count: 1 });
    expect(fs.readFileSync(out('report.md'), 'utf8')).toContain('declined: Validated by the caller');
    expect(fs.existsSync(out('declined.json'))).toBe(true);
  });

  it('HARNESS_CODERABBIT_GATE changes which findings block, and a bad value warns', () => {
    change();
    fake([finding('major', 'src.ts', 'Unchecked input'), COMPLETE]);
    expect(run({ HARNESS_CODERABBIT_GATE: 'critical' }).status).toBe('pass');
    const bad = run({ HARNESS_CODERABBIT_GATE: 'severe' });
    expect(bad).toMatchObject({ status: 'fail', gate: 'major' });
    expect(bad.warnings[0]).toMatch(/HARNESS_CODERABBIT_GATE=severe/);
  });

  it('fails an incomplete review', () => {
    change();
    fake([{ type: 'error', errorType: 'rate_limit', message: 'Try again in 5 minutes' }], { exit: 1 });
    expect(run().incomplete).toEqual([
      'CodeRabbit reported an error (rate_limit): Try again in 5 minutes',
      'the review did not finish: no "complete" event in review.ndjson',
    ]);
  });

  it('fails a non-zero exit even when the stream looks complete', () => {
    change();
    fake([COMPLETE], { exit: 3 });
    expect(run().incomplete).toEqual(['coderabbit review exited 3']);
  });

  it('fails when the CLI prints no agent output, or runs past the time limit', () => {
    change();
    fs.writeFileSync(path.join(root, 'review.ndjson'), 'Review completed. 2 findings.\n');
    expect(run().error).toMatch(/exited 0 without --agent output/);

    fake([COMPLETE], { sleep: 5 });
    expect(run({ HARNESS_CODERABBIT_TIMEOUT_MS: '300' }).error).toMatch(/timed out/);
  });
});
