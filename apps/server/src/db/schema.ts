import { boolean, index, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
// Referenced only inside a lazy callback: dishes/schema imports `users` back from this module.
import { images } from '../dishes/schema';

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const users = pgTable('users', {
  id: uuid().defaultRandom().primaryKey(),
  openid: text().notNull().unique(),
  nickname: text(),
  /** Owner's own `purpose = 'avatar'` image; others see it only once its check passes. */
  avatarImageId: uuid('avatar_image_id').references((): AnyPgColumn => images.id),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const sessions = pgTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  expiresAt: at('expires_at').notNull(),
}, table => [index('sessions_by_expires_at').on(table.expiresAt)]);

export const households = pgTable('households', {
  id: uuid().defaultRandom().primaryKey(),
  name: text().notNull(),
  timezone: text().notNull().default('Asia/Shanghai'),
  createdAt: at('created_at').notNull().defaultNow(),
  closedAt: at('closed_at'),
});

export const memberships = pgTable('memberships', {
  householdId: uuid('household_id').notNull().references(() => households.id),
  userId: uuid('user_id').notNull().references(() => users.id),
  isCook: boolean('is_cook').notNull().default(false),
  isOwner: boolean('is_owner').notNull().default(false),
  joinedAt: at('joined_at').notNull().defaultNow(),
  leftAt: at('left_at'),
  /** Set when an owner removed this member; only invites created afterwards let them back in. */
  removedAt: at('removed_at'),
}, table => [
  primaryKey({ columns: [table.householdId, table.userId] }),
  uniqueIndex('memberships_one_owner').on(table.householdId).where(sql`${table.isOwner} and ${table.leftAt} is null`),
  index('memberships_by_user').on(table.userId),
]);

export const invites = pgTable('invites', {
  token: text().primaryKey(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  inviterId: uuid('inviter_id').notNull().references(() => users.id),
  createdAt: at('created_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
});

export * from '../dishes/schema';
export * from '../notifications/schema';
export * from '../meals/schema';
export * from '../reviews/schema';
