import { execSync, spawn, SpawnOptions } from 'child_process';
import { constants as osConstants } from 'os';
import { childStdin } from './protocol-stdout';

export interface ShellResult {
  stdout: string;
  stderr: string;
  code: number;
  /** True when the command ran past `timeoutMs` and its process tree was killed. */
  timedOut?: boolean;
}

/** Quote a single token so it stays intact when a shell reads it (e.g. `source`d env files or `bash -lc`). */
export function quoteShellArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface RunScriptOptions extends SpawnOptions {
  stream?: boolean;
  /** When streaming, also echo child stdout. Default true. Set false for JSON-on-stdout contracts (verify). */
  streamStdout?: boolean;
  /** Kill the whole process tree after this many ms (see spawnCaptured). Unset: no limit. */
  timeoutMs?: number;
  /** Grace between SIGTERM and SIGKILL on timeout. Default DEFAULT_KILL_GRACE_MS. */
  killGraceMs?: number;
}

export function run(command: string, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): ShellResult {
  try {
    const stdout = execSync(command, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      encoding: 'utf8',
      stdio: [childStdin(), 'pipe', 'pipe'],
    });
    return { stdout: stdout || '', stderr: '', code: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return {
      stdout: e.stdout || '',
      stderr: e.stderr || '',
      code: e.status ?? 1,
    };
  }
}

export function runScript(
  scriptPath: string,
  args: string[] = [],
  options: RunScriptOptions = {},
): Promise<ShellResult> {
  return runScriptCapture(scriptPath, args, { ...options, stream: true });
}

export function runScriptCapture(
  scriptPath: string,
  args: string[] = [],
  options: RunScriptOptions = {},
): Promise<ShellResult> {
  return spawnCaptured('bash', [scriptPath, ...args], options);
}

export function runShellCommand(
  command: string,
  options: RunScriptOptions = {},
): Promise<ShellResult> {
  return spawnCaptured('bash', ['-lc', command], options);
}

/** SIGTERM first; SIGKILL this long after, for whatever is still alive. */
export const DEFAULT_KILL_GRACE_MS = 5000;

/** Exit code reported for a command that was killed for running too long (as GNU timeout). */
export const TIMEOUT_EXIT_CODE = 124;

/**
 * Exit code for a process killed by `signal`, as a shell reports it:
 * 128 + the signal number (SIGKILL → 137, SIGTERM → 143).
 */
export function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + (osConstants.signals[signal] ?? 0);
}

/** Line added to stderr when a process died of a signal, so the record says why. */
export function signalNote(signal: NodeJS.Signals): string {
  return `[har] killed by ${signal} (exit ${signalExitCode(signal)})\n`;
}

const FORWARDED_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Signal a whole process group; false when it no longer exists. */
function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawn and capture a command. With `timeoutMs` the child leads its own
 * process group, so a timeout reaches everything it started (shell → npm →
 * node workers): SIGTERM to the group, SIGKILL after `killGraceMs`. A group of
 * its own no longer gets the terminal's Ctrl-C, so SIGINT/SIGTERM/SIGHUP sent
 * to this process are forwarded to the group while it runs. Its stdin is
 * closed: a background group reading the terminal would stop, not fail.
 */
function spawnCaptured(cmd: string, cmdArgs: string[], options: RunScriptOptions): Promise<ShellResult> {
  const stream = options.stream ?? false;
  const echoStdout = stream && (options.streamStdout ?? true);
  const {
    stream: _stream,
    streamStdout: _streamStdout,
    timeoutMs,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    ...spawnOptions
  } = options;
  void _stream;
  void _streamStdout;
  const bounded = timeoutMs !== undefined && timeoutMs > 0;
  return new Promise((resolve) => {
    const proc = spawn(cmd, cmdArgs, {
      ...spawnOptions,
      ...(bounded ? { detached: true } : {}),
      stdio: [bounded ? 'ignore' : childStdin(), 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const forwarders: Array<[NodeJS.Signals, () => void]> = [];

    const settle = (code: number) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      for (const [signal, handler] of forwarders) process.off(signal, handler);
      resolve({ stdout, stderr, code, ...(timedOut ? { timedOut: true } : {}) });
    };

    proc.stdout?.on('data', (d: Buffer) => {
      stdout += d;
      if (echoStdout) process.stdout.write(d);
    });
    proc.stderr?.on('data', (d: Buffer) => {
      stderr += d;
      if (stream) process.stderr.write(d);
    });
    proc.on('error', (err) => {
      stderr += `${err.message}\n`;
      settle(127);
    });
    proc.on('close', (code, signal) => {
      if (timedOut) return settle(TIMEOUT_EXIT_CODE);
      if (code !== null) return settle(code);
      // Killed by a signal (OOM killer, an external kill, a crash): a failure, never a pass.
      if (signal) {
        const note = signalNote(signal);
        stderr += note;
        if (stream) process.stderr.write(note);
        return settle(signalExitCode(signal));
      }
      settle(1);
    });

    if (!bounded || proc.pid === undefined) return;
    const pgid = proc.pid;

    for (const signal of FORWARDED_SIGNALS) {
      const handler = () => {
        signalGroup(pgid, signal);
        for (const [s, h] of forwarders) process.off(s, h);
        // Let this process react as it would have without us.
        process.kill(process.pid, signal);
      };
      forwarders.push([signal, handler]);
      process.on(signal, handler);
    }

    const timer = setTimeout(() => {
      timedOut = true;
      const message = `[har] timed out after ${formatTimeout(timeoutMs)} — killing the process tree\n`;
      stderr += message;
      if (stream) process.stderr.write(message);
      signalGroup(pgid, 'SIGTERM');
      timers.push(
        setTimeout(() => {
          signalGroup(pgid, 'SIGKILL');
          // A descendant that left the group can still hold the pipes open:
          // stop waiting for them shortly after the kill.
          timers.push(
            setTimeout(() => {
              proc.stdout?.destroy();
              proc.stderr?.destroy();
              settle(TIMEOUT_EXIT_CODE);
            }, 1000),
          );
        }, killGraceMs),
      );
    }, timeoutMs);
    timers.push(timer);
  });
}

/** "90s", "30m", "1m 30s", "250ms" — how long a timeout was, for messages. */
export function formatTimeout(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}
