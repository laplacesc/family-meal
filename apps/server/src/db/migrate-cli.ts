import { migrate } from 'drizzle-orm/mysql2/migrator';
import { connectDb } from './client';
import { requireUtf8mb4Bin } from './charset';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('缺少 DATABASE_URL');
const { db, pool } = connectDb(url);
try {
  await requireUtf8mb4Bin(pool);
  await migrate(db, { migrationsFolder: 'drizzle' });
} finally {
  await pool.end();
}
