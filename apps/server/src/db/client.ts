import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

export function connectDb(connectionString: string, searchPath?: string) {
  const pool = new pg.Pool({ connectionString, options: searchPath && '-c search_path=' + searchPath });
  return { pool, db: drizzle(pool, { schema }) };
}

export type Database = NodePgDatabase<typeof schema>;
