import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runAgentOp } from '../src/runtime/agent-ops';

describe('har env logs (agent op)', () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'har-logs-'));
    fs.mkdirSync(path.join(repo, '.har'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.har', 'harness.env'), 'export HARNESS_PROJECT_NAME=demo\n');
  });

  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('prints this slot only and exits — never follows, and never uses --name', async () => {
    const calls: string[][] = [];
    const spawn = (_cmd: string, args: string[]) => {
      calls.push(args);
      return 0;
    };
    await runAgentOp({ repoPath: repo, agentId: 1, command: 'logs', args: [], spawn });
    expect(calls).toHaveLength(1);
    // pm2 logs streams forever without --nostream, which hangs agents (CLI and MCP).
    // --name is not a pm2 logs filter: it is ignored and every process on the machine is printed.
    expect(calls[0]).not.toContain('--name');
    expect(calls[0].slice(-5)).toEqual([
      'logs',
      '/^har-demo-agent-1-/',
      '--lines',
      '100',
      '--nostream',
    ]);
  });

  it('scopes a named service to that process and still exits', async () => {
    const calls: string[][] = [];
    const spawn = (_cmd: string, args: string[]) => {
      calls.push(args);
      return 0;
    };
    await runAgentOp({ repoPath: repo, agentId: 1, command: 'logs', args: ['web'], spawn });
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(-5)).toEqual([
      'logs',
      'har-demo-agent-1-web',
      '--lines',
      '100',
      '--nostream',
    ]);
  });
});
