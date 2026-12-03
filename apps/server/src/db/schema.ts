import { sql } from 'drizzle-orm';
import { boolean, index, mysqlTable, primaryKey, tinyint, uniqueIndex, varchar } from 'drizzle-orm/mysql-core';
import type { AnyMySqlColumn } from 'drizzle-orm/mysql-core';
// Referenced only inside a lazy callback: dishes/schema imports `users` back from this module.
import { images } from '../dishes/schema';
import { at, atNow, uuid, uuidPk } from './columns';

export const users = mysqlTable('users', {
  id: uuidPk(),
  openid: varchar({ length: 64 }).notNull().unique(),
  nickname: varchar({ length: 64 }),
  /** Owner's own `purpose = 'avatar'` image; others see it only once its check passes. */
  avatarImageId: uuid('avatar_image_id').references((): AnyMySqlColumn => images.id),
  createdAt: atNow('created_at'),
});

export const sessions = mysqlTable('sessions', {
  tokenHash: varchar('token_hash', { length: 64 }).primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  expiresAt: at('expires_at').notNull(),
}, table => [index('sessions_by_expires_at').on(table.expiresAt)]);

export const households = mysqlTable('households', {
  id: uuidPk(),
  name: varchar({ length: 64 }).notNull(),
  timezone: varchar({ length: 64 }).notNull().default('Asia/Shanghai'),
  createdAt: atNow('created_at'),
  closedAt: at('closed_at'),
});

export const memberships = mysqlTable('memberships', {
  householdId: uuid('household_id').notNull().references(() => households.id),
  userId: uuid('user_id').notNull().references(() => users.id),
  isCook: boolean('is_cook').notNull().default(false),
  isOwner: boolean('is_owner').notNull().default(false),
  joinedAt: atNow('joined_at'),
  leftAt: at('left_at'),
  /** Set when an owner removed this member; only invites created afterwards let them back in. */
  removedAt: at('removed_at'),
  /** 1 for the household's current owner, NULL otherwise: NULLs never collide, so the unique index allows one owner. */
  ownerFlag: tinyint('owner_flag').generatedAlwaysAs(
    sql`(case when \`is_owner\` and \`left_at\` is null then 1 end)`,
    { mode: 'virtual' },
  ),
}, table => [
  primaryKey({ columns: [table.householdId, table.userId] }),
  uniqueIndex('memberships_one_owner').on(table.householdId, table.ownerFlag),
  index('memberships_by_user').on(table.userId),
]);

export const invites = mysqlTable('invites', {
  token: varchar({ length: 64 }).primaryKey(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  inviterId: uuid('inviter_id').notNull().references(() => users.id),
  createdAt: atNow('created_at'),
  expiresAt: at('expires_at').notNull(),
});

export * from '../dishes/schema';
export * from '../notifications/schema';
export * from '../meals/schema';
export * from '../reviews/schema';
export * from '../scheduler/schema';
