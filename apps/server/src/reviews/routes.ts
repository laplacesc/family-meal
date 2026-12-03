import { randomUUID } from 'node:crypto';
import { ERROR_CODES, reviewBodySchema } from '@family-meal/shared';
import type { Review } from '@family-meal/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client';
import { isDuplicateKey } from '../db/errors';
import { dishes, meals, orderItems, reviews, users } from '../db/schema';
import { AppError } from '../errors';
import { notFound } from '../households/access';
import type { Access } from '../households/access';
import { requireCleanText } from '../households/moderation';
import type { ContentChecker } from '../providers/wechat';

/** msg_sec_check scene 2 (评论). */
const REVIEW_SCENE = 2;

export interface ReviewRouteDeps {
  db: Database;
  checker: Pick<ContentChecker, 'checkText'>;
  access: Access;
  now: () => Date;
}

const idParams = z.object({ id: z.uuid() });

/** Reviews with author nickname and the meal they were eaten at; `where` must constrain `reviews.householdId`. */
function selectReviews(db: Database, where: SQL | undefined) {
  return db
    .select({
      id: reviews.id,
      dishId: reviews.dishId,
      orderItemId: reviews.orderItemId,
      authorId: reviews.authorId,
      nickname: users.nickname,
      rating: reviews.rating,
      text: reviews.text,
      mealId: meals.id,
      mealDate: meals.date,
      mealSlot: meals.slot,
      createdAt: reviews.createdAt,
      updatedAt: reviews.updatedAt,
    })
    .from(reviews)
    .innerJoin(users, eq(users.id, reviews.authorId))
    .innerJoin(orderItems, and(eq(orderItems.householdId, reviews.householdId), eq(orderItems.id, reviews.orderItemId)))
    .innerJoin(meals, and(eq(meals.householdId, orderItems.householdId), eq(meals.id, orderItems.mealId)))
    .where(where)
    .$dynamic();
}

const toReview = (row: Awaited<ReturnType<typeof selectReviews>>[number]): Review => ({
  id: row.id,
  dishId: row.dishId,
  orderItemId: row.orderItemId,
  author: { id: row.authorId, nickname: row.nickname },
  rating: row.rating,
  text: row.text,
  meal: { id: row.mealId, date: row.mealDate, slot: row.mealSlot },
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export function registerReviewRoutes(app: FastifyInstance, { db, checker, access, now }: ReviewRouteDeps) {
  const guard = { preHandler: access.requireHousehold };

  const loadReview = async (householdId: string, reviewId: string) => {
    const [row] = await selectReviews(db, and(eq(reviews.householdId, householdId), eq(reviews.id, reviewId)));
    if (!row) throw notFound();
    return toReview(row);
  };

  /** The caller's own review in this household, or 404 for missing and 403 for someone else's. */
  const ownReview = async (householdId: string, reviewId: string, userId: string) => {
    const [row] = await db
      .select({ authorId: reviews.authorId })
      .from(reviews)
      .where(and(eq(reviews.householdId, householdId), eq(reviews.id, reviewId)));
    if (!row) throw notFound();
    if (row.authorId !== userId) throw new AppError(403, ERROR_CODES.FORBIDDEN, '只能修改自己的评价');
  };

  const cleanText = async (openid: string, text: string | undefined) => {
    const value = text ? text : null;
    if (value) await requireCleanText(checker, openid, REVIEW_SCENE, value);
    return value;
  };

  app.post('/order-items/:id/review', guard, async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const body = reviewBodySchema.parse(request.body);
    const { householdId } = request.household;
    const [item] = await db
      .select({ ordererId: orderItems.ordererId, status: orderItems.status, dishId: orderItems.dishId })
      .from(orderItems)
      .where(and(eq(orderItems.householdId, householdId), eq(orderItems.id, id)));
    if (!item) throw notFound();
    if (item.ordererId !== request.user.id) throw new AppError(403, ERROR_CODES.FORBIDDEN, '只能评价自己点的菜');
    if (item.status !== 'completed') throw new AppError(409, ERROR_CODES.CONFLICT, '开饭后才能评价');
    const text = await cleanText(request.user.openid, body.text);
    const at = now();
    const reviewId = randomUUID();
    try {
      await db.insert(reviews).values({
        id: reviewId, householdId, orderItemId: id, dishId: item.dishId, authorId: request.user.id,
        rating: body.rating, text, createdAt: at, updatedAt: at,
      });
    } catch (error) {
      if (isDuplicateKey(error, 'reviews_order_item_id_unique')) {
        throw new AppError(409, ERROR_CODES.CONFLICT, '已评价过，可编辑已有评价');
      }
      throw error;
    }
    return reply.code(201).send(await loadReview(householdId, reviewId));
  });

  app.put('/reviews/:id', guard, async (request): Promise<Review> => {
    const { id } = idParams.parse(request.params);
    const body = reviewBodySchema.parse(request.body);
    const { householdId } = request.household;
    await ownReview(householdId, id, request.user.id);
    const text = await cleanText(request.user.openid, body.text);
    await db
      .update(reviews)
      .set({ rating: body.rating, text, updatedAt: now() })
      .where(and(eq(reviews.householdId, householdId), eq(reviews.id, id), eq(reviews.authorId, request.user.id)));
    return loadReview(householdId, id);
  });

  app.delete('/reviews/:id', guard, async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const { householdId } = request.household;
    await ownReview(householdId, id, request.user.id);
    await db.delete(reviews).where(and(eq(reviews.householdId, householdId), eq(reviews.id, id), eq(reviews.authorId, request.user.id)));
    return reply.code(204).send();
  });

  app.get('/dishes/:id/reviews', guard, async request => {
    const { id } = idParams.parse(request.params);
    const { householdId } = request.household;
    const [dish] = await db
      .select({ id: dishes.id })
      .from(dishes)
      .where(and(eq(dishes.householdId, householdId), eq(dishes.id, id)));
    if (!dish) throw notFound();
    const rows = await selectReviews(db, and(eq(reviews.householdId, householdId), eq(reviews.dishId, id)))
      .orderBy(desc(reviews.createdAt), desc(reviews.id));
    return { reviews: rows.map(toReview) };
  });
}
