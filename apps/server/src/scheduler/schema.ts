import { mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { at } from '../db/columns';

/** When each scheduled job last started. Kept in the database because instances come and go between wake-ups. */
export const jobRuns = mysqlTable('job_runs', {
  name: varchar({ length: 64 }).primaryKey(),
  lastRunAt: at('last_run_at').notNull(),
});
