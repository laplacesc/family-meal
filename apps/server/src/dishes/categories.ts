import { randomUUID } from 'node:crypto';
import {
  DISH_CATEGORIES_MAX,
  ERROR_CODES,
  dishCategoryBodySchema,
  dishCategoryDeleteQuerySchema,
  dishCategoryOrderBodySchema,
} from '@family-meal/shared';
import type { DishCategory, DishCategoryListResponse } from '@family-meal/shared';
import { and, asc, count, eq, ne } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client';
import { AppError } from '../errors';
import type { Access } from '../households/access';
import { notFound } from '../households/access';
import { lockOpenHousehold } from '../households/locking';
import type { Tx } from '../households/locking';
import { requireCleanText } from '../households/moderation';
import type { ContentChecker } from '../providers/wechat';
import { dishCategories, dishes } from './schema';

/** msg_sec_check scene 3 (论坛): category names are shown to the whole household, like dishes. */
const CATEGORY_SCENE = 3;

export interface DishCategoryRouteDeps {
  db: Database;
  checker: Pick<ContentChecker, 'checkText'>;
  access: Access;
}

const conflict = (message: string, details?: Record<string, unknown>) =>
  new AppError(409, ERROR_CODES.CONFLICT, message, details);

const categoryNotFound = () => new AppError(404, ERROR_CODES.NOT_FOUND, '分类不存在，请刷新后重试');

const categoryParam = (request: FastifyRequest) => {
  const parsed = z.uuid().safeParse((request.params as Record<string, unknown>).id);
  if (!parsed.success) throw categoryNotFound();
  return parsed.data.toLowerCase();
};

function requireCook(request: FastifyRequest) {
  if (!request.household.isCook) throw new AppError(403, ERROR_CODES.FORBIDDEN, '开启厨师身份后才能管理分类');
}

/**
 * The category row `categoryId` of `householdId`, share-locked so it cannot be deleted before `tx` commits;
 * 409 when it does not exist (deleted meanwhile, or another household's). Lock categories before dishes.
 */
export async function lockDishCategory(tx: Tx, householdId: string, categoryId: string) {
  const [row] = await tx.select({ id: dishCategories.id }).from(dishCategories)
    .where(and(eq(dishCategories.householdId, householdId), eq(dishCategories.id, categoryId.toLowerCase())))
    .for('share');
  if (!row) throw conflict('所选分类已不存在，请刷新分类后重新选择');
  return row.id;
}

/** 404 unless `categoryId` is a category of `householdId`. */
export async function requireDishCategory(db: Database, householdId: string, categoryId: string) {
  const [row] = await db.select({ id: dishCategories.id }).from(dishCategories)
    .where(and(eq(dishCategories.householdId, householdId), eq(dishCategories.id, categoryId.toLowerCase())));
  if (!row) throw categoryNotFound();
  return row.id;
}

