import { randomUUID } from 'node:crypto';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll } from 'vitest';
import { connectDb } from '../../src/db/client';

export function testDb() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/family_meal';
  const schema = 'test_' + randomUUID().replaceAll('-', '');
  const { db, pool } = connectDb(url, schema);
  beforeAll(async () => {
    await pool.query('CREATE SCHEMA ' + schema);
    await migrate(db, { migrationsFolder: 'drizzle', migrationsSchema: schema });
  });
  afterAll(async () => {
    try {
      await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await pool.end();
    }
  });
  return { db, pool };
}
