/** drizzle wraps driver errors and keeps the original in `cause`. */
function driverError(error: unknown): object | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('cause' in error && typeof error.cause === 'object' && error.cause !== null) return error.cause;
  return error;
}

/** The MySQL error code (e.g. `ER_DUP_ENTRY`) of a failed query, if any. */
export function mysqlCode(error: unknown): string | undefined {
  const cause = driverError(error);
  return cause && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined;
}

/** MySQL error 1062: the insert or update would duplicate the unique key named `key`. */
export function isDuplicateKey(error: unknown, key: string): boolean {
  const cause = driverError(error);
  if (!cause || mysqlCode(cause) !== 'ER_DUP_ENTRY') return false;
  // "Duplicate entry '…' for key 'table.key'"
  return 'message' in cause && typeof cause.message === 'string' && cause.message.endsWith(`.${key}'`);
}
