import { ERROR_CODES } from '@family-meal/shared';
import { sql } from 'drizzle-orm';
import type { SQL, SQLWrapper } from 'drizzle-orm';
import { AppError } from './errors';

/** A sort key and the kind of value its cursor text is validated as and cast back to. */
export type SortKey = [expression: SQLWrapper, type: 'datetime' | 'uuid' | 'numeric' | 'int'];
type SortType = SortKey[1];

const invalidCursor = () => new AppError(422, ERROR_CODES.VALIDATION_FAILED, '分页参数无效，请刷新后重试');

const DATETIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\.(\d{6})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NUMERIC = /^-?\d{1,10}(?:\.\d{1,4})?$/;
const INT = /^-?\d{1,9}$/;

function isDatetime(value: string): boolean {
  const match = DATETIME.exec(value);
  if (!match) return false;
  const [, day, time, micros] = match;
  const ms = Date.parse(`${day}T${time}.${micros!.slice(0, 3)}Z`);
  // A date like 02-30 would roll over into March; MySQL would turn it into NULL and silently return no rows.
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(day!);
}

/**
 * MySQL's CAST turns text it cannot read into NULL with only a warning, which would make a forged cursor
 * return an empty page instead of an error. Every value is therefore checked here, before it reaches SQL.
 */
const VALID: Record<SortType, (value: string) => boolean> = {
  datetime: isDatetime,
  uuid: value => UUID.test(value),
  numeric: value => NUMERIC.test(value),
  int: value => INT.test(value),
};

/** The SQL type a validated cursor value is cast to; uuids are compared as plain strings (same collation as the column). */
const CAST_TYPE: Record<SortType, string | null> = {
  datetime: 'datetime(6)',
  uuid: null,
  numeric: 'decimal(14,4)',
  int: 'signed',
};

/** Cursor values are the keys of the last row, as text. */
export const encodeCursor = (values: string[]) => Buffer.from(JSON.stringify(values), 'utf8').toString('base64url');

export function decodeCursor(cursor: string, keys: readonly SortKey[]): string[] {
  let values: unknown;
  try {
    values = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (!Array.isArray(values) || values.length !== keys.length) throw invalidCursor();
  const texts: string[] = [];
  for (const [index, value] of values.entries()) {
    if (typeof value !== 'string' || !VALID[keys[index]![1]](value)) throw invalidCursor();
    texts.push(value);
  }
  return texts;
}

/** Sorts by every key descending. */
export const descendingKeys = (keys: readonly SortKey[]) => keys.map(([key]) => sql`${key} desc`);

/** The keys as one JSON array of strings, to build the next cursor from. */
export const keyText = (keys: readonly SortKey[]) => sql<string[]>`json_array(${sql.join(
  keys.map(([key, type]) => type === 'datetime' ? sql`date_format(${key}, '%Y-%m-%d %H:%i:%s.%f')` : sql`cast(${key} as char)`),
  sql`, `,
)})`;

/** Rows after the cursor in a descending sort on `keys`; `values` must come from `decodeCursor`. */
export function after(keys: readonly SortKey[], values: readonly string[]): SQL {
  const bound = keys.map(([, type], index) => {
    const castType = CAST_TYPE[type];
    return castType === null ? sql`${values[index]}` : sql`cast(${values[index]} as ${sql.raw(castType)})`;
  });
  return sql`(${sql.join(keys.map(([key]) => key), sql`, `)}) < (${sql.join(bound, sql`, `)})`;
}
