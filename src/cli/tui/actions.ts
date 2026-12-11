import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface VerifyLaunch {
  logPath: string;
  pid?: number;
}

/**
 * Start `har env verify <id> [--full]` in the background, the same command a
 * person would type, from the harness root (where run records belong). Its
 * output goes to `.har/logs/dashboard-verify-agent-<id>.log`; the dashboard
 * follows it through the slot's run record like any other verify.
 */
export function startVerify(options: {
  cliEntry: string;
  harnessRoot: string;
  repoPath: string;
  agentId: number;
  full: boolean;
}): VerifyLaunch {
  const logDir = path.join(options.harnessRoot, '.har', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `dashboard-verify-agent-${options.agentId}.log`);
  const fd = fs.openSync(logPath, 'w');
  try {
    const child = spawn(
      process.execPath,
      [options.cliEntry, 'env', 'verify', String(options.agentId), ...(options.full ? ['--full'] : []), '--repo', options.repoPath],
      { cwd: options.harnessRoot, detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, NO_COLOR: '1' } },
    );
    child.unref();
    return { logPath, pid: child.pid };
  } finally {
    fs.closeSync(fd);
  }
}
