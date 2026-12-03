import { randomUUID } from 'node:crypto';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import { afterAll, beforeAll } from 'vitest';
import { connectDb } from '../../src/db/client';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'mysql://root:mysql@127.0.0.1:33069/family_meal';

/** `TEST_DATABASE_URL` pointing at another database on the same server. */
export function urlFor(database: string): string {
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = '/' + database;
  return url.toString();
}

export const CREATE_TEST_DATABASE = (name: string) =>
  `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`;

/** One throw-away database per test file, migrated from `drizzle/`, dropped afterwards. */
export function testDb() {
  const name = 'test_' + randomUUID().replaceAll('-', '');
  const admin = connectDb(TEST_DATABASE_URL);
  const { db, pool } = connectDb(urlFor(name));
  beforeAll(async () => {
    await admin.pool.query(CREATE_TEST_DATABASE(name));
    await migrate(db, { migrationsFolder: 'drizzle' });
  });
  afterAll(async () => {
    try {
      await pool.end();
      await admin.pool.query(`DROP DATABASE IF EXISTS \`${name}\``);
    } finally {
      await admin.pool.end();
    }
  });
  return { db, pool, url: urlFor(name) };
}
