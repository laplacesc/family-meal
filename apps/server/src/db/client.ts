import { drizzle } from 'drizzle-orm/mysql2';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import mysql from 'mysql2';
import type { Pool } from 'mysql2';
import type { Pool as PromisePool } from 'mysql2/promise';
import { CONNECT_ATTEMPT_TIMEOUT_MS, withConnectRetry } from './connect-retry';
import * as schema from './schema';

/** Every connection stores and reads UTC and behaves like PostgreSQL's default isolation (design D1). */
const SESSION_SETUP = [
  "SET time_zone = '+00:00'",
  'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED',
];

/** `$client` is the mysql2 callback pool; the scheduler needs it to hold one connection for a named lock. */
export type Database = MySql2Database<typeof schema> & { $client: Pool };

export function connectDb(connectionString: string): { db: Database; pool: PromisePool } {
  const core = mysql.createPool({
    uri: connectionString,
    charset: 'utf8mb4',
    timezone: 'Z',
    connectTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
  });
  core.on('connection', connection => {
    for (const statement of SESSION_SETUP) connection.query(statement);
  });
  withConnectRetry(core);
  const db = drizzle(core, { schema, mode: 'default' });
  return { pool: core.promise(), db };
}
