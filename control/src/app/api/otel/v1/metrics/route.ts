import { handleOtlpHttpExport } from '@/server/otlp-receiver';

export const runtime = 'nodejs';

/** OTLP/HTTP Export (JSON or protobuf): 200 with a spec `Export*ServiceResponse`, 413 too large, 503 not stored (retry). */
export async function POST(request: Request) {
  return handleOtlpHttpExport('metrics', request);
}
