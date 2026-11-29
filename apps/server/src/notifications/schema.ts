import { NOTIFICATION_TYPES } from '@family-meal/shared';
import { sql } from 'drizzle-orm';
import { bigint, boolean, check, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
// Only referenced lazily: db/schema re-exports this module.
import { households, users } from '../db/schema';

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const notificationType = pgEnum('notification_type', NOTIFICATION_TYPES);
/** pending: waiting to be sent (or retried); sent; skipped: no grant or the user refused; failed: gave up or non-retryable error. */
export const outboxStatus = pgEnum('notification_outbox_status', ['pending', 'sent', 'skipped', 'failed']);

/** One row per accepted `wx.requestSubscribeMessage` template; each unit of `remaining` pays for one message. */
export const subscriptionGrants = pgTable('subscription_grants', {
  userId: uuid('user_id').notNull().references(() => users.id),
  templateType: notificationType('template_type').notNull(),
  remaining: integer().notNull().default(0),
}, table => [
  primaryKey({ columns: [table.userId, table.templateType] }),
  check('subscription_grants_remaining_nonneg', sql`${table.remaining} >= 0`),
]);

/**
 * Notifications written in the same transaction as the business change. `mealId` deliberately has no foreign
 * key: the outbox must outlive meal rows and this slice must not depend on the meals tables.
 */
export const notificationOutbox = pgTable('notification_outbox', {
  id: bigint({ mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  householdId: uuid('household_id').notNull().references(() => households.id),
  mealId: uuid('meal_id').notNull(),
  templateType: notificationType('template_type').notNull(),
  payload: jsonb().$type<Record<string, string>>().notNull(),
  pagePath: text('page_path').notNull(),
  status: outboxStatus().notNull().default('pending'),
  attempts: integer().notNull().default(0),
  /** True once a grant unit has been deducted for this row, so retries do not deduct again. */
  grantReserved: boolean('grant_reserved').notNull().default(false),
  createdAt: at('created_at').notNull().defaultNow(),
  processedAt: at('processed_at'),
}, table => [
  index('notification_outbox_pending').on(table.id).where(sql`${table.status} = 'pending'`),
]);
