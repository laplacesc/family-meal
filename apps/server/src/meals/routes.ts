import { randomUUID } from 'node:crypto';
import {
  ERROR_CODES, HOME_LIST_LIMIT, HOME_REJECTED_WINDOW_DAYS, MEAL_DEFAULT_TIMES, addOrderItemBodySchema, cancelMealBodySchema,
  changeMealTimeBodySchema, claimMealBodySchema, initiateMealBodySchema, mealListQuerySchema, rejectOrderItemBodySchema,
} from '@family-meal/shared';
import type { HomeSummaryResponse, MealListResponse, MealStatus, MealView, PrepLine, PrepList } from '@family-meal/shared';
import { and, asc, count, countDistinct, desc, eq, gt, gte, inArray, isNotNull, lte, ne, notInArray } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isDuplicateKey } from '../db/errors';
import { flagNotifications } from '../scheduler/routes';
import { z } from 'zod';
import type { Database } from '../db/client';
import { users } from '../db/schema';
import { dishes, dishRevisions } from '../dishes/schema';
import { AppError } from '../errors';
import { notFound } from '../households/access';
import type { Access } from '../households/access';
import { lockOpenHousehold } from '../households/locking';
import type { Tx } from '../households/locking';
import { requireCleanText } from '../households/moderation';
import { after, decodeCursor, descendingKeys, encodeCursor } from '../pagination';
import type { SortKey } from '../pagination';
import type { ObjectStorage } from '../providers/cloud-storage';
import type { ContentChecker } from '../providers/wechat';
import { hasEnqueued } from '../notifications/outbox';
import { notifyMeal, ordererIds } from './notifications';
import {
  COOKING_STATUSES, DECIDABLE_ITEM_STATUSES, isActiveNow, isHistoryNow, itemKey, lockMealHousehold,
  mealConflict, mealItemsKey, mealKey, moveItems, readMealView, requireFuture, requireMealCook,
  selectItems, selectMeal, selectMealViews, viewMeal, voidItems,
} from './queries';
import type { MealRow } from './queries';
import { meals, orderItems } from './schema';
import { resolveMealTime } from './time';

export { hasActiveMeals } from './queries';

const MEAL_TEXT_SCENE = 4;
const CLOSED_SLOT_STATUSES: MealStatus[] = ['cancelled', 'expired'];
const EFFECTIVE_ITEMS = ['submitted', 'accepted'] as const;

function uuidParam(request: FastifyRequest, key: string): string {
  const result = z.uuid().safeParse((request.params as Record<string, unknown>)[key]);
  if (!result.success) throw notFound();
  return result.data.toLowerCase();
}

/** Applies `values` only while the meal still has the status the caller read; the conditional UPDATE is the concurrency guard. */
async function updateMeal(tx: Tx, meal: MealRow, values: Partial<MealRow>) {
  const [result] = await tx.update(meals).set(values).where(and(
    mealKey(meal.householdId, meal.id), eq(meals.status, meal.status),
  ));
  if (result.affectedRows === 0) throw mealConflict();
  return selectMeal(tx, meal.householdId, meal.id);
}

async function claim(tx: Tx, meal: MealRow, cookId: string, time: string | undefined, timezone: string, at: Date) {
  if (meal.status !== 'pending_claim' || meal.expectedAt <= at) throw mealConflict();
  const expectedAt = time === undefined ? meal.expectedAt : resolveMealTime(meal.date, time, timezone);
  requireFuture(expectedAt, at);
  const updated = await updateMeal(tx, meal, { status: 'open', cookId, expectedAt });
  await notifyMeal(tx, updated, 'meal_claimed', cookId, [meal.initiatorId]);
  return readMealView(tx, meal.householdId, meal.id, at);
}

async function expireMeal(tx: Tx, meal: MealRow) {
  const reason = '到开饭时间仍无人认领';
  const updated = await updateMeal(tx, meal, { status: 'expired' });
  await voidItems(tx, meal.householdId, meal.id);
  await notifyMeal(tx, updated, 'meal_cancelled', undefined,
    [meal.initiatorId, ...await ordererIds(tx, meal.householdId, meal.id)], { reason });
}

