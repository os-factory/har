import { createRequire } from 'node:module';
import * as zlib from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ingest = vi.hoisted(() => ({
  traces: vi.fn(),
  metrics: vi.fn(),
  logs: vi.fn(),
}));

vi.mock('@/server/otel-ingest', () => ({
  ingestOtelTracesBody: ingest.traces,
  ingestOtelMetricsBody: ingest.metrics,
  ingestOtelLogsBody: ingest.logs,
}));

import {
  encodeRpcStatus,
  handleOtlpHttpExport,
  OtlpBodyTooLargeError,
  OtlpUnavailableError,
  partialSuccessErrorMessage,
  receiveOtlpExport,
} from './otlp-receiver';

type Codec = { decode: (bytes: Uint8Array) => unknown; toObject: (m: unknown, o?: object) => Record<string, unknown> };
const collector = (
  createRequire(__filename)('@opentelemetry/otlp-transformer/build/src/generated/root.js') as {
    opentelemetry: { proto: { collector: Record<string, { v1: Record<string, Codec> }> } };
  }
).opentelemetry.proto.collector;

const SIGNALS = [
  { signal: 'traces', pkg: 'trace', type: 'ExportTraceServiceResponse', field: 'rejectedSpans' },
  { signal: 'metrics', pkg: 'metrics', type: 'ExportMetricsServiceResponse', field: 'rejectedDataPoints' },
  { signal: 'logs', pkg: 'logs', type: 'ExportLogsServiceResponse', field: 'rejectedLogRecords' },
] as const;

const post = (signal: string, body: Buffer, headers: Record<string, string>) =>
  new Request(`http://localhost/api/otel/v1/${signal}`, { method: 'POST', body: new Uint8Array(body), headers });

