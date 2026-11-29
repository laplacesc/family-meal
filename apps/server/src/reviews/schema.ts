import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';
// Only referenced lazily: db/schema re-exports this module.
import { households, users } from '../db/schema';
import { dishes } from '../dishes/schema';
import { orderItems } from '../meals/schema';

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * One review per completed order item. `dish_id` and `author_id` are copied from the order item in the
 * inserting statement, so aggregation by dish needs no join; the composite keys keep all three in one household.
 */
export const reviews = pgTable('reviews', {
  id: uuid().defaultRandom().primaryKey(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  orderItemId: uuid('order_item_id').notNull().unique(),
  dishId: uuid('dish_id').notNull(),
  authorId: uuid('author_id').notNull().references(() => users.id),
  rating: smallint().notNull(),
  text: text(),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, table => [
  check('reviews_rating_range', sql`${table.rating} between 1 and 5`),
  foreignKey({
    name: 'reviews_order_item_fk',
    columns: [table.householdId, table.orderItemId],
    foreignColumns: [orderItems.householdId, orderItems.id],
  }),
  foreignKey({
    name: 'reviews_dish_fk',
    columns: [table.householdId, table.dishId],
    foreignColumns: [dishes.householdId, dishes.id],
  }),
  index('reviews_by_dish').on(table.dishId, table.createdAt),
]);
