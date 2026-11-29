import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { connectDb } from './client';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('缺少 DATABASE_URL');
const { db, pool } = connectDb(url);
try {
  await migrate(db, { migrationsFolder: 'drizzle' });
} finally {
  await pool.end();
}