describe('OTLP/HTTP export responses', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const { signal } of SIGNALS) {
      ingest[signal].mockResolvedValue({ accepted: 1, dropped: 2, reasons: ['no repository known for session s1'] });
    }
  });

  for (const { signal, pkg, type, field } of SIGNALS) {
    it(`${signal}: JSON request → JSON response with partialSuccess.${field}`, async () => {
      const response = await handleOtlpHttpExport(signal, post(signal, Buffer.from('{}'), { 'content-type': 'application/json' }));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      const json = (await response.json()) as { partialSuccess: Record<string, unknown>; har: unknown };
      expect(json.partialSuccess).toEqual({
        [field]: 2,
        errorMessage: '2 not stored by Mission Control: no repository known for session s1',
      });
      expect(json.partialSuccess).not.toHaveProperty(field === 'rejectedDataPoints' ? 'rejectedSpans' : 'rejectedDataPoints');
      // Mission Control's own diagnostic stays in JSON responses.
      expect(json.har).toEqual({ accepted: 1, dropped: 2, reasons: ['no repository known for session s1'] });
    });

    it(`${signal}: protobuf request → protobuf ${type}`, async () => {
      const body = Buffer.from([0x0a, 0x00]);
      const response = await handleOtlpHttpExport(signal, post(signal, body, { 'content-type': 'application/x-protobuf' }));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/x-protobuf');
      const Response = collector[pkg].v1[type];
      const decoded = Response.toObject(Response.decode(new Uint8Array(await response.arrayBuffer())), { longs: Number });
      expect(decoded.partialSuccess).toEqual({
        [field]: 2,
        errorMessage: '2 not stored by Mission Control: no repository known for session s1',
      });
      expect(ingest[signal]).toHaveBeenCalledWith(body, 'application/x-protobuf');
    });
  }

  it('leaves partialSuccess unset when everything was stored (spec: full success)', async () => {
    ingest.traces.mockResolvedValue({ accepted: 3, dropped: 0, reasons: [] });
    const json = await handleOtlpHttpExport('traces', post('traces', Buffer.from('{}'), { 'content-type': 'application/json' }));
    expect(await json.json()).not.toHaveProperty('partialSuccess');
    const proto = await handleOtlpHttpExport('traces', post('traces', Buffer.from([0x0a, 0x00]), { 'content-type': 'application/x-protobuf' }));
    expect((await proto.arrayBuffer()).byteLength).toBe(0);
  });

  it('reports reasons with nothing rejected as a warning (rejected 0 + errorMessage)', async () => {
    ingest.logs.mockResolvedValue({ accepted: 1, dropped: 0, reasons: ['ingest failed: database locked'] });
    const response = await handleOtlpHttpExport('logs', post('logs', Buffer.from('{}'), { 'content-type': 'application/json' }));
    expect(((await response.json()) as { partialSuccess: unknown }).partialSuccess).toEqual({
      rejectedLogRecords: 0,
      errorMessage: 'ingest failed: database locked',
    });
  });

  it('ingests a gzip body decoded', async () => {
    const plain = Buffer.from('{"resourceSpans":[]}');
    const gz = zlib.gzipSync(plain);
    ingest.traces.mockResolvedValue({ accepted: 0, dropped: 0, reasons: [] });
    await receiveOtlpExport('traces', { body: gz, contentType: 'application/json', contentEncoding: 'gzip' });
    expect(ingest.traces).toHaveBeenCalledWith(plain, 'application/json');
  });

  it('rejects an unknown content encoding', async () => {
    const result = await receiveOtlpExport('logs', { body: Buffer.from('x'), contentType: 'application/json', contentEncoding: 'zstd' });
    expect(result).toEqual({ accepted: 0, dropped: 1, reasons: ['unsupported content-encoding zstd'] });
    expect(ingest.logs).not.toHaveBeenCalled();
  });

  it('never answers a storage failure as a success: it throws OtlpUnavailableError', async () => {
    ingest.metrics.mockRejectedValue(new Error('database is locked'));
    await expect(
      receiveOtlpExport('metrics', { body: Buffer.from('{}'), contentType: 'application/json' }),
    ).rejects.toBeInstanceOf(OtlpUnavailableError);
  });

  it('answers a storage failure with 503 + Retry-After, so the producer spools and retries (JSON)', async () => {
    const PrismaTimeout = class extends Error {
      code = 'P2024';
    };
    ingest.traces.mockRejectedValue(new PrismaTimeout('Timed out fetching a new connection from the connection pool'));
    const response = await handleOtlpHttpExport('traces', post('traces', Buffer.from('{}'), { 'content-type': 'application/json' }));
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(await response.json()).toEqual({
      code: 14,
      message: 'not stored, retry: Timed out fetching a new connection from the connection pool',
    });
  });

  it('answers a storage failure with 503 and a protobuf Status (protobuf)', async () => {
    ingest.logs.mockRejectedValue(new Error('SQLITE_BUSY: database is locked'));
    const response = await handleOtlpHttpExport('logs', post('logs', Buffer.from([0x0a, 0x00]), { 'content-type': 'application/x-protobuf' }));
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toBe('application/x-protobuf');
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.equals(encodeRpcStatus(14, 'not stored, retry: SQLITE_BUSY: database is locked'))).toBe(true);
    expect([...bytes.subarray(0, 3)]).toEqual([0x08, 14, 0x12]);
  });

  it('keeps a body that cannot be decoded a 200 partial success (the producer must not retry it)', async () => {
    const response = await handleOtlpHttpExport(
      'traces',
      post('traces', Buffer.from('not gzip'), { 'content-type': 'application/json', 'content-encoding': 'gzip' }),
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { har: { dropped: number } }).har.dropped).toBe(1);
    expect(ingest.traces).not.toHaveBeenCalled();
  });

  it('answers a body that inflates past the cap with 413, without inflating it all', async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(8 * 1024 * 1024));
    await expect(
      receiveOtlpExport('traces', { body: bomb, contentType: 'application/json', contentEncoding: 'gzip' }, 1024 * 1024),
    ).rejects.toBeInstanceOf(OtlpBodyTooLargeError);
    for (const encoding of ['deflate', 'br'] as const) {
      const compressed = encoding === 'br' ? zlib.brotliCompressSync(Buffer.alloc(4 * 1024 * 1024)) : zlib.deflateSync(Buffer.alloc(4 * 1024 * 1024));
      await expect(
        receiveOtlpExport('traces', { body: compressed, contentType: 'application/json', contentEncoding: encoding }, 1024 * 1024),
      ).rejects.toBeInstanceOf(OtlpBodyTooLargeError);
    }
    const response = await handleOtlpHttpExport(
      'traces',
      post('traces', bomb, { 'content-type': 'application/json', 'content-encoding': 'gzip' }),
      1024 * 1024,
    );
    expect(response.status).toBe(413);
    expect(ingest.traces).not.toHaveBeenCalled();
  });

  it('answers a chunked body over the cap with 413 while reading it', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
        if (sent > 100) controller.close();
      },
    });
    const request = new Request('http://localhost/api/otel/v1/metrics', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json' },
      duplex: 'half',
    } as RequestInit);
    const response = await handleOtlpHttpExport('metrics', request, 1024 * 1024);
    expect(response.status).toBe(413);
    expect(sent).toBeLessThanOrEqual(18);
    expect(ingest.metrics).not.toHaveBeenCalled();
  });

  it('answers a declared content-length over the cap with 413 before reading', async () => {
    const response = await handleOtlpHttpExport(
      'logs',
      post('logs', Buffer.alloc(2048), { 'content-type': 'application/json', 'content-length': '2048' }),
      1024,
    );
    expect(response.status).toBe(413);
  });

  it('keeps the error message short with many distinct reasons', () => {
    const reasons = Array.from({ length: 8 }, (_, i) => `reason ${i} ${'x'.repeat(80)}`);
    const message = partialSuccessErrorMessage({ accepted: 0, dropped: 8, reasons });
    expect(message?.length).toBeLessThanOrEqual(300);
    expect(message).toMatch(/^8 not stored by Mission Control: reason 0/);
  });

  it('forwards nothing: Mission Control no longer has a forwarder (fan-out happens at the producer)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    expect(fs.existsSync(path.join(__dirname, 'otlp-forward.ts'))).toBe(false);
    const source = fs.readFileSync(path.join(__dirname, 'otlp-receiver.ts'), 'utf8');
    expect(source).not.toMatch(/otlp-forward|scheduleOtlpForward|x-har-otlp-forward/);
  });
});
