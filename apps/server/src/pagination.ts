import { ERROR_CODES } from '@family-meal/shared';
import { sql } from 'drizzle-orm';
import type { SQL, SQLWrapper } from 'drizzle-orm';
import { AppError } from './errors';

/** A sort key and the PostgreSQL type its cursor value is cast back to. */
export type SortKey = [expression: SQLWrapper, type: 'timestamptz' | 'uuid' | 'numeric' | 'int'];

const invalidCursor = () => new AppError(422, ERROR_CODES.VALIDATION_FAILED, '分页参数无效，请刷新后重试');

/** Cursor values are the keys of the last row, as PostgreSQL text. */
export const encodeCursor = (values: string[]) => Buffer.from(JSON.stringify(values), 'utf8').toString('base64url');

export function decodeCursor(cursor: string, keys: readonly SortKey[]): string[] {
  let values: unknown;
  try {
    values = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (!Array.isArray(values) || values.length !== keys.length || !values.every(value => typeof value === 'string')) {
    throw invalidCursor();
  }
  return values as string[];
}

/** Sorts by every key descending. */
export const descendingKeys = (keys: readonly SortKey[]) => keys.map(([key]) => sql`${key} desc`);

/** The keys as one text[] column, to build the next cursor from. */
export const keyText = (keys: readonly SortKey[]) =>
  sql<string[]>`array[${sql.join(keys.map(([key]) => sql`(${key})::text`), sql`, `)}]`;

/** Rows after the cursor in a descending sort on `keys`. */
export function after(keys: readonly SortKey[], values: readonly string[]): SQL {
  const bound = keys.map(([, type], index) => sql`cast(${values[index]} as ${sql.raw(type)})`);
  return sql`(${sql.join(keys.map(([key]) => key), sql`, `)}) < (${sql.join(bound, sql`, `)})`;
}

const INVALID_TEXT_CODES = new Set(['22P02', '22007', '22008', '22003']);

/** Maps a cursor value PostgreSQL cannot cast to the same 422 as a malformed cursor. */
export async function withCursor<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause ?? error;
    if (INVALID_TEXT_CODES.has((cause as { code?: string }).code ?? '')) throw invalidCursor();
    throw error;
  }
}
