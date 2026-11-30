import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { applyLine } from '../src/harness/lines';
import { writeSlotRegistry } from '../src/core/slot-registry';
import { listRuns } from '../src/core/runs';
import { listLineGateRuns } from '../src/core/line-gates';
import { runLineGate } from '../src/core/lines';
import { verifyLinesNextStep } from '../src/core/verify-lines';
import { handleMcpToolCall } from '../src/mcp/server';

// The gate checks the code in the slot, not the main checkout: every way of
// naming (or not naming) a slot resolves to that slot's work dir, the way
// `har env verify <id>` does.

const SURFACE_VARS = ['WORK_DIR', 'ENV_FILE', 'AGENT_ID', 'HAR_AGENT_ID', 'HAR_HARNESS_DIR'];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const name of SURFACE_VARS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(() => {
  for (const name of SURFACE_VARS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

interface Fixture {
  main: string;
  marker: string;
  slots: Record<number, string>;
}

/**
 * A committed main checkout with probe-line installed. Its gate stage records
 * the directory it ran in to `marker`. `requiresAgentId: false` is the shape
 * that used to fall through to the main checkout.
 */
function makeFixture(name: string, slotIds: number[], requiresAgentId = false): Fixture {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
  const main = path.join(base, 'main');
  fs.mkdirSync(main);
  fs.writeFileSync(path.join(main, 'package.json'), '{"name":"probe-app","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(main, { force: true, profile: 'cli' });

  const marker = path.join(base, 'gate-cwd.txt');
  const bundle = path.join(base, 'bundle');
  fs.mkdirSync(path.join(bundle, 'stages'), { recursive: true });
  fs.writeFileSync(
    path.join(bundle, 'stages', 'probe-gate.sh'),
    `#!/usr/bin/env bash\npwd -P > "${marker}"\necho '{"status":"pass"}'\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(bundle, 'line.json'),
    JSON.stringify({
      contractVersion: 1,
      id: 'probe-line',
      title: 'Probe line',
      description: 'records where its gate runs',
      stations: [{ id: 'S1', title: 'One', description: 'one', work: { source: 'none', ids: [], optional: true } }],
      gate: { cumulative: true, optInEnv: null, stages: [{ id: 'probe-gate', fromStation: 'S1', tier: 'full' }] },
      extraStages: [],
      handoff: { autonomousShip: false, waitFor: 'human review' },
      prototypeNotes: [],
    }),
  );
  fs.writeFileSync(
    path.join(bundle, 'line.manifest.json'),
    JSON.stringify({
      kind: 'line',
      id: 'probe-line',
      title: 'Probe line',
      program: 'line.json',
      files: [{ src: 'stages/probe-gate.sh', dest: '.har/stages/probe-gate.sh', executable: true }],
      stages: [{ id: 'probe-gate', kind: 'custom', requiresAgentId, script: 'stages/probe-gate.sh', tier: 'full' }],
    }),
  );
  applyLine(main, bundle);

  git(main, 'init', '-q');
  git(main, 'config', 'user.email', 'test@example.com');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'commit.gpgsign', 'false');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');

  const slots: Record<number, string> = {};
  for (const agentId of slotIds) {
    const workDir = path.join(base, `slot-${agentId}`);
    git(main, 'worktree', 'add', '-q', '-b', `slot-${agentId}`, workDir);
    fs.writeFileSync(path.join(workDir, `.env.agent.${agentId}`), `AGENT_ID=${agentId}\n`);
    writeSlotRegistry(main, {
      agentId,
      projectName: 'probe-app',
      mode: 'worktree',
      workDir,
      worktreePath: workDir,
      branch: `slot-${agentId}`,
      notifyControl: false,
    });
    slots[agentId] = workDir;
  }
  return { main, marker, slots };
}

function gateCwd(fixture: Fixture): string {
  return fs.readFileSync(fixture.marker, 'utf8').trim();
}

const gate = (repoPath: string, agentId?: number) =>
  runLineGate({ repoPath, lineId: 'probe-line', station: 'S1', agentId });

describe('line gate runs in the slot work dir', () => {
  it('runs in the only launched slot, not the main checkout, when no slot is named', async () => {
    const fixture = makeFixture('har-gt-only', [1]);

    const result = await gate(fixture.main);

    expect(result.pass).toBe(true);
    expect(gateCwd(fixture)).toBe(fixture.slots[1]);
    expect(result).toMatchObject({ agentId: 1, workDir: fixture.slots[1], slotSource: 'only-slot' });
  });

  it('runs in the named slot from the main checkout and records the slot work dir', async () => {
    const fixture = makeFixture('har-gt-agent', [1, 2], true);

    const result = await gate(fixture.main, 2);

    expect(gateCwd(fixture)).toBe(fixture.slots[2]);
    expect(result).toMatchObject({ agentId: 2, workDir: fixture.slots[2], slotSource: 'agent' });
    const [run] = listRuns(fixture.main, { stageId: 'probe-gate', limit: 1 });
    expect(run).toMatchObject({ agentId: 2, workDir: fixture.slots[2], status: 'pass' });
    const [record] = listLineGateRuns(fixture.main);
    expect(record).toMatchObject({ agentId: 2, workDir: fixture.slots[2], branch: 'slot-2' });
  });

  it('infers the slot it is run from inside, even with several slots launched', async () => {
    const fixture = makeFixture('har-gt-cwd', [1, 2]);

    const result = await gate(fixture.slots[1]);

    expect(gateCwd(fixture)).toBe(fixture.slots[1]);
    expect(result).toMatchObject({ agentId: 1, workDir: fixture.slots[1], slotSource: 'cwd' });
    const [run] = listRuns(fixture.slots[1], { stageId: 'probe-gate', limit: 1 });
    expect(run?.workDir).toBe(fixture.slots[1]);
  });

  it('refuses to guess between several launched slots', async () => {
    const fixture = makeFixture('har-gt-many', [1, 2]);

    await expect(gate(fixture.main)).rejects.toThrow(/2 slots are launched \(1, 2\) — pass --agent <id>/);
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it('refuses an agent id that contradicts the slot it is run from', async () => {
    const fixture = makeFixture('har-gt-mismatch', [1, 2]);

    await expect(gate(fixture.slots[1], 2)).rejects.toThrow('does not match the slot you are in (agent 1');
  });

  it('refuses a slot that is not launched instead of falling back to the main checkout', async () => {
    const fixture = makeFixture('har-gt-unlaunched', [1]);

    await expect(gate(fixture.main, 3)).rejects.toThrow('Slot 3 is not launched');
    fs.rmSync(path.join(fixture.slots[1], '.env.agent.1'));
    await expect(gate(fixture.main, 1)).rejects.toThrow('Slot 1 is not launched');
  });

  it('uses the checkout it was pointed at when no slot is launched', async () => {
    const fixture = makeFixture('har-gt-none', []);

    const result = await gate(fixture.main);

    expect(gateCwd(fixture)).toBe(fixture.main);
    expect(result).toMatchObject({ workDir: fixture.main, slotSource: 'none' });
    expect(result.agentId).toBeUndefined();
  });

  it('gives verify the gate command for the verified slot, and that command runs there', async () => {
    const fixture = makeFixture('har-gt-verify', [1, 2]);

    const [next] = verifyLinesNextStep(fixture.main, 2);
    expect(next.runAll.command).toBe('har line gate S1 --line probe-line --agent 2');

    await gate(fixture.main, 2);
    expect(gateCwd(fixture)).toBe(fixture.slots[2]);
  });
});

describe('line gate slot resolution — CLI and MCP parity', () => {
  it('har_run_line_gate resolves the slot the same way', async () => {
    const fixture = makeFixture('har-gt-mcp', [1, 2]);

    await expect(
      handleMcpToolCall('har_run_line_gate', { repo: fixture.main, station: 'S1', line: 'probe-line' }),
    ).rejects.toThrow('pass --agent <id>');

    const named = await handleMcpToolCall('har_run_line_gate', {
      repo: fixture.main,
      station: 'S1',
      line: 'probe-line',
      agentId: 2,
    });
    expect(JSON.parse(named.content[0].text)).toMatchObject({
      agentId: 2,
      workDir: fixture.slots[2],
      slotSource: 'agent',
      pass: true,
    });
    expect(gateCwd(fixture)).toBe(fixture.slots[2]);

    const inSlot = await handleMcpToolCall('har_run_line_gate', {
      repo: fixture.slots[1],
      station: 'S1',
      line: 'probe-line',
    });
    expect(JSON.parse(inSlot.content[0].text)).toMatchObject({ agentId: 1, slotSource: 'cwd' });
    expect(gateCwd(fixture)).toBe(fixture.slots[1]);
  });

  const cli = path.join(__dirname, '..', 'dist', 'index.js');
  const itWithCli = fs.existsSync(cli) ? it : it.skip;

  itWithCli('har line gate from inside a slot runs there and reports it', () => {
    const fixture = makeFixture('har-gt-cli', [1, 2]);

    const out = execFileSync(process.execPath, [cli, 'line', 'gate', 'S1', '--line', 'probe-line', '--json'], {
      cwd: fixture.slots[2],
      encoding: 'utf8',
      env: { ...process.env, HAR_TELEMETRY: '0' },
    });

    expect(JSON.parse(out)).toMatchObject({ agentId: 2, workDir: fixture.slots[2], slotSource: 'cwd', pass: true });
    expect(gateCwd(fixture)).toBe(fixture.slots[2]);
  });
});
