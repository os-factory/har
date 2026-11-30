/**
 * Request bodies read with a byte cap. `request.arrayBuffer()` / `text()` read a
 * chunked upload to the end before anything can check its size; this reads the
 * stream and stops (413) as soon as the cap is passed.
 */

/** Largest JSON body of `POST v2/records`, `v2/proofs` and `v2/evidence/missing`. */
export const MAX_JSON_BODY_BYTES = 32 * 1024 * 1024;

/** Largest OTLP/HTTP Export body, on the wire and once its content encoding is decoded. */
export const MAX_OTLP_BODY_BYTES = 32 * 1024 * 1024;

export type CappedBody = { ok: true; bytes: Buffer } | { ok: false; status: 413; error: string };

export function tooLarge(maxBytes: number): { ok: false; status: 413; error: string } {
  return { ok: false, status: 413, error: `body larger than ${maxBytes} bytes` };
}

/**
 * The body bytes, or 413 once more than `maxBytes` arrive (or a declared
 * `content-length` says so). A body that cannot be read (client gone) throws.
 */
export async function readBodyCapped(request: Request, maxBytes: number): Promise<CappedBody> {
  const declared = request.headers.get('content-length')?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) return tooLarge(maxBytes);
  if (!request.body) return { ok: true, bytes: Buffer.alloc(0) };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return tooLarge(maxBytes);
    }
    chunks.push(value);
  }
  return { ok: true, bytes: Buffer.concat(chunks, total) };
}
