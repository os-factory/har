import { createRequire } from 'node:module';
import * as zlib from 'node:zlib';
import type { OtlpSignal } from '@har/schemas';
import {
  ingestOtelLogsBody,
  ingestOtelMetricsBody,
  ingestOtelTracesBody,
  type OtelIngestResult,
} from '@/server/otel-ingest';
import { MAX_OTLP_BODY_BYTES, readBodyCapped } from '@/server/request-body';

/**
 * The one OTLP receive path shared by the OTLP/HTTP routes
 * (`/api/otel/v1/{traces,metrics,logs}`) and the OTLP/gRPC receiver
 * (`otlp-grpc.ts`): decode the content encoding, ingest what Mission Control
 * can attribute, and build the spec's `Export*ServiceResponse`
 * (`partial_success`).
 *
 * Mission Control stores what it receives and forwards nothing: producers send
 * to every destination themselves (fan-out at the producer), Mission Control
 * being one of them.
 */

export interface OtlpExportRequest {
  body: Buffer;
  contentType: string | null;
  contentEncoding?: string | null;
}

/** OTLP partial_success field name of the rejected count, per signal. */
export const OTLP_REJECTED_FIELD = {
  traces: 'rejectedSpans',
  metrics: 'rejectedDataPoints',
  logs: 'rejectedLogRecords',
} as const satisfies Record<OtlpSignal, string>;

const INGEST: Record<OtlpSignal, (body: Buffer, contentType: string | null) => Promise<OtelIngestResult>> = {
  traces: ingestOtelTracesBody,
  metrics: ingestOtelMetricsBody,
  logs: ingestOtelLogsBody,
};

/** Decoders bounded by `maxOutputLength`: a small compressed body cannot expand past the cap. */
const DECOMPRESS: Record<string, (body: Buffer, maxOutputLength: number) => Buffer> = {
  identity: (body) => body,
  gzip: (body, maxOutputLength) => zlib.gunzipSync(body, { maxOutputLength }),
  'x-gzip': (body, maxOutputLength) => zlib.gunzipSync(body, { maxOutputLength }),
  deflate: (body, maxOutputLength) => zlib.inflateSync(body, { maxOutputLength }),
  br: (body, maxOutputLength) => zlib.brotliDecompressSync(body, { maxOutputLength }),
};

/** The Export body is larger than Mission Control accepts (HTTP 413, gRPC RESOURCE_EXHAUSTED). */
export class OtlpBodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`body larger than ${maxBytes} bytes`);
  }
}

/**
 * The records could not be stored (database busy or locked, a timeout, any
 * other server-side failure): HTTP 503 / gRPC UNAVAILABLE, so the producer
 * keeps the batch and retries. Never answered as a success.
 */
export class OtlpUnavailableError extends Error {}

