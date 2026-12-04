import { randomUUID } from 'node:crypto';
import {
  DISH_MAX_IMAGES,
  ERROR_CODES,
  UNCATEGORIZED,
  createUploadBodySchema,
  dishBodySchema,
  dishListQuerySchema,
  dishListingBodySchema,
} from '@family-meal/shared';
import type {
  DishContent,
  DishDetail,
  DishImage,
  DishListResponse,
  DishRevisionStatus,
  DishStatus,
  DishSummary,
  UploadStatus,
  UploadTicket,
} from '@family-meal/shared';
import { and, eq, inArray, isNotNull, isNull, max, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/mysql-core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client';
import { reviews } from '../db/schema';
import { AppError } from '../errors';
import type { Access } from '../households/access';
import { notFound } from '../households/access';
import type { Tx } from '../households/locking';
import { requireCleanText } from '../households/moderation';
import { after, decodeCursor, descendingKeys, encodeCursor, keyText } from '../pagination';
import type { SortKey } from '../pagination';
import { MAX_UPLOAD_BYTES } from '../providers/cloud-storage';
import type { ObjectStorage } from '../providers/cloud-storage';
import type { ContentChecker } from '../providers/wechat';
import { dishLastOrderedAt, dishRatings } from '../reviews/aggregates';
import { lockDishCategory, registerDishCategoryRoutes, requireDishCategory } from './categories';
import { deriveRevisionStatus, imageVisibleUrl, submitImageCheck } from './images';
import type { ImageRow } from './images';
import { orderItems } from '../meals/schema';
import { dishCategories, dishRevisionImages, dishRevisions, dishes, images } from './schema';

/** msg_sec_check / media_check_async scene 3 (论坛): dishes are posts shared with the household. */
const DISH_SCENE = 3;

export interface DishRouteDeps {
  db: Database;
  storage: ObjectStorage;
  checker: Pick<ContentChecker, 'checkText' | 'submitImage'>;
  /** The instance returned by registerHouseholdRoutes. */
  access: Access;
  now?: () => Date;
}

type DishRow = typeof dishes.$inferSelect;
type RevisionRow = typeof dishRevisions.$inferSelect;

/** Members see 已上架 only; 审核中 / 被拦截 exist only before the first approval (design D5). */
export function deriveDishStatus(
  listing: DishRow['listing'],
  publishedRevisionId: string | null,
  latestStatus: DishRevisionStatus,
): DishStatus {
  if (listing === 'unlisted') return 'unlisted';
  if (publishedRevisionId) return 'listed';
  return latestStatus === 'blocked' ? 'blocked' : 'pending';
}

const uuidParam = (request: FastifyRequest, name: string) => {
  const parsed = z.uuid().safeParse((request.params as Record<string, unknown>)[name]);
  if (!parsed.success) throw notFound();
  return parsed.data.toLowerCase();
};

const invalid = (message: string) => new AppError(422, ERROR_CODES.VALIDATION_FAILED, message);

function requireCook(request: FastifyRequest) {
  if (!request.household.isCook) throw new AppError(403, ERROR_CODES.FORBIDDEN, '开启厨师身份后才能发布或编辑菜品');
}

export function registerDishRoutes(app: FastifyInstance, deps: DishRouteDeps) {
  const { db, storage, checker, access, now = () => new Date() } = deps;
  registerDishCategoryRoutes(app, { db, checker, access });

  const uploadStatus = (image: ImageRow): UploadStatus => ({
    imageId: image.id,
    status: image.checkStatus,
    url: imageVisibleUrl(storage, image, image.ownerId),
  });

  app.post('/uploads', { preHandler: access.requireUser }, async (request, reply) => {
    const { purpose } = createUploadBodySchema.parse(request.body);
    const id = randomUUID();
    let householdId: string | null = null;
    let objectKey = `users/${request.user.id}/avatars/${id}`;
    if (purpose === 'dish') {
      await access.requireHousehold(request);
      requireCook(request);
      householdId = request.household.householdId;
      objectKey = `households/${householdId}/dishes/${id}`;
    }
    await db.insert(images).values({ id, householdId, ownerId: request.user.id, purpose, objectKey, createdAt: now() });
    const ticket: UploadTicket = { imageId: id, cloudPath: objectKey };
    return reply.code(201).send(ticket);
  });

  /** Idempotent: only the first call checks the uploaded object and submits it to media_check_async. */
  app.post('/uploads/:id/complete', { preHandler: access.requireUser }, async request => {
    const id = uuidParam(request, 'id');
    const [owned] = await db.select().from(images)
      .where(and(eq(images.id, id), eq(images.ownerId, request.user.id)));
    if (!owned) throw notFound();
    if (owned.checkStatus === 'uploading') {
      // The client uploads straight to storage, so the object is the only evidence the bytes exist.
      const head = await storage.headObject(owned.objectKey);
      // Cloud storage reports `application/octet-stream` for the extensionless keys we mint, so the
      // content type is not evidence; `media_check_async` rejects non-images after completion.
      const rejected = head === null
        ? '图片尚未上传'
        : head.contentLength > MAX_UPLOAD_BYTES ? '图片超过 5 MB' : null;
      if (rejected !== null) {
        await db.delete(images).where(eq(images.id, id));
        throw invalid(rejected);
      }
    }
    const image = await db.transaction(async tx => {
      const [row] = await tx.select().from(images)
        .where(and(eq(images.id, id), eq(images.ownerId, request.user.id)))
        .for('update');
      if (!row) throw notFound();
      if (row.checkStatus !== 'uploading') return row;
      return { ...row, ...await submitImageCheck(tx, { storage, checker }, row, request.user.openid, now()) };
    });
    return uploadStatus(image);
  });

  app.get('/uploads/:id', { preHandler: access.requireUser }, async request => {
    const id = uuidParam(request, 'id');
    const [image] = await db.select().from(images).where(and(eq(images.id, id), eq(images.ownerId, request.user.id)));
    if (!image) throw notFound();
    return uploadStatus(image);
  });

  /** Gallery images and step images of the given revisions, ready for `viewerId`. */
  async function loadContents(householdId: string, revisions: RevisionRow[], viewerId: string) {
    const rows = revisions.length === 0 ? [] : await db
      .select({ revisionId: dishRevisionImages.revisionId, position: dishRevisionImages.position, image: images })
      .from(dishRevisionImages)
      .innerJoin(images, eq(images.id, dishRevisionImages.imageId))
      .where(and(
        eq(dishRevisionImages.householdId, householdId),
        inArray(dishRevisionImages.revisionId, revisions.map(revision => revision.id)),
      ));
    const contents = new Map<string, DishContent>();
    for (const revision of revisions) {
      const own = rows.filter(row => row.revisionId === revision.id);
      const byId = new Map(own.map(row => [row.image.id, toDishImage(row.image, viewerId)]));
      contents.set(revision.id, {
        revisionId: revision.id,
        status: revision.status,
        name: revision.name,
        description: revision.description,
        images: own.filter(row => row.position !== null)
          .sort((a, b) => a.position! - b.position!)
          .map(row => byId.get(row.image.id)!),
        ingredients: revision.ingredients,
        steps: revision.steps.map(step => ({ text: step.text, image: step.imageId ? byId.get(step.imageId)! : null })),
      });
    }
    return contents;
  }

  const toDishImage = (image: ImageRow, viewerId: string): DishImage => ({
    id: image.id,
    status: image.checkStatus as DishImage['status'],
    url: imageVisibleUrl(storage, image, viewerId),
  });

  const published = alias(dishRevisions, 'published');
  const latest = alias(dishRevisions, 'latest');
  /** `{ id, name }` of the dish's category, null when uncategorized (select alongside a left join of dishCategories). */
  const categoryRef = { id: dishCategories.id, name: dishCategories.name };

  /** The dish as `request`'s member sees it; 404 when it is not visible to them. */
  async function loadDetail(request: FastifyRequest, dishId: string): Promise<DishDetail> {
    const { householdId, isCook } = request.household;
    const [row] = await db.select({ dish: dishes, published, latest, category: categoryRef }).from(dishes)
      .leftJoin(published, eq(published.id, dishes.publishedRevisionId))
      .innerJoin(latest, eq(latest.id, dishes.latestRevisionId))
      .leftJoin(dishCategories, eq(dishCategories.id, dishes.categoryId))
      .where(and(eq(dishes.householdId, householdId), eq(dishes.id, dishId)));
    if (!row || (!isCook && !row.published)) throw notFound();
    const draft = isCook && row.latest.id !== row.published?.id ? row.latest : null;
    const [contents, ratings, lastOrdered] = await Promise.all([
      loadContents(householdId, [row.published, draft].filter(r => r !== null), request.user.id),
      dishRatings(db, householdId, [dishId]),
      dishLastOrderedAt(db, householdId, [dishId]),
    ]);
    return {
      id: row.dish.id,
      status: deriveDishStatus(row.dish.listing, row.dish.publishedRevisionId, row.latest.status),
      authorId: row.dish.authorId,
      published: row.published ? contents.get(row.published.id)! : null,
      draft: draft ? contents.get(draft.id)! : null,
      rating: ratings.get(dishId) ?? null,
      lastOrderedAt: lastOrdered.get(dishId) ?? null,
      category: row.category,
    };
  }

  app.get('/dishes', { preHandler: access.requireHousehold }, async request => {
    const { householdId, isCook } = request.household;
    const { q, sort, categoryId, cursor, limit } = dishListQuerySchema.parse(request.query);
    const categoryFilter = categoryId === undefined
      ? undefined
      : categoryId === UNCATEGORIZED
        ? isNull(dishes.categoryId)
        : eq(dishes.categoryId, await requireDishCategory(db, householdId, categoryId));
    const name = isCook ? sql<string>`coalesce(${published.name}, ${latest.name})` : published.name;
    const ratingStats = db.select({
      dishId: reviews.dishId,
      average: sql<string>`round(avg(${reviews.rating}), 1)`.as('average'),
      count: sql<number>`cast(count(*) as signed)`.mapWith(Number).as('count'),
    }).from(reviews).where(eq(reviews.householdId, householdId)).groupBy(reviews.dishId).as('rating_stats');
    const orderStats = db.select({ dishId: orderItems.dishId, last: max(orderItems.createdAt).as('last_ordered_at') })
      .from(orderItems).where(eq(orderItems.householdId, householdId)).groupBy(orderItems.dishId).as('order_stats');
    // Unrated / never-ordered dishes sort after every other one; newest breaks ties.
    const newest: SortKey[] = [[dishes.createdAt, 'datetime'], [dishes.id, 'uuid']];
    const sortKeys: Record<typeof sort, SortKey[]> = {
      newest,
      rating: [[sql`coalesce(${ratingStats.average}, -1)`, 'numeric'], [sql`coalesce(${ratingStats.count}, 0)`, 'int'], ...newest],
      // Earlier than any real order time, so never-ordered dishes sort last.
      recentlyOrdered: [[sql`coalesce(${orderStats.last}, timestamp('1000-01-01 00:00:00'))`, 'datetime'], ...newest],
    };
    const keys = sortKeys[sort];
    const rows = await db.select({ dish: dishes, published, latest, category: categoryRef, keys: keyText(keys) })
      .from(dishes)
      .leftJoin(published, eq(published.id, dishes.publishedRevisionId))
      .innerJoin(latest, eq(latest.id, dishes.latestRevisionId))
      .leftJoin(ratingStats, eq(ratingStats.dishId, dishes.id))
      .leftJoin(orderStats, eq(orderStats.dishId, dishes.id))
      .leftJoin(dishCategories, eq(dishCategories.id, dishes.categoryId))
      .where(and(
        eq(dishes.householdId, householdId),
        isCook ? undefined : and(eq(dishes.listing, 'listed'), isNotNull(dishes.publishedRevisionId)),
        // Case-insensitive like PostgreSQL's ILIKE: the columns compare byte for byte (utf8mb4_bin).
        q ? sql`lower(${name}) like lower(${`%${q.replace(/[\\%_]/g, '\\$&')}%`})` : undefined,
        categoryFilter,
        cursor ? after(keys, decodeCursor(cursor, keys)) : undefined,
      ))
      .orderBy(...descendingKeys(keys))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const shown = pageRows.map(row => row.published ?? row.latest);
    const covers = shown.length === 0 ? [] : await db.select({ revisionId: dishRevisionImages.revisionId, image: images })
      .from(dishRevisionImages)
      .innerJoin(images, eq(images.id, dishRevisionImages.imageId))
      .where(and(
        eq(dishRevisionImages.householdId, householdId),
        inArray(dishRevisionImages.revisionId, shown.map(revision => revision.id)),
        eq(dishRevisionImages.position, 0),
      ));
    const coverOf = new Map(covers.map(cover => [cover.revisionId, toDishImage(cover.image, request.user.id)]));
    const dishIds = pageRows.map(row => row.dish.id);
    const [ratings, lastOrdered] = await Promise.all([
      dishRatings(db, householdId, dishIds),
      dishLastOrderedAt(db, householdId, dishIds),
    ]);
    const summaries: DishSummary[] = pageRows.map((row, index) => ({
      id: row.dish.id,
      status: deriveDishStatus(row.dish.listing, row.dish.publishedRevisionId, row.latest.status),
      name: shown[index]!.name,
      cover: coverOf.get(shown[index]!.id) ?? null,
      rating: ratings.get(row.dish.id) ?? null,
      lastOrderedAt: lastOrdered.get(row.dish.id) ?? null,
      revisionStatus: isCook && row.latest.id !== row.published?.id
        ? row.latest.status as Exclude<DishRevisionStatus, 'approved'>
        : null,
      category: row.category,
    }));
    const response: DishListResponse = {
      dishes: summaries,
      nextCursor: hasMore ? encodeCursor(pageRows.at(-1)!.keys) : null,
    };
    return response;
  });

  app.get('/dishes/:id', { preHandler: access.requireHousehold }, request => loadDetail(request, uuidParam(request, 'id')));

  /** Checks the text synchronously, then stores a new revision; `dishId` null creates the dish. */
  async function saveRevision(request: FastifyRequest, dishId: string | null): Promise<string> {
    requireCook(request);
    const { householdId } = request.household;
    const body = dishBodySchema.parse(request.body);
    if (body.imageIds.length > DISH_MAX_IMAGES) throw invalid(`每道菜最多 ${DISH_MAX_IMAGES} 张图片`);
    if (new Set(body.imageIds).size !== body.imageIds.length) throw invalid('同一张图片不能重复添加');
    const texts: [string, string][] = [
      ['菜名', body.name],
      ['描述', body.description],
      ['用料', body.ingredients.map(item => [item.name, item.quantity, item.unit].filter(Boolean).join(' ')).join('\n')],
      ['步骤', body.steps.map(step => step.text).join('\n')],
    ];
    for (const [label, text] of texts) {
      if (text === '') continue;
      try {
        await requireCleanText(checker, request.user.openid, DISH_SCENE, text);
      } catch (error) {
        if (error instanceof AppError && error.code === ERROR_CODES.CONTENT_REJECTED) {
          throw new AppError(422, ERROR_CODES.CONTENT_REJECTED, `${label}未通过检测，请修改后重试`);
        }
        throw error;
      }
    }
    // Image ids are compared lower-case everywhere; store them that way so reads find them.
    const steps = body.steps.map(step => step.imageId ? { ...step, imageId: step.imageId.toLowerCase() } : step);
    const stepImageIds = steps.flatMap(step => step.imageId ? [step.imageId] : []);
    const gallery = body.imageIds.map(id => id.toLowerCase());
    const allIds = [...new Set([...gallery, ...stepImageIds])];

    return db.transaction(async tx => {
      // Image rows first, then the category, then the dish row: the order applyImageVerdict and category deletion lock them in.
      const used = await lockUsableImages(tx, householdId, allIds);
      const categoryId = typeof body.categoryId === 'string'
        ? await lockDishCategory(tx, householdId, body.categoryId)
        : body.categoryId;
      let id = dishId;
      if (id === null) {
        id = randomUUID();
        await tx.insert(dishes)
          .values({ id, householdId, authorId: request.user.id, categoryId: categoryId ?? null, createdAt: now() });
      } else {
        const [dish] = await tx.select({ id: dishes.id }).from(dishes)
          .where(and(eq(dishes.householdId, householdId), eq(dishes.id, id)))
          .for('update');
        if (!dish) throw notFound();
        // Omitted (older clients) keeps the current category; it is not part of the revision and applies at once.
        if (categoryId !== undefined) await tx.update(dishes).set({ categoryId }).where(eq(dishes.id, id));
      }
      const status = deriveRevisionStatus(used.map(image => image.checkStatus));
      const revisionId = randomUUID();
      await tx.insert(dishRevisions).values({
        id: revisionId,
        householdId,
        dishId: id,
        name: body.name,
        description: body.description,
        ingredients: body.ingredients,
        steps,
        status,
        createdAt: now(),
      });
      if (allIds.length > 0) {
        await tx.insert(dishRevisionImages).values(allIds.map(imageId => {
          const position = gallery.indexOf(imageId);
          return { householdId, revisionId, imageId, position: position === -1 ? null : position };
        }));
      }
      await tx.update(dishes)
        .set(status === 'approved' ? { latestRevisionId: revisionId, publishedRevisionId: revisionId } : { latestRevisionId: revisionId })
        .where(eq(dishes.id, id));
      return id;
    });
  }

  async function lockUsableImages(tx: Tx, householdId: string, ids: string[]) {
    if (ids.length === 0) return [];
    const rows = await tx.select({ id: images.id, checkStatus: images.checkStatus }).from(images)
      .where(and(eq(images.householdId, householdId), eq(images.purpose, 'dish'), inArray(images.id, ids)))
      .orderBy(images.id)
      .for('share');
    if (rows.length !== ids.length) throw invalid('图片不存在，请重新上传');
    if (rows.some(row => row.checkStatus === 'uploading')) throw invalid('图片尚未上传完成');
    if (rows.some(row => row.checkStatus === 'blocked')) throw invalid('有图片未通过检测，请更换后重试');
    return rows;
  }

  app.post('/dishes', { preHandler: access.requireHousehold }, async (request, reply) => {
    const id = await saveRevision(request, null);
    return reply.code(201).send(await loadDetail(request, id));
  });

  /** Edits keep members on the published revision until the new one is approved. */
  app.put('/dishes/:id', { preHandler: access.requireHousehold }, async request => {
    const id = await saveRevision(request, uuidParam(request, 'id'));
    return loadDetail(request, id);
  });

  app.put('/dishes/:id/listing', { preHandler: access.requireHousehold }, async request => {
    const id = uuidParam(request, 'id');
    requireCook(request);
    const { listing } = dishListingBodySchema.parse(request.body);
    const [result] = await db.update(dishes).set({ listing })
      .where(and(eq(dishes.householdId, request.household.householdId), eq(dishes.id, id)));
    if (result.affectedRows === 0) throw notFound();
    return loadDetail(request, id);
  });
}
