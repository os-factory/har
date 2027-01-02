import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { validateHarnessEnv } from '../packages/schemas/src/harness-env';
import { readPluginManifest } from '../src/harness/plugins';

// The plugin logic ships as plain CommonJS inside the template so target repos
// run it without an install step; tests load the same file.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const stage = require('../src/templates/plugins/clearance/.har/stages/stored-review.cjs') as ClearanceStage;

interface Finding {
  id?: string;
  severity?: string;
  status?: string;
  title?: string;
  detail?: string;
  reason?: string;
  dismissReason?: string;
  completedAt?: string;
  completed?: boolean;
  locations?: Array<{ path?: string; lineRange?: { start?: number; end?: number } }>;
}

interface ExecResult {
  code?: number | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
}

interface ExecOptions {
  stdoutFile: string;
  stderrFile: string;
  cwd?: string;
  timeoutMs?: number;
}

interface StageResult {
  status: string;
  summary?: string;
  error?: string;
  skipped?: boolean;
  auth?: string;
  base?: string;
  command?: string;
  blocking_count?: number;
  declined_count?: number;
  declined?: Array<{ id: string; reason: string }>;
  review_id?: string;
  warnings?: string[];
}

interface ClearanceStage {
  findingId: (event: Finding) => string;
  evaluate: (input: { findings: Finding[]; gate: string; declined: Map<string, string> }) => {
    blocking: Array<{ id: string; severity: string }>;
    declinedAtGate: Array<{ id: string; declined: string }>;
    findings: Array<{ id: string; blocking: boolean; severity: string }>;
  };
  normalizeSeverity: (value: string) => string;
  run: (env: NodeJS.ProcessEnv, deps?: { exec?: (cli: string, args: string[], opts: ExecOptions) => ExecResult }) => StageResult;
  redact: (text: string, env: NodeJS.ProcessEnv) => string;
  resolveCli: (env: NodeJS.ProcessEnv, workDir: string) => string;
  renderMarkdown: (result: { status: string; summary: string; gate: string; findingsList: unknown[] }) => string;
}

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'dev@example.com',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'dev@example.com',
};

function git(dir: string, args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...gitEnv };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', env }).trim();
}

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearance-repo-'));
  git(dir, ['init', '-q', '-b', 'main']);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'module.exports = {};\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'init']);
  return dir;
}

function commitChange(dir: string): void {
  fs.appendFileSync(path.join(dir, 'src', 'app.js'), '\n// change\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'change']);
}

function shas(dir: string): { base: string; head: string } {
  return {
    base: git(dir, ['merge-base', 'HEAD', 'main']),
    head: git(dir, ['rev-parse', 'HEAD']),
  };
}

function review(range: { base: string; head: string }, findings: Finding[]): string {
  return JSON.stringify({
    id: '22222222-2222-4222-8222-222222222222',
    createdAt: '2026-12-18T12:00:00.000Z',
    range: { baseSHA: range.base, headSHA: range.head },
    summary: { headline: 'Review', overview: 'ok' },
    findings,
  });
}

function mustFix(status: string, extra: Partial<Finding> = {}): Finding {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    severity: 'mustFix',
    status,
    title: 'Live key in the query',
    locations: [{ path: 'src/app.js', lineRange: { start: 1, end: 1 } }],
    ...extra,
  };
}

function verbOf(args: string[]): string {
  // Match the real CLI: the verb is first, and -C follows it.
  if (!args[0] || args[0].startsWith('-')) return '';
  return args[0];
}

function fakeClearance(script: (verb: string) => ExecResult) {
  const calls: string[][] = [];
  const exec = (_cli: string, args: string[], opts: ExecOptions): ExecResult => {
    calls.push(args);
    const result = script(verbOf(args));
    fs.writeFileSync(opts.stdoutFile, result.stdout || '');
    if (result.stderr) fs.appendFileSync(opts.stderrFile, result.stderr);
    return { code: result.code ?? 0, timedOut: Boolean(result.timedOut) };
  };
  return { exec, calls };
}

