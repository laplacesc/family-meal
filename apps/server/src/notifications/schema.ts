import { NOTIFICATION_TYPES } from '@family-meal/shared';
import { sql } from 'drizzle-orm';
import { bigint, boolean, check, index, int, json, mysqlEnum, mysqlTable, primaryKey, varchar } from 'drizzle-orm/mysql-core';
// Only referenced lazily: db/schema re-exports this module.
import { households, users } from '../db/schema';
import { at, atNow, uuid } from '../db/columns';

/**
 * One row per accepted `wx.requestSubscribeMessage` template; each unit of `remaining` pays for one message.
 * Keyed by the WeChat template id, not by notification type: several types (cancel/serve/claim) share one
 * template, and WeChat's quota is per template, so one accepted subscription must cover all of them.
 */
export const subscriptionGrants = mysqlTable('subscription_grants', {
  userId: uuid('user_id').notNull().references(() => users.id),
  templateId: varchar('template_id', { length: 64 }).notNull(),
  remaining: int().notNull().default(0),
}, table => [
  primaryKey({ columns: [table.userId, table.templateId] }),
  check('subscription_grants_remaining_nonneg', sql`${table.remaining} >= 0`),
]);

/**
 * Notifications written in the same transaction as the business change. `mealId` deliberately has no foreign
 * key: the outbox must outlive meal rows and this slice must not depend on the meals tables.
 * status — pending: waiting to be sent (or retried); sent; skipped: no grant or the user refused; failed: gave up or non-retryable error.
 */
export const notificationOutbox = mysqlTable('notification_outbox', {
  id: bigint({ mode: 'number' }).autoincrement().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  householdId: uuid('household_id').notNull().references(() => households.id),
  mealId: uuid('meal_id').notNull(),
  templateType: mysqlEnum('template_type', NOTIFICATION_TYPES).notNull(),
  payload: json().$type<Record<string, string>>().notNull(),
  pagePath: varchar('page_path', { length: 255 }).notNull(),
  status: mysqlEnum(['pending', 'sent', 'skipped', 'failed']).notNull().default('pending'),
  attempts: int().notNull().default(0),
  /** True once a grant unit has been deducted for this row, so retries do not deduct again. */
  grantReserved: boolean('grant_reserved').notNull().default(false),
  createdAt: atNow('created_at'),
  processedAt: at('processed_at'),
}, table => [
  index('notification_outbox_by_status').on(table.status, table.id),
]);
