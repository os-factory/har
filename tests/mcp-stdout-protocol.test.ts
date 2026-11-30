import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn } from 'child_process';
import {
  childStdin,
  childStdout,
  inheritStdio,
  releaseStdoutReservation,
  reserveStdoutForProtocol,
  stdoutReserved,
} from '../src/utils/protocol-stdout';

const ROOT = path.resolve(__dirname, '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const ENTRY = path.join(ROOT, 'src', 'index.ts');

describe('protocol stdout reservation', () => {
  afterEach(() => releaseStdoutReservation());

  it('diverts in-process stdout writes to stderr and keeps the protocol writer on stdout', async () => {
    const realStdoutWrite = process.stdout.write;
    const toStdout: string[] = [];
    const toStderr: string[] = [];
    const stdoutSpy = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation(((chunk: string, cb?: () => void) => {
        toStdout.push(String(chunk));
        if (typeof cb === 'function') cb();
        return true;
      }) as typeof process.stdout.write);
    const stderrSpy = jest
      .spyOn(process.stderr, 'write')
      .mockImplementation(((chunk: string) => {
        toStderr.push(String(chunk));
        return true;
      }) as typeof process.stderr.write);
    try {
      const protocol = reserveStdoutForProtocol();
      expect(stdoutReserved()).toBe(true);
      process.stdout.write('install noise\n');
      await new Promise<void>((resolve, reject) =>
        protocol.write('{"jsonrpc":"2.0"}\n', (err) => (err ? reject(err) : resolve())),
      );
      expect(toStdout).toEqual(['{"jsonrpc":"2.0"}\n']);
      expect(toStderr.join('')).toContain('install noise');
    } finally {
      releaseStdoutReservation();
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
    expect(process.stdout.write).toBe(realStdoutWrite);
  });

  it('gives children stderr as stdout and no stdin only while reserved', () => {
    expect([childStdin(), childStdout()]).toEqual(['inherit', 'inherit']);
    expect(inheritStdio()).toEqual(['inherit', 'inherit', 'inherit']);
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      reserveStdoutForProtocol();
      expect(inheritStdio()).toEqual(['ignore', 2, 'inherit']);
    } finally {
      releaseStdoutReservation();
      stdoutSpy.mockRestore();
    }
  });

  it('streams child install output to stderr while reserved', async () => {
    const script = `
      const { reserveStdoutForProtocol } = require(${JSON.stringify(path.join(ROOT, 'src/utils/protocol-stdout.ts'))});
      const { realSystemOps } = require(${JSON.stringify(path.join(ROOT, 'src/runtime/exec.ts'))});
      reserveStdoutForProtocol();
      realSystemOps.runShell('echo CHILD-NOISE', { stream: true }).then(() => console.log('LOG-NOISE'));
    `;
    const result = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
      const child = spawn(TSX, ['-e', script], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d));
      child.stderr.on('data', (d: Buffer) => (stderr += d));
      child.on('close', () => resolve({ stdout, stderr }));
    });
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('CHILD-NOISE');
    expect(result.stderr).toContain('LOG-NOISE');
  }, 30000);
});

describe('har mcp stdio server', () => {
  it('keeps stdout protocol-only while launch runs noisy installs and hooks', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'har-mcp-stdout-home-'));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'har-mcp-stdout-repo-'));
    const env = {
      ...process.env,
      HOME: home,
      HAR_SKIP_LOCAL_RUNTIME: '1',
      HAR_TELEMETRY: 'off',
      HAR_CONTROL_DISABLED: 'true',
    };
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo, env, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"fx","version":"1.0.0"}\n');
    git('add', '-A');
    git('commit', '-qm', 'init');
    execFileSync(TSX, [ENTRY, 'env', 'init', '--profile', 'cli', '--yes'], { cwd: repo, env, stdio: 'pipe' });

    const harnessEnv = path.join(repo, '.har', 'harness.env');
    fs.appendFileSync(
      harnessEnv,
      '\nexport HARNESS_USE_WORKTREE=false\nexport HARNESS_INSTALL_CMD="echo INSTALL-NOISE"\n',
    );
    const hooks = path.join(repo, '.har', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'pre-launch.sh'), '#!/bin/bash\necho PRE-HOOK-NOISE\n');
    fs.writeFileSync(path.join(hooks, 'post-launch.sh'), '#!/bin/bash\necho POST-HOOK-NOISE\n');

    const child = spawn(TSX, [ENTRY, 'mcp', '--repo', repo], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d));
    const launched = new Promise<void>((resolve) => {
      child.stdout.on('data', (d: Buffer) => {
        stdout += d;
        if (stdout.includes('"id":2')) resolve();
      });
      child.on('close', () => resolve());
    });
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'jest', version: '0' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'har_launch_environment', arguments: { repo, agentId: 1 } },
    });
    await launched;
    child.stdin.end();
    child.kill();

    const lines = stdout.split('\n').filter((line) => line.trim());
    const messages = lines.map((line) => JSON.parse(line) as { jsonrpc?: string; id?: number });
    expect(messages.every((m) => m.jsonrpc === '2.0')).toBe(true);
    expect(messages.map((m) => m.id)).toEqual([1, 2]);
    for (const noise of ['INSTALL-NOISE', 'PRE-HOOK-NOISE', 'POST-HOOK-NOISE']) {
      expect(stdout).not.toContain(noise);
      expect(stderr).toContain(noise);
    }

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }, 120000);
});
