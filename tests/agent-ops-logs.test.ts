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

  it.each([[undefined], ['web']])('prints recent lines and exits — never follows (service=%s)', async (service) => {
    const calls: string[][] = [];
    const spawn = (_cmd: string, args: string[]) => {
      calls.push(args);
      return 0;
    };
    await runAgentOp({ repoPath: repo, agentId: 1, command: 'logs', args: service ? [service] : [], spawn });
    expect(calls).toHaveLength(1);
    // pm2 logs streams forever without --nostream, which hangs agents (CLI and MCP).
    expect(calls[0]).toContain('--nostream');
    expect(calls[0]).toContain('logs');
  });
});
