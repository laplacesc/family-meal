import type { Ingredient, RecipeStep } from '@family-meal/shared';
import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import type { PgTableExtraConfigValue } from 'drizzle-orm/pg-core';
// Referenced only inside lazy callbacks: db/schema re-exports this module.
import { households, users } from '../db/schema';

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const dishListing = pgEnum('dish_listing', ['listed', 'unlisted']);
export const dishRevisionStatus = pgEnum('dish_revision_status', ['pending', 'approved', 'blocked']);
export const imagePurpose = pgEnum('image_purpose', ['dish', 'avatar']);
/** uploading: ticket issued; checking: submitted to media_check_async (trace_id null when submission failed); pass/blocked: final. */
export const imageCheckStatus = pgEnum('image_check_status', ['uploading', 'checking', 'pass', 'blocked']);

/** Dish images belong to a household; avatars belong only to their owner. */
export const images = pgTable('images', {
  id: uuid().defaultRandom().primaryKey(),
  householdId: uuid('household_id').references(() => households.id),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  purpose: imagePurpose('purpose').notNull(),
  objectKey: text('object_key').notNull().unique(),
  checkStatus: imageCheckStatus('check_status').notNull().default('uploading'),
  traceId: text('trace_id').unique(),
  submittedAt: at('submitted_at'),
  createdAt: at('created_at').notNull().defaultNow(),
}, table => [
  unique('images_household_id_id_unique').on(table.householdId, table.id),
  check('images_dish_has_household', sql`(${table.purpose} = 'dish') = (${table.householdId} is not null)`),
  index('images_checking_by_submitted_at').on(table.submittedAt).where(sql`${table.checkStatus} = 'checking'`),
]);

/** A household's first-level dish categories, shown in `sort_order` then `id` order. */
export const dishCategories = pgTable('dish_categories', {
  id: uuid().defaultRandom().primaryKey(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  name: text().notNull(),
  sortOrder: integer('sort_order').notNull(),
}, table => [
  unique('dish_categories_household_id_id_unique').on(table.householdId, table.id),
  unique('dish_categories_household_id_name_unique').on(table.householdId, table.name),
]);

/**
 * Members only ever read `published_revision_id`; edits create a revision and move `latest_revision_id`.
 * Both pointers are set in the creating transaction and may only name revisions of this dish.
 * `category_id` is not part of a revision: changing it takes effect at once.
 */
export const dishes = pgTable('dishes', {
  id: uuid().defaultRandom().primaryKey(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  authorId: uuid('author_id').notNull().references(() => users.id),
  listing: dishListing('listing').notNull().default('listed'),
  publishedRevisionId: uuid('published_revision_id'),
  latestRevisionId: uuid('latest_revision_id'),
  categoryId: uuid('category_id'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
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

export const dishRevisions = pgTable('dish_revisions', {
  id: uuid().defaultRandom().primaryKey(),
  householdId: uuid('household_id').notNull(),
  dishId: uuid('dish_id').notNull(),
  name: text().notNull(),
  description: text().notNull().default(''),
  ingredients: jsonb().$type<Ingredient[]>().notNull(),
  steps: jsonb().$type<RecipeStep[]>().notNull(),
  status: dishRevisionStatus('status').notNull().default('pending'),
  createdAt: at('created_at').notNull().defaultNow(),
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
export const dishRevisionImages = pgTable('dish_revision_images', {
  householdId: uuid('household_id').notNull(),
  revisionId: uuid('revision_id').notNull(),
  imageId: uuid('image_id').notNull(),
  position: integer(),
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
