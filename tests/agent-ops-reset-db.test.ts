import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ExecFn } from '../src/runtime/exec';
import { runAgentOp } from '../src/runtime/agent-ops';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';

/** reset-db must never clone a template that was not marked ready. */
describe('har env agent <id> reset-db', () => {
  let repo: string;
  let stderr: string;
  let stderrSpy: jest.SpyInstance;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'har-reset-db-'));
    scaffoldHarnessBoilerplate(repo, { force: true, profile: 'default' });
    const envPath = path.join(repo, '.har', 'harness.env');
    fs.writeFileSync(
      envPath,
      fs
        .readFileSync(envPath, 'utf8')
        .replace(/^export HARNESS_INFRA_SERVICES=.*$/m, 'export HARNESS_INFRA_SERVICES="db"')
        .replace(/^export HARNESS_TEMPLATE_DB=.*$/m, 'export HARNESS_TEMPLATE_DB=tmpl_db'),
    );
    stderr = '';
    stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function fakePg(datistemplate: string, queryCode = 0) {
    const calls: string[] = [];
    const exec: ExecFn = (command, args) => {
      const line = [command, ...args].join(' ');
      calls.push(line);
      if (line.includes('SELECT datistemplate')) return { stdout: datistemplate, code: queryCode };
      return { stdout: '', code: 0 };
    };
    return { exec, calls };
  }

  const reset = (exec: ExecFn) =>
    runAgentOp({ repoPath: repo, agentId: 2, command: 'reset-db', exec, out: () => undefined });

  it('re-clones agent_<id> from a template marked ready', async () => {
    const pg = fakePg('t\n');
    expect(await reset(pg.exec)).toEqual({ code: 0 });
    expect(pg.calls.some((c) => c.includes('dropdb') && c.includes('agent_2'))).toBe(true);
    expect(pg.calls.some((c) => c.includes('createdb') && c.includes('-T tmpl_db agent_2'))).toBe(true);
  });

  it.each([
    ['f\n', 'not marked ready'],
    ['', 'missing'],
  ])('refuses an unready template (datistemplate=%j) and leaves the slot database alone', async (value, wording) => {
    const pg = fakePg(value);
    expect(await reset(pg.exec)).toEqual({ code: 1 });
    expect(stderr).toContain(`template database 'tmpl_db' is ${wording}`);
    expect(stderr).toContain('har env setup-infra');
    expect(pg.calls.some((c) => c.includes('dropdb') || c.includes('createdb'))).toBe(false);
  });

  it('fails when the readiness query cannot run', async () => {
    const pg = fakePg('', 2);
    expect(await reset(pg.exec)).toEqual({ code: 1 });
    expect(stderr).toContain("could not query pg_database for template database 'tmpl_db'");
    expect(pg.calls.some((c) => c.includes('dropdb'))).toBe(false);
  });
});