function contextOk(): ExecResult {
  return { stdout: JSON.stringify({ hasConfiguration: true, repoUUID: '11111111-1111-4111-8111-111111111111' }) };
}

let fakeBin = '';

function runIn(dir: string, env: NodeJS.ProcessEnv, script: (verb: string) => ExecResult): { result: StageResult; calls: string[][] } {
  const fake = fakeClearance(script);
  const merged: NodeJS.ProcessEnv = { ...env };
  if (merged.HARNESS_CLEARANCE_BIN === 'bin/clearance') merged.HARNESS_CLEARANCE_BIN = fakeBin;
  const result = stage.run(
    {
      ...process.env,
      HOME: merged.HOME || os.homedir(),
      PATH: '/usr/bin:/bin',
      AGENT_ID: '1',
      WORK_DIR: dir,
      ...merged,
    },
    { exec: fake.exec },
  );
  return { result, calls: fake.calls };
}

describe('clearance finding ids and the gate', () => {
  const declined = new Map<string, string>();

  it('hashes the file and the title, and stays stable for the sample decline id', () => {
    const event = {
      title: 'Live key in the query for person@example.com',
      locations: [{ path: 'src/app.js' }],
    };
    expect(stage.findingId(event)).toBe('0ee3ca3554');
    expect(stage.findingId(event)).toBe(stage.findingId({ ...event }));
  });

  it('blocks a pending or accepted-but-open finding at the gate, and passes dismissed, applied, and below-gate findings', () => {
    const findings = [
      mustFix('pending'),
      mustFix('dismissed', { title: 'Dismissed one', reason: 'Not our code' }),
      mustFix('accepted', { title: 'Accepted open' }),
      mustFix('accepted', { title: 'Applied', completedAt: '2026-12-18T12:00:00Z' }),
      { ...mustFix('pending', { title: 'A nit' }), severity: 'nit' },
      { ...mustFix('pending', { title: 'Weird' }), severity: 'cosmic' },
    ];
    const outcome = stage.evaluate({ findings, gate: 'must-fix', declined });
    const blocking = outcome.blocking.map((row) => row.id);
    expect(blocking).toContain(stage.findingId(findings[0]));
    expect(blocking).toContain(stage.findingId(findings[2]));
    expect(blocking).toContain(stage.findingId(findings[5]));
    expect(blocking).not.toContain(stage.findingId(findings[1]));
    expect(blocking).not.toContain(stage.findingId(findings[3]));
    expect(blocking).not.toContain(stage.findingId(findings[4]));
    expect(outcome.declinedAtGate.map((row) => row.declined)).toContain('Not our code');
    const report = stage.renderMarkdown({
      status: 'pass',
      summary: 'ok',
      gate: 'must-fix',
      findingsList: outcome.findings,
    });
    expect(report).toMatch(/\| applied \|/);
    expect(report).toMatch(/Applied/);
  });

  it('a declined id clears a pending finding', () => {
    const event = mustFix('pending');
    const id = stage.findingId(event);
    const outcome = stage.evaluate({ findings: [event], gate: 'must-fix', declined: new Map([[id, 'fixed in the caller']]) });
    expect(outcome.blocking).toEqual([]);
    expect(outcome.declinedAtGate).toEqual([expect.objectContaining({ id, declined: 'fixed in the caller' })]);
  });

  it('maps stored severities onto the gate ranks', () => {
    expect(stage.normalizeSeverity('error')).toBe('mustFix');
    expect(stage.normalizeSeverity('warning')).toBe('shouldFix');
    expect(stage.normalizeSeverity('info')).toBe('nit');
    const warning = stage.evaluate({
      findings: [{ ...mustFix('pending'), severity: 'warning' }],
      gate: 'must-fix',
      declined,
    });
    expect(warning.blocking).toEqual([]);
    const nitGate = stage.evaluate({
      findings: [{ ...mustFix('pending'), severity: 'info', title: 'Style' }],
      gate: 'nit',
      declined,
    });
    expect(nitGate.blocking).toHaveLength(1);
  });
});

