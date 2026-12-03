import { sql } from 'drizzle-orm';
import { date, foreignKey, index, mysqlEnum, mysqlTable, text, tinyint, unique, uniqueIndex, varchar } from 'drizzle-orm/mysql-core';
// Only referenced lazily: db/schema re-exports this module.
import { households, users } from '../db/schema';
import { at, atNow, uuid, uuidPk } from '../db/columns';
import { dishes } from '../dishes/schema';

/**
 * One meal is identified by (household, date, slot). `active_slot` is 1 while the meal is neither cancelled nor
 * expired and NULL afterwards; NULLs never collide in a unique index, so the unique index below allows at most one
 * live meal per (household, date, slot). Both initiate and open merge onto an existing meal by inserting and
 * catching the duplicate-key error. Every state transition is a single conditional UPDATE (see routes), never
 * read-then-write.
 */
export const meals = mysqlTable('meals', {
  id: uuidPk(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  /** Calendar day in the household timezone, `YYYY-MM-DD`. */
  date: date({ mode: 'string' }).notNull(),
  slot: mysqlEnum(['breakfast', 'lunch', 'dinner']).notNull(),
  expectedAt: at('expected_at').notNull(),
  status: mysqlEnum(['pending_claim', 'open', 'locked', 'served', 'cancelled', 'expired']).notNull().default('pending_claim'),
  initiatorId: uuid('initiator_id').notNull().references(() => users.id),
  cookId: uuid('cook_id').references(() => users.id),
  cancelReason: text('cancel_reason'),
  createdAt: atNow('created_at'),
  activeSlot: tinyint('active_slot').generatedAlwaysAs(
    sql`(case when \`status\` not in ('cancelled', 'expired') then 1 end)`,
    { mode: 'virtual' },
  ),
}, table => [
  unique('meals_household_id_id_unique').on(table.householdId, table.id),
  uniqueIndex('meals_active_per_slot').on(table.householdId, table.date, table.slot, table.activeSlot),
  index('meals_by_expected_at').on(table.householdId, table.expectedAt),
  index('meals_by_status_expected_at').on(table.status, table.expectedAt),
]);

/**
 * An order line for one dish in one meal. The composite foreign keys guarantee a household can never
 * reference another household's meal or dish even if the application code mixes up ids.
 */
export const orderItems = mysqlTable('order_items', {
  id: uuidPk(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  mealId: uuid('meal_id').notNull(),
  dishId: uuid('dish_id').notNull(),
  ordererId: uuid('orderer_id').notNull().references(() => users.id),
  note: varchar({ length: 255 }),
  status: mysqlEnum(['submitted', 'accepted', 'rejected', 'withdrawn', 'completed', 'void']).notNull().default('submitted'),
  rejectReason: varchar('reject_reason', { length: 255 }),
  createdAt: atNow('created_at'),
}, table => [
  unique('order_items_household_id_id_unique').on(table.householdId, table.id),
  foreignKey({
    name: 'order_items_meal_fk',
    columns: [table.householdId, table.mealId],
    foreignColumns: [meals.householdId, meals.id],
  }),
  foreignKey({
    name: 'order_items_dish_fk',
    columns: [table.householdId, table.dishId],
    foreignColumns: [dishes.householdId, dishes.id],
  }),
  index('order_items_by_meal').on(table.mealId),
]);
