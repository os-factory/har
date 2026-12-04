/**
 * Read and write a JSON document someone else owns while keeping how it looks:
 * its indentation, line endings and final newline. Mirrors the format rules
 * of @osfactory/otel-hook's installer, so a file both tools write keeps one style.
 */

export interface JsonDocumentFormat {
  indent: string;
  eol: '\n' | '\r\n';
  trailingNewline: boolean;
}

export const DEFAULT_JSON_FORMAT: JsonDocumentFormat = Object.freeze({
  indent: '  ',
  eol: '\n',
  trailingNewline: true,
}) as JsonDocumentFormat;

/** The style of an existing document (the default for an empty one). */
export function detectJsonFormat(raw: string): JsonDocumentFormat {
  const eol = /\r\n/.test(raw) ? '\r\n' : '\n';
  const indentMatch = /(?:\r?\n)([ \t]+)\S/.exec(raw);
  return {
    indent: indentMatch?.[1] ?? DEFAULT_JSON_FORMAT.indent,
    eol,
    trailingNewline: raw.length === 0 || /\r?\n$/.test(raw),
  };
}

export function renderJson(value: unknown, format: JsonDocumentFormat = DEFAULT_JSON_FORMAT): string {
  const body = JSON.stringify(value, null, format.indent);
  const withEol = format.eol === '\n' ? body : body.split('\n').join(format.eol);
  return format.trailingNewline ? `${withEol}${format.eol}` : withEol;
}

/** `value` rendered in the style of `raw`, the document it replaces. */
export function renderJsonLike(raw: string, value: unknown): string {
  return renderJson(value, detectJsonFormat(raw));
}

/** Structural equality: object key order does not matter, array order does. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => jsonEqual(item, b[index]));
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && jsonEqual(left[key], right[key]));
}
