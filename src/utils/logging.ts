import chalk from 'chalk';

/**
 * A prefix written before every line these helpers print (empty by default).
 * A caller drawing its own left margin sets it for a while, then clears it.
 */
let linePrefix = '';

export function setLinePrefix(prefix: string): void {
  linePrefix = prefix;
}

export function getLinePrefix(): string {
  return linePrefix;
}

/** Write a line (or several, split on newlines) to stderr, each behind the line prefix. */
export function emit(text: string): void {
  if (!linePrefix) {
    console.error(text);
    return;
  }
  console.error(
    text
      .split('\n')
      .map((line) => `${linePrefix}${line}`)
      .join('\n'),
  );
}

export function info(msg: string): void {
  emit(chalk.blue('==>') + ' ' + msg);
}

export function success(msg: string): void {
  emit(chalk.green('✓') + ' ' + msg);
}

export function warn(msg: string): void {
  emit(chalk.yellow('⚠') + ' ' + msg);
}

export function error(msg: string): void {
  emit(chalk.red('✗') + ' ' + msg);
}

export function step(msg: string): void {
  emit(chalk.dim('  →') + ' ' + msg);
}

export function header(msg: string): void {
  console.error('\n' + linePrefix + chalk.bold(msg));
}

export function divider(): void {
  emit(chalk.dim('─'.repeat(60)));
}

/** One dim, low-priority line (e.g. a fail-open side effect that did not land). */
export function dim(msg: string): void {
  emit(chalk.dim(msg));
}