export async function expirePendingMeals(db: Database, at: Date): Promise<number> {
  const due = and(eq(meals.status, 'pending_claim'), lte(meals.expectedAt, at));
  const households = await db.selectDistinct({ id: meals.householdId }).from(meals).where(due);
  let expired = 0;
  for (const { id } of households) {
    expired += await db.transaction(async tx => {
      if (!await lockOpenHousehold(tx, id)) return 0;
      const pending = await tx.select().from(meals).where(and(eq(meals.householdId, id), due));
      for (const meal of pending) await expireMeal(tx, meal);
      return pending.length;
    });
  }
  return expired;
}

export function registerMealRoutes(app: FastifyInstance, { db, checker, storage, access, now = () => new Date() }: {
  db: Database;
  checker: Pick<ContentChecker, 'checkText'>;
  storage: Pick<ObjectStorage, 'signedGet'>;
  access: Access;
  now?: () => Date;
}) {
  const secured = { preHandler: access.requireHousehold };
  async function readItem(tx: Tx, meal: MealRow, id: string, includeCover: boolean) {
    const [item] = await selectItems(tx, meal.householdId, meal.id, {
      filter: eq(orderItems.id, id), storage: includeCover ? storage : undefined,
    });
    if (!item) throw notFound();
    return item;
  }

  const writeMeal = async <T>(request: FastifyRequest, cookRequired: boolean,
    run: (tx: Tx, meal: MealRow, timezone: string) => Promise<T>) => {
    const id = uuidParam(request, 'id');
    let enqueued = false;
    const result = await db.transaction(async tx => {
      const household = await lockMealHousehold(tx, request.household.householdId, request.user.id, cookRequired);
      const value = await run(tx, await selectMeal(tx, household.id, id), household.timezone);
      enqueued = hasEnqueued(tx);
      return value;
    });
    // Committed: whatever the transaction queued is sent once the response is out.
    if (enqueued) flagNotifications(request);
    return result;
  };
  const asCook = <T>(request: FastifyRequest, statuses: readonly MealStatus[],
    run: (tx: Tx, meal: MealRow, timezone: string) => Promise<T>) =>
    writeMeal(request, false, (tx, meal, timezone) => {
      requireMealCook(meal, request.user.id);
      if (!statuses.includes(meal.status)) throw mealConflict();
      return run(tx, meal, timezone);
    });

  for (const open of [false, true]) {
    app.post(open ? '/meals/open' : '/meals', secured, async (request, reply) => {
      const { date, slot, time } = initiateMealBodySchema.parse(request.body);
      const { id: userId } = request.user;
      const { householdId } = request.household;
      let enqueued = false;
      const result = await db.transaction(async tx => {
        const outcome = await initiateIn(tx);
        enqueued = hasEnqueued(tx);
        return outcome;
      });
      if (enqueued) flagNotifications(request);
      return reply.code(result.created ? 201 : 200).send(result.view);

      async function initiateIn(tx: Tx): Promise<{ created: boolean; view: MealView }> {
        const { timezone } = await lockMealHousehold(tx, householdId, userId, open);
        const at = now();
        const expectedAt = resolveMealTime(date, time ?? MEAL_DEFAULT_TIMES[slot], timezone);
        const key = and(eq(meals.householdId, householdId), eq(meals.date, date), eq(meals.slot, slot));
        const [overdue] = await tx.select().from(meals)
          .where(and(key, eq(meals.status, 'pending_claim'), lte(meals.expectedAt, at)));
        if (overdue && expectedAt > at) await expireMeal(tx, overdue);
        // A duplicate with no explicit time may refer to an existing meal later than the default.
        if (expectedAt <= at) {
          if (time !== undefined) requireFuture(expectedAt, at);
          const [existing] = await tx.select().from(meals).where(and(
            key, notInArray(meals.status, CLOSED_SLOT_STATUSES), gt(meals.expectedAt, at),
          ));
          if (existing) {
            const view = open && existing.status === 'pending_claim'
              ? await claim(tx, existing, userId, undefined, timezone, at)
              : await readMealView(tx, householdId, existing.id, at);
            return { created: false, view };
          }
          requireFuture(expectedAt, at);
        }
        const id = randomUUID();
        try {
          await tx.insert(meals).values({
            id, householdId, date, slot, expectedAt, initiatorId: userId,
            status: open ? 'open' : 'pending_claim', cookId: open ? userId : null,
          });
          return { created: true, view: await readMealView(tx, householdId, id, at) };
        } catch (error) {
          // Someone holds the slot already: merge onto that meal below. MySQL keeps the transaction alive after a duplicate key.
          if (!isDuplicateKey(error, 'meals_active_per_slot')) throw error;
        }
        const [existing] = await tx.select().from(meals).where(and(key, notInArray(meals.status, CLOSED_SLOT_STATUSES)));
        if (!existing) throw mealConflict();
        const view = open && existing.status === 'pending_claim'
          ? await claim(tx, existing, userId, time, timezone, at)
          : await readMealView(tx, householdId, existing.id, at);
        return { created: false, view };
      }
    });
  }

  /** Only history is paged: upcoming meals are few and all of them belong on the first page. */
  const historyKeys: SortKey[] = [[meals.expectedAt, 'datetime'], [meals.id, 'uuid']];
  app.get('/meals', secured, async request => {
    const { householdId } = request.household;
    const { cursor, limit } = mealListQuerySchema.parse(request.query);
    const at = now();
    // A pending meal past its time is history even before the tick has written `expired` (design D8).
    const upcoming = cursor
      ? []
      : await selectMealViews(db, householdId, at, isActiveNow(at), [asc(meals.expectedAt), asc(meals.id)]);
    const history = await selectMealViews(
      db,
      householdId,
      at,
      and(isHistoryNow(at), cursor ? after(historyKeys, decodeCursor(cursor, historyKeys)) : undefined),
      descendingKeys(historyKeys),
      limit + 1,
    );
    const page = history.slice(0, limit);
    const last = page.at(-1);
    const response: MealListResponse = {
      meals: [...upcoming, ...page],
      // `expectedAt` is an ISO instant; cursors carry MySQL's `YYYY-MM-DD HH:MM:SS.ffffff` text.
      nextCursor: history.length > limit && last
        ? encodeCursor([last.expectedAt.replace('T', ' ').replace('Z', '000'), last.id])
        : null,
    };
    return response;
  });

  /** Bounded per-caller highlights for the home screen; one snapshot, no history scan. */
  app.get('/meals/home', secured, async (request): Promise<HomeSummaryResponse> => {
    const { householdId } = request.household;
    const userId = request.user.id;
    const at = now();
    const since = new Date(at.getTime() - HOME_REJECTED_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const upcoming = [asc(meals.expectedAt), asc(meals.id)];
    const active = isActiveNow(at);
    return db.transaction(async tx => {
      const [first] = await selectMealViews(tx, householdId, at, active, upcoming, 1);
      const cooking = await selectMealViews(tx, householdId, at, and(active, eq(meals.cookId, userId)), upcoming, HOME_LIST_LIMIT);
      const [ordered] = first
        ? await tx.select({ value: countDistinct(orderItems.dishId) }).from(orderItems)
          .where(and(mealItemsKey(householdId, first.id), inArray(orderItems.status, EFFECTIVE_ITEMS)))
        : [];
      // Rejection is only possible while a meal is open; cancelling keeps it `rejected`, so drop those meals here.
      const rejected = await tx.select({
        id: orderItems.id, dishName: dishRevisions.name, rejectReason: orderItems.rejectReason, meal: meals, cookNickname: users.nickname,
      }).from(orderItems)
        .innerJoin(meals, and(eq(meals.householdId, orderItems.householdId), eq(meals.id, orderItems.mealId)))
        .innerJoin(dishes, and(eq(dishes.householdId, orderItems.householdId), eq(dishes.id, orderItems.dishId)))
        .innerJoin(dishRevisions, and(eq(dishRevisions.householdId, dishes.householdId), eq(dishRevisions.id, dishes.publishedRevisionId)))
        .leftJoin(users, eq(users.id, meals.cookId))
        .where(and(
          eq(meals.householdId, householdId), gte(meals.expectedAt, since), notInArray(meals.status, CLOSED_SLOT_STATUSES),
          eq(orderItems.ordererId, userId), eq(orderItems.status, 'rejected'),
        ))
        .orderBy(desc(meals.expectedAt), asc(orderItems.createdAt), asc(orderItems.id))
        .limit(HOME_LIST_LIMIT);
      const [listed] = await tx.select({ value: count() }).from(dishes).where(and(
        eq(dishes.householdId, householdId), eq(dishes.listing, 'listed'), isNotNull(dishes.publishedRevisionId),
      ));
      return {
        next: first ? { ...first, dishCount: ordered?.value ?? 0 } : null,
        cooking,
        rejected: rejected.map(row => ({
          id: row.id, dishName: row.dishName, rejectReason: row.rejectReason, meal: viewMeal(row.meal, row.cookNickname, at),
        })),
        listedDishCount: listed?.value ?? 0,
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  });

  app.get('/meals/:id', secured, async request => {
    const id = uuidParam(request, 'id');
    const { householdId } = request.household;
    return db.transaction(async tx => ({
      ...await readMealView(tx, householdId, id, now()),
      items: await selectItems(tx, householdId, id, { storage }),
    }), { isolationLevel: 'repeatable read', accessMode: 'read only' });
  });

  app.get('/meals/:id/prep', secured, async (request): Promise<PrepList> => {
    const id = uuidParam(request, 'id');
    const { householdId } = request.household;
    return db.transaction(async tx => {
      const meal = await readMealView(tx, householdId, id, now());
      if (meal.cookId !== request.user.id) {
        throw new AppError(403, ERROR_CODES.NOT_MEAL_COOK, '只有这顿饭的负责厨师可以操作');
      }
      const items = await selectItems(tx, householdId, id, { filter: inArray(orderItems.status, [...EFFECTIVE_ITEMS, 'completed']) });
      const byDish = new Map<string, PrepLine>();
      for (const { dishId, dishName, ordererId, ordererNickname, note } of items) {
        let line = byDish.get(dishId);
        if (!line) {
          line = { dishId, dishName, portions: 0, orders: [] };
          byDish.set(dishId, line);
        }
        line.portions++;
        line.orders.push({ ordererId, ordererNickname, note });
      }
      return { meal, lines: [...byDish.values()] };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  });

  app.post('/meals/:id/claim', secured, async request => {
    const { time } = claimMealBodySchema.parse(request.body ?? {});
    return writeMeal(request, true, (tx, meal, timezone) => claim(tx, meal, request.user.id, time, timezone, now()));
  });

  app.post('/meals/:id/withdraw', secured, request => writeMeal(request, false, async (tx, meal) => {
    if (meal.initiatorId !== request.user.id) throw new AppError(403, ERROR_CODES.FORBIDDEN, '只有发起人可以撤回餐次');
    if (meal.status !== 'pending_claim' || meal.expectedAt <= now()) throw mealConflict();
    const [other] = await tx.select({ id: orderItems.id }).from(orderItems).where(and(
      mealItemsKey(meal.householdId, meal.id), ne(orderItems.ordererId, request.user.id),
      inArray(orderItems.status, EFFECTIVE_ITEMS),
    )).limit(1);
    if (other) throw new AppError(409, ERROR_CODES.CONFLICT, '已有其他成员点单，只能撤回自己的订单项');
    await updateMeal(tx, meal, { status: 'cancelled', cancelReason: '发起人已撤回' });
    await voidItems(tx, meal.householdId, meal.id);
    return readMealView(tx, meal.householdId, meal.id, now());
  }));

  app.post('/meals/:id/items', secured, async (request, reply) => {
    const { dishId, note } = addOrderItemBodySchema.parse(request.body);
    if (note) await requireCleanText(checker, request.user.openid, MEAL_TEXT_SCENE, note);
    const item = await writeMeal(request, false, async (tx, meal) => {
      requireOrdering(meal, now());
      const [dish] = await tx.select({ listing: dishes.listing }).from(dishes).where(and(
        eq(dishes.householdId, meal.householdId), eq(dishes.id, dishId), isNotNull(dishes.publishedRevisionId),
      )).for('share');
      if (!dish) throw notFound();
      if (dish.listing === 'unlisted') throw new AppError(409, ERROR_CODES.CONFLICT, '该菜已下架');
      const id = randomUUID();
      await tx.insert(orderItems).values({
        id, householdId: meal.householdId, mealId: meal.id, dishId, ordererId: request.user.id, note,
      });
      return readItem(tx, meal, id, true);
    });
    return reply.code(201).send(item);
  });

  app.post('/meals/:id/items/:itemId/withdraw', secured, async request => {
    const itemId = uuidParam(request, 'itemId');
    return writeMeal(request, false, async (tx, meal) => {
      const item = await readItem(tx, meal, itemId, false);
      if (item.ordererId !== request.user.id) throw new AppError(403, ERROR_CODES.FORBIDDEN, '不能撤回他人的订单项');
      requireOrdering(meal, now());
      await decideItem(tx, meal, itemId, 'withdrawn', null);
      return readItem(tx, meal, itemId, true);
    });
  });

  for (const decision of ['accept', 'reject'] as const) {
    app.post(`/meals/:id/items/:itemId/${decision}`, secured, async request => {
      const itemId = uuidParam(request, 'itemId');
      const reason = decision === 'reject' ? rejectOrderItemBodySchema.parse(request.body).reason : null;
      if (reason) await requireCleanText(checker, request.user.openid, MEAL_TEXT_SCENE, reason);
      return asCook(request, ['open'], async (tx, meal) => {
        const before = await readItem(tx, meal, itemId, true);
        const status = decision === 'accept' ? 'accepted' : 'rejected';
        if (before.status === status && before.rejectReason === reason) return before;
        await decideItem(tx, meal, itemId, status, reason);
        if (reason) {
          await notifyMeal(tx, meal, 'order_rejected', request.user.id, [before.ordererId], { dishName: before.dishName, reason });
        }
        return readItem(tx, meal, itemId, true);
      });
    });
  }

  app.put('/meals/:id/time', secured, async request => {
    const { time } = changeMealTimeBodySchema.parse(request.body);
    return asCook(request, COOKING_STATUSES, async (tx, meal, timezone) => {
      const expectedAt = resolveMealTime(meal.date, time, timezone);
      requireFuture(expectedAt, now());
      if (expectedAt.getTime() !== meal.expectedAt.getTime()) {
        const updated = await updateMeal(tx, meal, { expectedAt });
        await notifyMeal(tx, updated, 'meal_time_changed', request.user.id, await ordererIds(tx, meal.householdId, meal.id));
      }
      return readMealView(tx, meal.householdId, meal.id, now());
    });
  });

  app.post('/meals/:id/lock', secured, request => asCook(request, ['open'], async (tx, meal) => {
    const pending = await selectItems(tx, meal.householdId, meal.id, { filter: eq(orderItems.status, 'submitted') });
    if (pending.length) {
      const pendingItems = pending.map(({ id, dishName, ordererId, ordererNickname }) => ({ id, dishName, ordererId, ordererNickname }));
      throw new AppError(409, ERROR_CODES.CONFLICT, '仍有未处理的订单项', { pendingItems });
    }
    await updateMeal(tx, meal, { status: 'locked' });
    return readMealView(tx, meal.householdId, meal.id, now());
  }));

  app.post('/meals/:id/unlock', secured, request => asCook(request, ['locked'], async (tx, meal) => {
    await updateMeal(tx, meal, { status: 'open' });
    return readMealView(tx, meal.householdId, meal.id, now());
  }));

  app.post('/meals/:id/serve', secured, request => asCook(request, ['locked'], async (tx, meal) => {
    const updated = await updateMeal(tx, meal, { status: 'served' });
    await moveItems(tx, meal.householdId, meal.id, ['accepted'], 'completed');
    await notifyMeal(tx, updated, 'meal_served', request.user.id, await ordererIds(tx, meal.householdId, meal.id));
    return readMealView(tx, meal.householdId, meal.id, now());
  }));

  app.post('/meals/:id/cancel', secured, async request => {
    const { reason } = cancelMealBodySchema.parse(request.body);
    await requireCleanText(checker, request.user.openid, MEAL_TEXT_SCENE, reason);
    return asCook(request, COOKING_STATUSES, async (tx, meal) => {
      const updated = await updateMeal(tx, meal, { status: 'cancelled', cancelReason: reason });
      await voidItems(tx, meal.householdId, meal.id);
      await notifyMeal(tx, updated, 'meal_cancelled', request.user.id,
        [meal.initiatorId, ...await ordererIds(tx, meal.householdId, meal.id)], { reason });
      return readMealView(tx, meal.householdId, meal.id, now());
    });
  });
}

function requireOrdering(meal: MealRow, at: Date) {
  if (meal.status === 'locked') throw new AppError(409, ERROR_CODES.MEAL_LOCKED, '餐次已截单');
  if (meal.status === 'open' || (meal.status === 'pending_claim' && meal.expectedAt > at)) return;
  throw mealConflict();
}

async function decideItem(tx: Tx, meal: MealRow, id: string, status: 'accepted' | 'rejected' | 'withdrawn', rejectReason: string | null) {
  // mysql2 connects with FOUND_ROWS, so affectedRows counts matched rows, even when the status is unchanged.
  const [result] = await tx.update(orderItems).set({ status, rejectReason }).where(and(
    itemKey(meal.householdId, meal.id, id), inArray(orderItems.status, DECIDABLE_ITEM_STATUSES),
  ));
  if (result.affectedRows === 0) throw mealConflict();
}
