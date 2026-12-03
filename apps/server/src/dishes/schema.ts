import type { Ingredient, RecipeStep } from '@family-meal/shared';
import { sql } from 'drizzle-orm';
import { check, foreignKey, index, int, json, mysqlEnum, mysqlTable, primaryKey, text, unique, varchar } from 'drizzle-orm/mysql-core';
import type { MySqlTableExtraConfigValue } from 'drizzle-orm/mysql-core';
// Referenced only inside lazy callbacks: db/schema re-exports this module.
import { households, users } from '../db/schema';
import { at, atNow, uuid, uuidPk } from '../db/columns';

/** uploading: ticket issued; checking: submitted to media_check_async (trace_id null when submission failed); pass/blocked: final. */
const IMAGE_CHECK_STATUSES = ['uploading', 'checking', 'pass', 'blocked'] as const;

/** Dish images belong to a household; avatars belong only to their owner. */
export const images = mysqlTable('images', {
  id: uuidPk(),
  householdId: uuid('household_id').references(() => households.id),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  purpose: mysqlEnum(['dish', 'avatar']).notNull(),
  objectKey: varchar('object_key', { length: 255 }).notNull().unique(),
  checkStatus: mysqlEnum('check_status', IMAGE_CHECK_STATUSES).notNull().default('uploading'),
  traceId: varchar('trace_id', { length: 128 }).unique(),
  submittedAt: at('submitted_at'),
  createdAt: atNow('created_at'),
}, table => [
  unique('images_household_id_id_unique').on(table.householdId, table.id),
  check('images_dish_has_household', sql`(${table.purpose} = 'dish') = (${table.householdId} is not null)`),
  index('images_by_check_status').on(table.checkStatus, table.submittedAt),
]);

/** A household's first-level dish categories, shown in `sort_order` then `id` order. */
export const dishCategories = mysqlTable('dish_categories', {
  id: uuidPk(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  name: varchar({ length: 32 }).notNull(),
  sortOrder: int('sort_order').notNull(),
}, table => [
  unique('dish_categories_household_id_id_unique').on(table.householdId, table.id),
  unique('dish_categories_household_id_name_unique').on(table.householdId, table.name),
]);

/**
 * Members only ever read `published_revision_id`; edits create a revision and move `latest_revision_id`.
 * Both pointers are set in the creating transaction and may only name revisions of this dish.
 * `category_id` is not part of a revision: changing it takes effect at once.
 */
export const dishes = mysqlTable('dishes', {
  id: uuidPk(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  authorId: uuid('author_id').notNull().references(() => users.id),
  listing: mysqlEnum(['listed', 'unlisted']).notNull().default('listed'),
  publishedRevisionId: uuid('published_revision_id'),
  latestRevisionId: uuid('latest_revision_id'),
  categoryId: uuid('category_id'),
  createdAt: atNow('created_at'),
}, (table): MySqlTableExtraConfigValue[] => [
  unique('dishes_household_id_id_unique').on(table.householdId, table.id),
  foreignKey({
    name: 'dishes_published_revision_fk',
    columns: [table.id, table.publishedRevisionId],
    foreignColumns: [dishRevisions.dishId, dishRevisions.id],
  }),
  foreignKey({
    name: 'dishes_latest_revision_fk',
    columns: [table.id, table.latestRevisionId],
    foreignColumns: [dishRevisions.dishId, dishRevisions.id],
  }),
  foreignKey({
    name: 'dishes_category_fk',
    columns: [table.householdId, table.categoryId],
    foreignColumns: [dishCategories.householdId, dishCategories.id],
  }),
  index('dishes_by_category').on(table.householdId, table.categoryId),
]);

export const dishRevisions = mysqlTable('dish_revisions', {
  id: uuidPk(),
  householdId: uuid('household_id').notNull(),
  dishId: uuid('dish_id').notNull(),
  name: varchar({ length: 64 }).notNull(),
  description: text().notNull().default(sql`('')`),
  ingredients: json().$type<Ingredient[]>().notNull(),
  steps: json().$type<RecipeStep[]>().notNull(),
  status: mysqlEnum(['pending', 'approved', 'blocked']).notNull().default('pending'),
  createdAt: atNow('created_at'),
}, table => [
  unique('dish_revisions_dish_id_id_unique').on(table.dishId, table.id),
  unique('dish_revisions_household_id_id_unique').on(table.householdId, table.id),
  foreignKey({
    name: 'dish_revisions_dish_fk',
    columns: [table.householdId, table.dishId],
    foreignColumns: [dishes.householdId, dishes.id],
  }),
]);

/** Every image a revision uses: gallery images have `position` 0..8, step-only images have none. */
export const dishRevisionImages = mysqlTable('dish_revision_images', {
  householdId: uuid('household_id').notNull(),
  revisionId: uuid('revision_id').notNull(),
  imageId: uuid('image_id').notNull(),
  position: int(),
}, table => [
  primaryKey({ columns: [table.revisionId, table.imageId] }),
  unique('dish_revision_images_position_unique').on(table.revisionId, table.position),
  check('dish_revision_images_position_range', sql`${table.position} between 0 and 8`),
  foreignKey({
    name: 'dish_revision_images_revision_fk',
    columns: [table.householdId, table.revisionId],
    foreignColumns: [dishRevisions.householdId, dishRevisions.id],
  }),
  foreignKey({
    name: 'dish_revision_images_image_fk',
    columns: [table.householdId, table.imageId],
    foreignColumns: [images.householdId, images.id],
  }),
  index('dish_revision_images_by_image').on(table.imageId),
]);
