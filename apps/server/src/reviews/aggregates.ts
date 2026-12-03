import type { DishRating } from '@family-meal/shared';
import { and, eq, inArray, max, sql } from 'drizzle-orm';
import type { Database } from '../db/client';
import { reviews } from '../db/schema';
import { orderItems } from '../meals/schema';

/** Ratings of the given dishes, keyed by dish id; dishes without reviews are absent ("暂无评价"). */
export async function dishRatings(db: Database, householdId: string, dishIds: string[]): Promise<Map<string, DishRating>> {
  if (dishIds.length === 0) return new Map();
  const rows = await db
    .select({
      dishId: reviews.dishId,
      average: sql<string>`round(avg(${reviews.rating}), 1)`,
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(reviews)
    .where(and(eq(reviews.householdId, householdId), inArray(reviews.dishId, dishIds)))
    .groupBy(reviews.dishId);
  return new Map(rows.map(row => [row.dishId, { average: Number(row.average), count: row.count }]));
}

/** Most recent order time of the given dishes, keyed by dish id; never-ordered dishes are absent. */
export async function dishLastOrderedAt(db: Database, householdId: string, dishIds: string[]): Promise<Map<string, string>> {
  if (dishIds.length === 0) return new Map();
  const rows = await db
    .select({ dishId: orderItems.dishId, last: max(orderItems.createdAt) })
    .from(orderItems)
    .where(and(eq(orderItems.householdId, householdId), inArray(orderItems.dishId, dishIds)))
    .groupBy(orderItems.dishId);
  return new Map(rows.map(row => [row.dishId, row.last!.toISOString()]));
}
