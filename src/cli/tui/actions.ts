import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { CheckoutHead } from './slot-actions';

export interface StartedJob {
  logPath: string;
  pid?: number;
  /** Resolves with the exit code once the command ends (null when killed by a signal). */
  done: Promise<number | null>;
}

/**
 * Run `har <args>` in the background, the same command a person would type,
 * from the harness root (where run records belong). Output goes to
 * `.har/logs/tui-<name>.log`. The child is detached: quitting the TUI does not
 * stop a launch or a teardown half way.
 */
export function startHarJob(options: { cliEntry: string; harnessRoot: string; args: string[]; name: string }): StartedJob {
  const logDir = path.join(options.harnessRoot, '.har', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `tui-${options.name}.log`);
  const fd = fs.openSync(logPath, 'w');
  try {
    fs.writeSync(fd, `$ har ${options.args.join(' ')}\n`);
    const child = spawn(process.execPath, [options.cliEntry, ...options.args], {
      cwd: options.harnessRoot,
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    const done = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.once('error', (err) => {
        fs.appendFileSync(logPath, `\n${err.message}\n`);
        resolve(1);
      });
    });
    child.unref();
    return { logPath, pid: child.pid, done };
  } finally {
    fs.closeSync(fd);
  }
}

/** The branch and commit of the main checkout, which a new slot starts from. */
export function checkoutHead(repoPath: string): CheckoutHead {
  const git = (...args: string[]) => {
    try {
      return execFileSync('git', ['-C', repoPath, ...args], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return undefined;
    }
  };
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  return { branch: branch && branch !== 'HEAD' ? branch : undefined, sha: git('rev-parse', 'HEAD') };
}

/** The last `lines` non-empty lines of a log, reading at most its last 64 KiB. */
export function readLogTail(logPath: string, lines: number): string[] {
  try {
    const fd = fs.openSync(logPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, 64 * 1024);
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, size - length);
      return buf
        .toString('utf8')
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
        .split(/\r?\n|\r/)
        .filter((l) => l.trim() !== '')
        .slice(-lines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/**
 * Whether a slot's worktree has uncommitted changes right now. The status the
 * TUI shows can be seconds old; a teardown decides on this instead.
 * Undefined when git cannot tell (no such folder).
 */
export function worktreeDirty(worktreePath: string | undefined): boolean | undefined {
  if (!worktreePath || !fs.existsSync(worktreePath)) return undefined;
  try {
    const out = execFileSync('git', ['-C', worktreePath, 'status', '--porcelain'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim().length > 0;
  } catch {
    return undefined;
  }
}

/** The line of a finished job worth showing: its last error line, else its last line. */
export function jobOutcomeLine(lines: string[]): string {
  const body = lines.filter((l) => !l.startsWith('$ har '));
  const failed = [...body].reverse().find((l) => /^\s*(✗|error\b)/i.test(l));
  return (failed ?? body[body.length - 1] ?? '').trim();
}
