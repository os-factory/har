import { MAX_JSON_BODY_BYTES, readBodyCapped } from '@/server/request-body';

export type JsonBody = { ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string };

/**
 * Read a JSON request body: a body that does not parse is a 400, one larger
 * than `maxBytes` a 413, never a 500.
 */
export async function readJsonBody(request: Request, maxBytes = MAX_JSON_BODY_BYTES): Promise<JsonBody> {
  let text: string;
  try {
    const body = await readBodyCapped(request, maxBytes);
    if (!body.ok) return body;
    text = body.bytes.toString('utf8');
  } catch (error) {
    return { ok: false, status: 400, error: `body could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!text.trim()) return { ok: false, status: 400, error: 'empty body' };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, status: 400, error: `body is not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}
