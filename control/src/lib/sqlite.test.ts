import { describe, expect, it } from 'vitest';
import { isBenignPrismaError, withSqlitePoolParams } from './sqlite';

describe('withSqlitePoolParams', () => {
  it('pins a sqlite file URL to one connection', () => {
    expect(withSqlitePoolParams('file:/data/har_control.db')).toBe(
      'file:/data/har_control.db?connection_limit=1',
    );
    expect(withSqlitePoolParams('file:./agent_1.db')).toBe('file:./agent_1.db?connection_limit=1');
  });

  it('leaves a URL that already sets the pool, and non-sqlite URLs, alone', () => {
    expect(withSqlitePoolParams('file:/data/har_control.db?connection_limit=1')).toBe(
      'file:/data/har_control.db?connection_limit=1',
    );
    expect(withSqlitePoolParams('file:./dev.db?socket_timeout=10')).toBe(
      'file:./dev.db?socket_timeout=10&connection_limit=1',
    );
    expect(withSqlitePoolParams('postgresql://localhost/har')).toBe('postgresql://localhost/har');
  });
});

describe('isBenignPrismaError', () => {
  it('recognises a unique-constraint race and nothing else', () => {
    expect(
      isBenignPrismaError(
        'Unique constraint failed on the fields: (`repositoryId`,`agentTool`,`sessionId`,`observationKey`)',
      ),
    ).toBe(true);
    expect(isBenignPrismaError('database is locked')).toBe(false);
  });
});
