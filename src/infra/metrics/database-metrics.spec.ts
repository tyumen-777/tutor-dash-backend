import { describe, expect, it } from 'vitest';

import { sqlErrorCode, sqlLabels } from './database-metrics.js';

describe('sqlLabels', () => {
  it.each([
    [
      'SELECT "public"."students"."id" FROM "public"."students" WHERE 1=1',
      'select',
      'students',
    ],
    ['\n  SELECT 1 FROM "user" WHERE "id" = $1 FOR UPDATE', 'select', 'user'],
    ['INSERT INTO "public"."lessons" ("id") VALUES ($1)', 'insert', 'lessons'],
    ['UPDATE "public"."payments" SET "a" = $1', 'update', 'payments'],
    ['DELETE FROM "public"."session" WHERE 1=1', 'delete', 'session'],
    ['SELECT 1', 'select', 'none'],
    ['BEGIN', 'begin', 'none'],
    ['COMMIT', 'commit', 'none'],
    ['SAVEPOINT sp_1', 'other', 'none'],
    ['', 'other', 'none'],
  ])('%s', (sql, operation, table) => {
    expect(sqlLabels(sql)).toEqual({ operation, table });
  });
});

describe('sqlErrorCode', () => {
  it('отличает SQLSTATE от сетевых ошибок', () => {
    expect(sqlErrorCode({ code: '23505' })).toBe('23505');
    expect(sqlErrorCode({ code: 'ECONNRESET' })).toBe('connection');
    expect(sqlErrorCode(new Error('Connection terminated'))).toBe('connection');
  });
});