/** Categories of one household (design D2): every member reads, cooks manage. */
export function registerDishCategoryRoutes(app: FastifyInstance, { db, checker, access }: DishCategoryRouteDeps) {
  async function listCategories(householdId: string, isCook: boolean): Promise<DishCategoryListResponse> {
    const rows = await db.select({ id: dishCategories.id, name: dishCategories.name, dishCount: count(dishes.id) })
      .from(dishCategories)
      .leftJoin(dishes, and(eq(dishes.householdId, dishCategories.householdId), eq(dishes.categoryId, dishCategories.id)))
      .where(eq(dishCategories.householdId, householdId))
      .groupBy(dishCategories.id)
      .orderBy(asc(dishCategories.sortOrder), asc(dishCategories.id));
    return { categories: rows.map(row => ({ id: row.id, name: row.name, dishCount: isCook ? row.dishCount : null })) };
  }

  /** Parses and checks a category name; runs before any transaction, like dish text. */
  async function cleanName(request: FastifyRequest) {
    const { name } = dishCategoryBodySchema.parse(request.body);
    try {
      await requireCleanText(checker, request.user.openid, CATEGORY_SCENE, name);
    } catch (error) {
      if (error instanceof AppError && error.code === ERROR_CODES.CONTENT_REJECTED) {
        throw new AppError(422, ERROR_CODES.CONTENT_REJECTED, '分类名称未通过检测，请修改后重试');
      }
      throw error;
    }
    return name;
  }

  /** Serializes every category change of the household behind its row lock. */
  async function lockHousehold(tx: Tx, householdId: string) {
    if (!await lockOpenHousehold(tx, householdId)) throw notFound();
  }

  async function requireUniqueName(tx: Tx, householdId: string, name: string, exceptId?: string) {
    const [taken] = await tx.select({ id: dishCategories.id }).from(dishCategories)
      .where(and(
        eq(dishCategories.householdId, householdId),
        eq(dishCategories.name, name),
        exceptId ? ne(dishCategories.id, exceptId) : undefined,
      ));
    if (taken) throw conflict('分类名称已存在');
  }

  async function countDishes(tx: Tx, householdId: string, categoryId: string) {
    const [row] = await tx.select({ n: count() }).from(dishes)
      .where(and(eq(dishes.householdId, householdId), eq(dishes.categoryId, categoryId)));
    return row!.n;
  }

  app.get('/dish-categories', { preHandler: access.requireHousehold }, request =>
    listCategories(request.household.householdId, request.household.isCook));

  app.post('/dish-categories', { preHandler: access.requireHousehold }, async (request, reply) => {
    requireCook(request);
    const { householdId } = request.household;
    const name = await cleanName(request);
    const created: DishCategory = await db.transaction(async tx => {
      await lockHousehold(tx, householdId);
      await requireUniqueName(tx, householdId, name);
      const existing = await tx.select({ sortOrder: dishCategories.sortOrder }).from(dishCategories)
        .where(eq(dishCategories.householdId, householdId));
      if (existing.length >= DISH_CATEGORIES_MAX) throw conflict(`最多 ${DISH_CATEGORIES_MAX} 个分类`);
      const sortOrder = Math.max(-1, ...existing.map(row => row.sortOrder)) + 1;
      const id = randomUUID();
      await tx.insert(dishCategories).values({ id, householdId, name, sortOrder });
      return { id, name, dishCount: 0 };
    });
    return reply.code(201).send(created);
  });

  // Registered before `/:id` only for readability: find-my-way always prefers the static segment.
  app.put('/dish-categories/order', { preHandler: access.requireHousehold }, async request => {
    requireCook(request);
    const { householdId } = request.household;
    const ids = dishCategoryOrderBodySchema.parse(request.body).categoryIds.map(id => id.toLowerCase());
    if (new Set(ids).size !== ids.length) {
      throw new AppError(422, ERROR_CODES.VALIDATION_FAILED, '分类不能重复');
    }
    await db.transaction(async tx => {
      await lockHousehold(tx, householdId);
      const current = await tx.select({ id: dishCategories.id }).from(dishCategories)
        .where(eq(dishCategories.householdId, householdId));
      const known = new Set(current.map(row => row.id));
      if (current.length !== ids.length || ids.some(id => !known.has(id))) {
        throw conflict('分类已有变化，请刷新后重新排序');
      }
      for (const [sortOrder, id] of ids.entries()) {
        await tx.update(dishCategories).set({ sortOrder })
          .where(and(eq(dishCategories.householdId, householdId), eq(dishCategories.id, id)));
      }
    });
    return listCategories(householdId, true);
  });

  app.put('/dish-categories/:id', { preHandler: access.requireHousehold }, async request => {
    requireCook(request);
    const { householdId } = request.household;
    const id = categoryParam(request);
    const name = await cleanName(request);
    const renamed: DishCategory = await db.transaction(async tx => {
      await lockHousehold(tx, householdId);
      await requireUniqueName(tx, householdId, name, id);
      // FOUND_ROWS: a rename to the same name still counts as matched.
      const [result] = await tx.update(dishCategories).set({ name })
        .where(and(eq(dishCategories.householdId, householdId), eq(dishCategories.id, id)));
      if (result.affectedRows === 0) throw categoryNotFound();
      return { id, name, dishCount: await countDishes(tx, householdId, id) };
    });
    return renamed;
  });

  /** Detaches the category's dishes (they become uncategorized) and deletes it; dishes, orders and reviews stay. */
  app.delete('/dish-categories/:id', { preHandler: access.requireHousehold }, async (request, reply) => {
    requireCook(request);
    const { householdId } = request.household;
    const id = categoryParam(request);
    const { expectedDishCount } = dishCategoryDeleteQuerySchema.parse(request.query);
    await db.transaction(async tx => {
      await lockHousehold(tx, householdId);
      // Category before dishes, the order saving a dish takes them in.
      const [row] = await tx.select({ id: dishCategories.id }).from(dishCategories)
        .where(and(eq(dishCategories.householdId, householdId), eq(dishCategories.id, id)))
        .for('update');
      if (!row) throw categoryNotFound();
      const dishCount = await countDishes(tx, householdId, id);
      if (dishCount !== expectedDishCount) {
        throw conflict(`分类下的菜品数已变为 ${dishCount} 道，请重新确认`, { dishCount });
      }
      await tx.update(dishes).set({ categoryId: null })
        .where(and(eq(dishes.householdId, householdId), eq(dishes.categoryId, id)));
      await tx.delete(dishCategories).where(eq(dishCategories.id, id));
    });
    return reply.code(204).send();
  });
}
