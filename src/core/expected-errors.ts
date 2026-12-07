/**
 * Failures that are not bugs: the user cancelled, or HAR was invoked or configured in a way it
 * cannot run. They still print and exit non-zero, but are not sent to error reporting.
 */

/** A mistake in how HAR was invoked or configured (missing TTY, unknown stage id, …). */
export class HarUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HarUsageError';
  }
}

/** Ctrl+C at an inquirer prompt: inquirer rejects with an `ExitPromptError`. */
export function isPromptCancel(err: unknown): boolean {
  return err instanceof Error && err.name === 'ExitPromptError';
}

/** Exit code for a command the user cancelled with Ctrl+C (128 + SIGINT). */
export const CANCELLED_EXIT_CODE = 130;

export function isReportableError(err: unknown): boolean {
  return !(err instanceof HarUsageError) && !isPromptCancel(err);
}
