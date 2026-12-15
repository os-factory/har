/**
 * Factory lines are now verification pipelines (BE-3954): `har line …` is `har pipeline …`, and `--line` is
 * `--pipeline`. The old names still work and print one stderr line each, never on stdout, so `--json` output stays
 * parseable.
 */

let notedCommand = false;
let notedFlag = false;

/** True when the raw arguments pass `--line` (or `--line=…`) rather than `--pipeline`. */
export function usesLineFlag(rawArgs: readonly string[]): boolean {
  return rawArgs.some((arg) => arg === '--line' || arg.startsWith('--line='));
}

/** Middleware for `har pipeline` (and its `line` alias): notes the old command name. */
export function noteDeprecatedLineCommand(argv: { _?: unknown[] }): void {
  if (notedCommand) return;
  if (!Array.isArray(argv._) || argv._[0] !== 'line') return;
  notedCommand = true;
  process.stderr.write('Note: `har line` is now `har pipeline`; `har line` will be removed in a later release.\n');
}

/** Notes the old `--line` flag, for commands that take `--pipeline`. */
export function noteDeprecatedLineFlag(rawArgs: readonly string[] = process.argv.slice(2)): void {
  if (notedFlag || !usesLineFlag(rawArgs)) return;
  notedFlag = true;
  process.stderr.write('Note: `--line` is now `--pipeline`; `--line` will be removed in a later release.\n');
}
