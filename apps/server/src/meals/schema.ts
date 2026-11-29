import { sql } from 'drizzle-orm';
import {
  date,
  foreignKey,
  index,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
// Only referenced lazily: db/schema re-exports this module.
import { households, users } from '../db/schema';
import { dishes } from '../dishes/schema';

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const mealSlot = pgEnum('meal_slot', ['breakfast', 'lunch', 'dinner']);
export const mealStatus = pgEnum('meal_status', ['pending_claim', 'open', 'locked', 'served', 'cancelled', 'expired']);
export const orderItemStatus = pgEnum('order_item_status', ['submitted', 'accepted', 'rejected', 'withdrawn', 'completed', 'void']);

/**
 * One meal is identified by (household, date, slot). The partial unique index enforces at most one
 * non-cancelled, non-expired meal per (household, date, slot); both initiate and open merge onto an
 * existing meal via `INSERT ... ON CONFLICT DO NOTHING`. Every state transition is a single
 * conditional UPDATE (see routes), never read-then-write.
 */
export const meals = pgTable('meals', {
  id: uuid().defaultRandom().primaryKey(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  /** Calendar day in the household timezone, `YYYY-MM-DD`. */
  date: date().notNull(),
  slot: mealSlot('slot').notNull(),
  expectedAt: at('expected_at').notNull(),
  status: mealStatus('status').notNull().default('pending_claim'),
  initiatorId: uuid('initiator_id').notNull().references(() => users.id),
  cookId: uuid('cook_id').references(() => users.id),
  cancelReason: text('cancel_reason'),
  createdAt: at('created_at').notNull().defaultNow(),
}, table => [
  unique('meals_household_id_id_unique').on(table.householdId, table.id),
  uniqueIndex('meals_active_per_slot')
    .on(table.householdId, table.date, table.slot)
    .where(sql`${table.status} not in ('cancelled', 'expired')`),
  index('meals_by_expected_at').on(table.householdId, table.expectedAt),
  index('meals_pending_by_expected_at').on(table.expectedAt).where(sql`${table.status} = 'pending_claim'`),
]);

/**
 * An order line for one dish in one meal. The composite foreign keys guarantee a household can never
 * reference another household's meal or dish even if the application code mixes up ids.
 */
export const orderItems = pgTable('order_items', {
  id: uuid().defaultRandom().primaryKey(),
  householdId: uuid('household_id').notNull().references(() => households.id),
  mealId: uuid('meal_id').notNull(),
  dishId: uuid('dish_id').notNull(),
  ordererId: uuid('orderer_id').notNull().references(() => users.id),
  note: text('note'),
  status: orderItemStatus('status').notNull().default('submitted'),
  rejectReason: text('reject_reason'),
  createdAt: at('created_at').notNull().defaultNow(),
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
