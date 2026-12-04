import { ERROR_CODES } from '@family-meal/shared';
import type { MealView, OrderItemView, OrderItemStatus } from '@family-meal/shared';
import { and, asc, eq, gt, inArray, isNull, not, or } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Database } from '../db/client';
import { memberships, users } from '../db/schema';
import { dishes, dishRevisionImages, dishRevisions, images } from '../dishes/schema';
import type { ObjectStorage } from '../providers/cloud-storage';
import { AppError } from '../errors';
import { notFound } from '../households/access';
import { lockOpenHousehold } from '../households/locking';
import type { Tx } from '../households/locking';
import { meals, orderItems } from './schema';

export type MealRow = typeof meals.$inferSelect;
type QueryDb = Database | Tx;

export const ACTIVE_MEAL_STATUSES = ['pending_claim', 'open', 'locked'] as const;
export const COOKING_STATUSES = ['open', 'locked'] as const;
export const DECIDABLE_ITEM_STATUSES = ['submitted', 'accepted', 'rejected'] as const;
const VOIDABLE_ITEM_STATUSES = ['submitted', 'accepted'] as const;

/**
 * A pending meal whose expected time has passed is expired for every reader, whether or not the tick has written
 * that down yet (spec `meal-ordering`: 待认领餐次过期; design D8).
 */
export const isOverdue = (meal: Pick<MealRow, 'status' | 'expectedAt'>, now: Date) =>
  meal.status === 'pending_claim' && meal.expectedAt <= now;

/** Meals that still count as upcoming at `now`: cooking, or waiting for a cook with time left. */
export const isActiveNow = (now: Date) => or(
  inArray(meals.status, COOKING_STATUSES),
  and(eq(meals.status, 'pending_claim'), gt(meals.expectedAt, now)),
)!;

/** Everything that is not upcoming at `now`: the history, including meals the tick has not yet marked expired. */
export const isHistoryNow = (now: Date) => not(isActiveNow(now));

export const mealKey = (householdId: string, id: string) =>
  and(eq(meals.householdId, householdId), eq(meals.id, id));

export const mealItemsKey = (householdId: string, mealId: string) =>
  and(eq(orderItems.householdId, householdId), eq(orderItems.mealId, mealId));

export const itemKey = (householdId: string, mealId: string, itemId: string) =>
  and(mealItemsKey(householdId, mealId), eq(orderItems.id, itemId));

export function mealConflict() {
  return new AppError(409, ERROR_CODES.CONFLICT, '餐次状态已变化，请刷新后重试');
}

export function requireMealCook(meal: MealRow, userId: string) {
  if (meal.cookId !== userId) {
    throw new AppError(403, ERROR_CODES.NOT_MEAL_COOK, '只有这顿饭的负责厨师可以操作');
  }
}

export async function lockMealHousehold(tx: Tx, householdId: string, userId: string, cookRequired: boolean) {
  // The same lock as leave/cook-off. Recheck membership after acquiring it; the preHandler is a snapshot.
  const household = await lockOpenHousehold(tx, householdId);
  if (!household) throw notFound();
  const [member] = await tx.select({ isCook: memberships.isCook }).from(memberships).where(and(
    eq(memberships.householdId, householdId), eq(memberships.userId, userId), isNull(memberships.leftAt),
  )).limit(1);
  if (!member) throw notFound();
  if (cookRequired && !member.isCook) {
    throw new AppError(403, ERROR_CODES.FORBIDDEN, '请先开启厨师身份');
  }
  return household;
}

export function viewMeal(meal: MealRow, cookNickname: string | null, now: Date): MealView {
  return {
    id: meal.id, date: meal.date, slot: meal.slot, expectedAt: meal.expectedAt.toISOString(),
    status: isOverdue(meal, now) ? 'expired' : meal.status, initiatorId: meal.initiatorId, cookId: meal.cookId, cookNickname,
    cancelReason: meal.cancelReason,
  };
}