function isBufferTooLarge(err: unknown): boolean {
  return (
    err instanceof RangeError ||
    (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE')
  );
}

const LOG_PREFIX: Record<OtlpSignal, string> = {
  traces: '[otel-traces]',
  metrics: '[otel-ingest]',
  logs: '[otel-logs]',
};

/**
 * Ingest one Export request. A body that cannot be decoded is a result with
 * rejected records (partial success, the producer drops it). A body larger than
 * `maxBytes` once decoded throws `OtlpBodyTooLargeError`; a failure to store
 * throws `OtlpUnavailableError` so the producer retries instead of losing the
 * batch.
 */
export async function receiveOtlpExport(
  signal: OtlpSignal,
  request: OtlpExportRequest,
  maxBytes: number = MAX_OTLP_BODY_BYTES,
): Promise<OtelIngestResult> {
  const encoding = (request.contentEncoding ?? 'identity').trim().toLowerCase() || 'identity';
  const decompress = DECOMPRESS[encoding];
  if (!decompress) {
    return { accepted: 0, dropped: 1, reasons: [`unsupported content-encoding ${encoding}`] };
  }
  if (request.body.byteLength > maxBytes) throw new OtlpBodyTooLargeError(maxBytes);
  let plain: Buffer;
  try {
    plain = decompress(request.body, maxBytes);
  } catch (err) {
    if (isBufferTooLarge(err)) throw new OtlpBodyTooLargeError(maxBytes);
    return {
      accepted: 0,
      dropped: 1,
      reasons: [`${encoding} body could not be decoded: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  try {
    return await INGEST[signal](plain, request.contentType);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(LOG_PREFIX[signal], message);
    throw new OtlpUnavailableError(message);
  }
}

const MAX_ERROR_MESSAGE = 300;

/** Short reason for `partial_success.error_message`: distinct reasons, capped. */
export function partialSuccessErrorMessage(result: OtelIngestResult): string | undefined {
  if (result.reasons.length === 0) return undefined;
  const distinct = [...new Set(result.reasons)];
  const shown = distinct.slice(0, 3).join('; ');
  const more = distinct.length > 3 ? ` (+${distinct.length - 3} more)` : '';
  const head = result.dropped > 0 ? `${result.dropped} not stored by Mission Control: ` : '';
  const message = `${head}${shown}${more}`;
  return message.length > MAX_ERROR_MESSAGE ? `${message.slice(0, MAX_ERROR_MESSAGE - 1)}…` : message;
}

/**
 * `partial_success` as the OTLP JSON mapping spells it (lowerCamelCase), or
 * undefined on full success: the spec has the server leave it unset then. With
 * nothing rejected but reasons to report, it carries them as a warning.
 */
export function otlpPartialSuccess(
  signal: OtlpSignal,
  result: OtelIngestResult,
): Record<string, number | string> | undefined {
  const errorMessage = partialSuccessErrorMessage(result);
  if (result.dropped === 0 && !errorMessage) return undefined;
  return {
    [OTLP_REJECTED_FIELD[signal]]: result.dropped,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

type ResponseType = { encode: (message: unknown) => { finish: () => Uint8Array } };

const nodeRequire = createRequire(__filename);

function responseType(signal: OtlpSignal): ResponseType {
  // Same generated root the receivers decode requests with (otel-ingest.ts).
  const root = nodeRequire('@opentelemetry/otlp-transformer/build/src/generated/root.js') as {
    opentelemetry: { proto: { collector: Record<string, { v1: Record<string, ResponseType> }> } };
  };
  const collector = root.opentelemetry.proto.collector;
  if (signal === 'traces') return collector.trace.v1.ExportTraceServiceResponse;
  if (signal === 'metrics') return collector.metrics.v1.ExportMetricsServiceResponse;
  return collector.logs.v1.ExportLogsServiceResponse;
}

/** Protobuf `Export<Signal>ServiceResponse` for this result. */
export function encodeOtlpExportResponse(signal: OtlpSignal, result: OtelIngestResult): Buffer {
  const partialSuccess = otlpPartialSuccess(signal, result);
  return Buffer.from(responseType(signal).encode(partialSuccess ? { partialSuccess } : {}).finish());
}

/** The request is OTLP/JSON (else protobuf), by content type, then by the receivers' first-byte rule. */
export function isJsonOtlpRequest(contentType: string | null, body: Buffer): boolean {
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('json')) return true;
  if (ct.includes('protobuf')) return false;
  return body[0] === 0x7b; /* { */
}

/** `google.rpc.Status` as protobuf: `code` (field 1, varint) and `message` (field 2, string). */
export function encodeRpcStatus(code: number, message: string): Buffer {
  const text = Buffer.from(message, 'utf8');
  const varint = (value: number) => {
    const out: number[] = [];
    let rest = value;
    while (rest > 0x7f) {
      out.push((rest & 0x7f) | 0x80);
      rest >>>= 7;
    }
    out.push(rest);
    return out;
  };
  return Buffer.concat([Buffer.from([0x08, ...varint(code), 0x12, ...varint(text.byteLength)]), text]);
}

/** gRPC status codes OTLP/HTTP errors carry in their `Status` body. */
const RPC_UNAVAILABLE = 14;
const RPC_RESOURCE_EXHAUSTED = 8;
const RPC_INVALID_ARGUMENT = 3;

/**
 * OTLP/HTTP failure response: the spec's `Status` body in the request's
 * encoding. 503 is retryable (the producer spools and retries); 400 and 413
 * are not.
 */
export function otlpHttpError(
  status: 400 | 413 | 503,
  message: string,
  request: { contentType: string | null; body: Buffer },
): Response {
  const code = status === 503 ? RPC_UNAVAILABLE : status === 413 ? RPC_RESOURCE_EXHAUSTED : RPC_INVALID_ARGUMENT;
  const headers: Record<string, string> = status === 503 ? { 'retry-after': '5' } : {};
  if (!isJsonOtlpRequest(request.contentType, request.body)) {
    return new Response(new Uint8Array(encodeRpcStatus(code, message)), {
      status,
      headers: { ...headers, 'content-type': 'application/x-protobuf' },
    });
  }
  return Response.json({ code, message }, { status, headers });
}

/**
 * OTLP/HTTP response: 200 with `Export*ServiceResponse` in the request's
 * encoding. JSON responses also carry Mission Control's own ingest diagnostic
 * under `har` (read by HAR's end-to-end tests); OTLP clients ignore it.
 */
export function otlpHttpResponse(signal: OtlpSignal, result: OtelIngestResult, request: OtlpExportRequest): Response {
  if (!isJsonOtlpRequest(request.contentType, request.body)) {
    return new Response(new Uint8Array(encodeOtlpExportResponse(signal, result)), {
      status: 200,
      headers: { 'content-type': 'application/x-protobuf' },
    });
  }
  return Response.json({ partialSuccess: otlpPartialSuccess(signal, result), har: result }, { status: 200 });
}

/**
 * Route handler body shared by the three OTLP/HTTP routes: 200 with
 * `partial_success` for what was received (stored or rejected), 413 for a body
 * over `maxBytes` (on the wire or decoded), 503 when storing failed.
 */
export async function handleOtlpHttpExport(
  signal: OtlpSignal,
  request: Request,
  maxBytes: number = MAX_OTLP_BODY_BYTES,
): Promise<Response> {
  const contentType = request.headers.get('content-type');
  let exportRequest: OtlpExportRequest;
  try {
    const body = await readBodyCapped(request, maxBytes);
    if (!body.ok) return otlpHttpError(413, body.error, { contentType, body: Buffer.alloc(0) });
    exportRequest = { body: body.bytes, contentType, contentEncoding: request.headers.get('content-encoding') };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(LOG_PREFIX[signal], message);
    return otlpHttpError(400, `body could not be read: ${message}`, { contentType, body: Buffer.alloc(0) });
  }
  try {
    const result = await receiveOtlpExport(signal, exportRequest, maxBytes);
    return otlpHttpResponse(signal, result, exportRequest);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof OtlpBodyTooLargeError) return otlpHttpError(413, message, exportRequest);
    return otlpHttpError(503, `not stored, retry: ${message}`, exportRequest);
  }
}
