/**
 * SQLite accepts one writer. Prisma's default pool opens several connections,
 * and the ones that lose the lock surface as timeouts while a sync or an
 * OTLP ingest is mid-write. One connection queues that work in the client.
 */
export const SQLITE_POOL_PARAMS = 'connection_limit=1';

export function withSqlitePoolParams(url: string): string {
  if (!url.startsWith('file:') && !url.startsWith('sqlite:')) return url;
  if (/[?&]connection_limit=/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${SQLITE_POOL_PARAMS}`;
}

/**
 * Idempotent inserts race the single writer. Callers catch P2002 and reuse
 * the row; Prisma still emits the error when the client logs errors.
 */
export function isBenignPrismaError(message: string): boolean {
  return message.includes('Unique constraint failed');
}
