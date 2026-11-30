import { Writable } from 'stream';

/**
 * Reserve process stdout for a line protocol (MCP stdio transport): every
 * in-process stdout write (console.log, progress, notices) is diverted to
 * stderr, and child processes spawned through `childStdio` get stderr as their
 * stdout and no stdin. Only the writer returned by `reserveStdoutForProtocol`
 * reaches the real fd 1.
 */

type StdoutWrite = typeof process.stdout.write;

let originalWrite: StdoutWrite | undefined;
let protocolStream: Writable | undefined;

export function stdoutReserved(): boolean {
  return originalWrite !== undefined;
}

export function reserveStdoutForProtocol(): Writable {
  if (protocolStream) return protocolStream;
  const stdout = process.stdout;
  const write = stdout.write;
  originalWrite = write;
  protocolStream = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      (write as (c: Buffer | string, cb: (err?: Error | null) => void) => boolean).call(stdout, chunk, (err) =>
        callback(err ?? null),
      );
    },
  });
  stdout.write = ((...args: Parameters<StdoutWrite>) =>
    (process.stderr.write as (...a: unknown[]) => boolean)(...args)) as StdoutWrite;
  return protocolStream;
}

/** Undo `reserveStdoutForProtocol` (tests). */
export function releaseStdoutReservation(): void {
  if (originalWrite) process.stdout.write = originalWrite;
  originalWrite = undefined;
  protocolStream = undefined;
}

/** Child stdout slot: inherit fd 1 normally, fd 2 while stdout is reserved. */
export function childStdout(): 'inherit' | 2 {
  return stdoutReserved() ? 2 : 'inherit';
}

/** Child stdin slot: a reserved protocol stdin must never be shared with a child. */
export function childStdin(): 'inherit' | 'ignore' {
  return stdoutReserved() ? 'ignore' : 'inherit';
}

/** `stdio: 'inherit'` equivalent that respects a stdout reservation. */
export function inheritStdio(): ['inherit' | 'ignore', 'inherit' | 2, 'inherit'] {
  return [childStdin(), childStdout(), 'inherit'];
}
