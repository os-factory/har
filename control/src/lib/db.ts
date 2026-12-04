import { PrismaClient } from '@prisma/client';
import { isBenignPrismaError, withSqlitePoolParams } from './sqlite';

if (process.env.DATABASE_URL) {
  process.env.DATABASE_URL = withSqlitePoolParams(process.env.DATABASE_URL);
}

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined };

function createPrismaClient(): PrismaClient {
  const client = new PrismaClient({
    log: [
      { emit: 'event', level: 'error' },
      ...(process.env.NODE_ENV === 'development'
        ? [{ emit: 'stdout' as const, level: 'warn' as const }]
        : []),
    ],
  });
  client.$on('error', (event) => {
    if (isBenignPrismaError(event.message)) return;
    console.error(event.message);
  });
  return client;
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;

const globalForSqlite = globalThis as unknown as { sqlitePragmas?: Promise<void> };

/**
 * WAL lets dashboard reads proceed during a write. busy_timeout waits out the
 * other writer instead of failing the request. journal_mode persists in the
 * file; the rest applies to this process's single connection.
 */
async function applySqlitePragmas(): Promise<void> {
  // journal_mode cannot change inside a transaction, so these stay separate.
  await prisma.$queryRawUnsafe('PRAGMA journal_mode=WAL');
  await prisma.$queryRawUnsafe('PRAGMA synchronous=NORMAL');
  await prisma.$queryRawUnsafe('PRAGMA busy_timeout=30000');
  await prisma.$queryRawUnsafe('PRAGMA cache_size=-20000');
  await prisma.$queryRawUnsafe('PRAGMA temp_store=MEMORY');
}

if (!globalForSqlite.sqlitePragmas && (process.env.DATABASE_URL ?? '').startsWith('file:')) {
  globalForSqlite.sqlitePragmas = applySqlitePragmas().catch((error: unknown) => {
    globalForSqlite.sqlitePragmas = undefined;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[sqlite] could not apply pragmas: ${message}`);
  });
}
