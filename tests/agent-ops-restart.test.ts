import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runAgentOp } from '../src/runtime/agent-ops';
import { parsePm2Jlist } from '../src/utils/pm2';

describe('har env agent restart (agent op)', () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'har-restart-'));
    fs.mkdirSync(path.join(repo, '.har'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.har', 'harness.env'), 'export HARNESS_PROJECT_NAME=demo\n');
  });

  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('finds and restarts this slot when pm2 jlist prints a warning before the JSON', async () => {
    const stdout = [
      '[PM2][WARN] PM2 is setting up for the first time. Daemon will be started now.',
      '[PM2][WARN] In-memory PM2 is out-of-date, do:',
      '$ pm2 update',
      JSON.stringify([
        { name: 'har-demo-agent-1-web' },
        { name: 'har-demo-agent-1-worker' },
        { name: 'har-demo-agent-2-web' },
      ]),
      '',
    ].join('\n');
    const exec = jest.fn(() => ({ code: 0, stdout, stderr: '' }));
    const calls: string[][] = [];
    const spawn = (_cmd: string, args: string[]) => {
      calls.push(args);
      return 0;
    };
    const messages: string[] = [];

    const result = await runAgentOp({
      repoPath: repo,
      agentId: 1,
      command: 'restart',
      args: [],
      out: (message) => messages.push(message),
      exec,
      spawn,
    });

    expect(result.code).toBe(0);
    expect(messages.join('\n')).not.toContain('No processes found');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.slice(-2)).toEqual(['restart', 'har-demo-agent-1-web']);
    expect(calls[1]?.slice(-2)).toEqual(['restart', 'har-demo-agent-1-worker']);
  });
});

describe('parsePm2Jlist', () => {
  it('returns an empty list when the JSON array is empty', () => {
    expect(parsePm2Jlist('[PM2][WARN] In-memory PM2 is out-of-date\n[]\n')).toEqual([]);
  });

  it('returns undefined when stdout contains no JSON array', () => {
    expect(parsePm2Jlist('[PM2][WARN] daemon unavailable\n')).toBeUndefined();
  });
});