describe('clearance stage run', () => {
  const dirs: string[] = [];
  beforeAll(() => {
    fakeBin = path.join(os.tmpdir(), `clearance-bin-${process.pid}`);
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(fakeBin, 0o755);
  });
  afterAll(() => {
    fs.rmSync(fakeBin, { force: true });
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  function repo(): string {
    const dir = initRepo();
    dirs.push(dir);
    return dir;
  }

  function withChange(dir: string): { base: string; head: string } {
    git(dir, ['checkout', '-q', '-b', 'slot']);
    commitChange(dir);
    return shas(dir);
  }

  it('accepts the clearance settings and rejects an unknown gate', () => {
    const settings = readPluginManifest('clearance').settings ?? [];
    const ok = validateHarnessEnv({
      HARNESS_PROJECT_NAME: 'fixture',
      HARNESS_CLEARANCE_GATE: 'should-fix',
      HARNESS_CLEARANCE_TIMEOUT_MS: '60000',
      HARNESS_CLEARANCE_BIN: 'bin/clearance',
    }, settings);
    expect(ok.ok).toBe(true);
    const bad = validateHarnessEnv({ HARNESS_PROJECT_NAME: 'fixture', HARNESS_CLEARANCE_GATE: 'major' }, settings);
    expect(bad.ok).toBe(false);
    expect(bad.issues.some((issue) => issue.key === 'HARNESS_CLEARANCE_GATE')).toBe(true);
  });

  it('skips an empty diff and a diff that only touches .har, without calling clearance', () => {
    const dir = repo();
    const empty = runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, () => ({ code: 1, stdout: 'nope' }));
    expect(empty.result).toMatchObject({ status: 'pass', skipped: true });
    expect(empty.calls).toEqual([]);

    git(dir, ['checkout', '-q', '-b', 'slot']);
    fs.mkdirSync(path.join(dir, '.har'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.har', 'note'), 'x\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'har']);
    const onlyHarness = runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, () => ({ code: 1 }));
    expect(onlyHarness.result.skipped).toBe(true);
    expect(onlyHarness.calls).toEqual([]);
  });

  it('fails when the worktree has files a commit range cannot cover', () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x\n');
    const { result, calls } = runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, () => contextOk());
    expect(result.status).toBe('fail');
    expect(result.error).toMatch(/Uncommitted or untracked/);
    expect(calls).toEqual([]);
  });

  it('ignores a slot file that belongs to a different work dir', () => {
    const dir = repo();
    const range = withChange(dir);
    const harness = fs.mkdtempSync(path.join(os.tmpdir(), 'clearance-harness-'));
    dirs.push(harness);
    fs.mkdirSync(path.join(harness, 'slots'), { recursive: true });
    fs.writeFileSync(
      path.join(harness, 'slots', 'agent-1.json'),
      `${JSON.stringify({ baseCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', workDir: '/somewhere/else' })}\n`,
    );
    const { result } = runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance', HAR_HARNESS_DIR: harness }, (verb) => {
      if (verb === 'context') return contextOk();
      if (verb === 'list') {
        return { stdout: JSON.stringify([{ id: '22222222-2222-4222-8222-222222222222', createdAt: '2026-12-18T12:00:00.000Z', range: { baseSHA: range.base, headSHA: range.head } }]) };
      }
      return { stdout: review(range, []) };
    });
    expect(result.status).toBe('pass');
    expect(result.base).toBe(range.base);
  });

  it('fails when the CLI is missing', () => {
    const dir = repo();
    withChange(dir);
    const { result } = runIn(dir, { PATH: '/usr/bin:/bin' }, () => contextOk());
    expect(result.status).toBe('fail');
    expect(result.error).toMatch(/clearance CLI not found/);
  });

  it('fails fast when context says the app is unavailable', () => {
    const dir = repo();
    withChange(dir);
    const { result, calls } = runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, (verb) => {
      if (verb === 'context') {
        return {
          code: 69,
          stderr: `Error: Clearance is not available\n${JSON.stringify({ code: 'appUnavailable', message: 'Clearance is not available', recovery: 'Open Clearance' })}\n`,
        };
      }
      return { code: 0, stdout: '[]' };
    });
    expect(result.status).toBe('fail');
    expect(result.error).toMatch(/appUnavailable/);
    expect(result.error).toMatch(/Open Clearance/);
    expect(calls.map((args) => args[0])).toEqual(['context']);
  });

  it('passes a matching review whose must-fix finding is dismissed, and redacts home paths and emails', () => {
    const dir = repo();
    const range = withChange(dir);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clearance-home-'));
    dirs.push(home);
    const shown = review(range, [
      {
        ...mustFix('dismissed', { reason: 'Dismissed in the app' }),
        title: 'Live key in the query for person@example.com',
        detail: `token in ${home}/secrets`,
      },
    ]);
    const { result } = runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance', HOME: home }, (verb) => {
      if (verb === 'context') {
        return { stdout: JSON.stringify({ storageDirectory: `${home}/Library/Clearance`, hasConfiguration: true }) };
      }
      if (verb === 'list') return { stdout: JSON.stringify([{ id: '22222222-2222-4222-8222-222222222222', createdAt: '2026-12-18T12:00:00.000Z', range: { baseSHA: range.base.slice(0, 12), headSHA: range.head } }]) };
      if (verb === 'show') return { stdout: shown, stderr: `wrote ${home}/Library for person@example.com\n` };
      return { code: 1, stdout: '' };
    });
    expect(result).toMatchObject({ status: 'pass', auth: 'none', blocking_count: 0, review_id: '22222222-2222-4222-8222-222222222222' });
    expect(result.command).toContain('-C <main-worktree>');
    expect(result.command).not.toContain(home);
    expect(JSON.stringify(result)).not.toContain(home);
    expect(JSON.stringify(result)).not.toContain('person@example.com');
    const outDir = path.join(dir, '.har', 'artifacts', 'stored-review');
    for (const file of ['review.json', 'report.json', 'findings.json', 'clearance.log', 'report.md']) {
      const text = fs.readFileSync(path.join(outDir, file), 'utf8');
      expect(text).not.toContain(home);
      expect(text).not.toContain('person@example.com');
      expect(text).not.toContain('dev@example.com');
    }
    expect(fs.readFileSync(path.join(outDir, 'review.json'), 'utf8')).toContain('<home>');
    expect(fs.readFileSync(path.join(outDir, 'review.json'), 'utf8')).toContain('<email>');
    expect(fs.readFileSync(path.join(outDir, 'clearance.log'), 'utf8')).toContain('<email>');
    expect(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8')).toContain('Dismissed in the app');
  });

  it('blocks a pending must-fix, and a decline reason is copied into the report and kept on disk', () => {
    const dir = repo();
    const range = withChange(dir);
    const event = mustFix('pending');
    const id = stage.findingId(event);
    const outDir = path.join(dir, '.har', 'artifacts', 'stored-review');
    fs.mkdirSync(outDir, { recursive: true });
    const script = (verb: string): ExecResult => {
      if (verb === 'context') return contextOk();
      if (verb === 'list') return { stdout: JSON.stringify([{ id: '22222222-2222-4222-8222-222222222222', createdAt: '2026-12-18T12:00:00.000Z', range: { baseSHA: range.base, headSHA: range.head } }]) };
      return { stdout: review(range, [event]) };
    };
    fs.writeFileSync(path.join(outDir, 'declined.json'), `${JSON.stringify({ [id]: 'fixed in the caller' })}\n`);
    const declined = runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, script);
    expect(declined.result.status).toBe('pass');
    expect(declined.result.declined).toEqual([{ id, reason: 'fixed in the caller' }]);
    const findings = fs.readFileSync(path.join(outDir, 'findings.json'), 'utf8');
    const report = fs.readFileSync(path.join(outDir, 'report.json'), 'utf8');
    expect(findings).toContain('fixed in the caller');
    expect(report).toContain('fixed in the caller');
    expect(fs.readFileSync(path.join(outDir, 'declined.json'), 'utf8')).toContain('fixed in the caller');

    fs.rmSync(path.join(outDir, 'declined.json'));
    const blocking = runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, script);
    expect(blocking.result.status).toBe('fail');
    expect(blocking.result.blocking_count).toBe(1);
  });

  it('honors the gate setting', () => {
    const dir = repo();
    const range = withChange(dir);
    const nit = { ...mustFix('pending', { title: 'Name is long' }), severity: 'nit' };
    const script = (verb: string): ExecResult => {
      if (verb === 'context') return contextOk();
      if (verb === 'list') return { stdout: JSON.stringify([{ id: '22222222-2222-4222-8222-222222222222', createdAt: '2026-12-18T12:00:00.000Z', range: { baseSHA: range.base, headSHA: range.head } }]) };
      return { stdout: review(range, [nit]) };
    };
    expect(runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, script).result.status).toBe('pass');
    expect(runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance', HARNESS_CLEARANCE_GATE: 'nit' }, script).result.status).toBe('fail');
  });

  it('fails on unparseable output, a non-zero exit, a timeout, a prompt, and no matching review', () => {
    const dir = repo();
    const range = withChange(dir);
    const listed = (verb: string, list: ExecResult): ExecResult => (verb === 'context' ? contextOk() : list);
    expect(runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, (verb) => listed(verb, { stdout: 'not json' })).result.error).toMatch(/did not print a JSON/);
    expect(runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, (verb) => listed(verb, {
      code: 74,
      stderr: `${JSON.stringify({ code: 'storeAccessFailed', message: 'locked', recovery: 'Retry' })}\n`,
    })).result.error).toMatch(/storeAccessFailed/);
    expect(runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance', HARNESS_CLEARANCE_TIMEOUT_MS: '1000' }, (verb) => (
      verb === 'context' ? { timedOut: true, code: null } : contextOk()
    )).result.error).toMatch(/timed out/);
    expect(runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, (verb) => listed(verb, {
      code: 1,
      stderr: 'action required\n[y/n]\n',
    })).result.error).toMatch(/waiting for a person/);
    expect(runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, (verb) => listed(verb, {
      stdout: JSON.stringify([{ id: '22222222-2222-4222-8222-222222222222', createdAt: '2026-12-18T12:00:00.000Z', range: { baseSHA: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', headSHA: range.head } }]),
    })).result.error).toMatch(/No Clearance review covers/);
    expect(runIn(dir, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, (verb) => {
      if (verb === 'context') return contextOk();
      if (verb === 'list') return { stdout: JSON.stringify([{ id: '22222222-2222-4222-8222-222222222222', createdAt: '2026-12-18T12:00:00.000Z', range: { baseSHA: range.base, headSHA: range.head } }]) };
      return { stdout: JSON.stringify({ id: '22222222-2222-4222-8222-222222222222', summary: { headline: 'no findings' } }) };
    }).result.error).toMatch(/findings array/);
  });

  it('passes -C of the main worktree when the slot is a linked worktree', () => {
    const main = repo();
    const slot = fs.mkdtempSync(path.join(os.tmpdir(), 'clearance-slot-'));
    fs.rmSync(slot, { recursive: true });
    git(main, ['worktree', 'add', '-q', '-b', 'slot', slot]);
    dirs.push(slot);
    commitChange(slot);
    const range = shas(slot);
    const { calls, result } = runIn(slot, { HARNESS_CLEARANCE_BIN: 'bin/clearance' }, (verb) => {
      if (verb === 'context') return contextOk();
      if (verb === 'list') return { stdout: JSON.stringify([{ id: '22222222-2222-4222-8222-222222222222', createdAt: '2026-12-18T12:00:00.000Z', range: { baseSHA: range.base, headSHA: range.head } }]) };
      return { stdout: review(range, []) };
    });
    expect(result.status).toBe('pass');
    expect(calls[0].slice(0, 3)).toEqual(['context', '-C', path.resolve(main)]);
    expect(calls.every((call) => call[0] && !call[0].startsWith('-') && call[1] === '-C')).toBe(true);
    git(main, ['worktree', 'remove', '--force', slot]);
  });
});