export async function selectMeal(db: QueryDb, householdId: string, mealId: string) {
  const [meal] = await db.select().from(meals).where(mealKey(householdId, mealId));
  if (!meal) throw notFound();
  return meal;
}

export async function selectMealViews(db: QueryDb, householdId: string, now: Date, filter?: SQL, sort?: SQL[], limit?: number) {
  const query = db.select({ meal: meals, cookNickname: users.nickname }).from(meals)
    .leftJoin(users, eq(users.id, meals.cookId)).where(and(eq(meals.householdId, householdId), filter))
    .orderBy(...(sort ?? []));
  const rows = await (limit === undefined ? query : query.limit(limit));
  return rows.map(({ meal, cookNickname }) => viewMeal(meal, cookNickname, now));
}

export async function readMealView(db: QueryDb, householdId: string, mealId: string, now: Date): Promise<MealView> {
  const [view] = await selectMealViews(db, householdId, now, eq(meals.id, mealId));
  if (!view) throw notFound();
  return view;
}

export function selectItems(db: QueryDb, householdId: string, mealId: string, options?: {
  filter?: SQL;
  storage?: Pick<ObjectStorage, 'signedGet'>;
}): Promise<OrderItemView[]> {
  const { filter, storage } = options ?? {};
  return db.select({
    id: orderItems.id,
    dishId: orderItems.dishId,
    dishName: dishRevisions.name,
    ordererId: orderItems.ordererId,
    ordererNickname: users.nickname,
    note: orderItems.note,
    status: orderItems.status,
    rejectReason: orderItems.rejectReason,
    coverObjectKey: images.objectKey,
  }).from(orderItems)
    .innerJoin(dishes, and(eq(dishes.householdId, orderItems.householdId), eq(dishes.id, orderItems.dishId)))
    // A dish that was ever orderable has a published revision; delisting does not remove it.
    .innerJoin(dishRevisions, and(eq(dishRevisions.householdId, dishes.householdId), eq(dishRevisions.id, dishes.publishedRevisionId)))
    .leftJoin(dishRevisionImages, and(
      eq(dishRevisionImages.householdId, dishes.householdId),
      eq(dishRevisionImages.revisionId, dishRevisions.id),
      eq(dishRevisionImages.position, 0),
    ))
    .leftJoin(images, and(eq(images.id, dishRevisionImages.imageId), eq(images.checkStatus, 'pass')))
    .innerJoin(users, eq(users.id, orderItems.ordererId))
    .where(and(mealItemsKey(householdId, mealId), filter))
    .orderBy(asc(orderItems.createdAt), asc(orderItems.id))
    .then(rows => rows.map(row => ({
      id: row.id,
      dishId: row.dishId,
      dishName: row.dishName,
      coverUrl: storage && row.coverObjectKey !== null ? storage.signedGet(row.coverObjectKey) : null,
      ordererId: row.ordererId,
      ordererNickname: row.ordererNickname,
      note: row.note,
      status: row.status,
      rejectReason: row.rejectReason,
    })));
}

export async function moveItems(tx: Tx, householdId: string, mealId: string, from: readonly OrderItemStatus[], to: OrderItemStatus) {
  await tx.update(orderItems).set({ status: to }).where(and(
    mealItemsKey(householdId, mealId), inArray(orderItems.status, from),
  ));
}

export function voidItems(tx: Tx, householdId: string, mealId: string) {
  return moveItems(tx, householdId, mealId, VOIDABLE_ITEM_STATUSES, 'void');
}

export function requireFuture(expectedAt: Date, now: Date) {
  if (expectedAt <= now) throw new AppError(422, ERROR_CODES.VALIDATION_FAILED, '开饭时间必须晚于现在');
}

export async function hasActiveMeals(tx: Tx, householdId: string, userId: string): Promise<boolean> {
  const [meal] = await tx.select({ id: meals.id }).from(meals).where(and(
    eq(meals.householdId, householdId), eq(meals.cookId, userId), inArray(meals.status, COOKING_STATUSES),
  )).limit(1);
  return meal !== undefined;
}
