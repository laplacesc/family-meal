import type { ImageCheckStatus } from '@family-meal/shared';
import { and, eq, inArray, lte, notExists, sql } from 'drizzle-orm';
import type { Database } from '../db/client';
import { users } from '../db/schema';
import type { Tx } from '../households/locking';
import type { ObjectStorage } from '../providers/cloud-storage';
import type { ContentChecker } from '../providers/wechat';
import { dishes, dishRevisionImages, dishRevisions, images } from './schema';

export const IMAGE_RECHECK_MS = 30 * 60 * 1000;
/** Uploads nothing references after this long are deleted, row and object. */
export const UNUSED_IMAGE_TTL_MS = 24 * 60 * 60 * 1000;
const UNUSED_IMAGE_BATCH_SIZE = 100;
export type ImageRow = typeof images.$inferSelect;

export function imageVisibleUrl(
  storage: Pick<ObjectStorage, 'signedGet'>,
  image: Pick<ImageRow, 'ownerId' | 'checkStatus' | 'objectKey'>,
  viewerId: string,
): string | null {
  return image.checkStatus === 'pass' || (image.checkStatus !== 'uploading' && image.ownerId === viewerId)
    ? storage.signedGet(image.objectKey)
    : null;
}

export function deriveRevisionStatus(statuses: readonly ImageCheckStatus[]) {
  if (statuses.includes('blocked')) return 'blocked';
  return statuses.every(status => status === 'pass') ? 'approved' : 'pending';
}

interface ImageModerationDeps {
  db: Database;
  storage: Pick<ObjectStorage, 'signedGet'>;
  checker: Pick<ContentChecker, 'submitImage'>;
}

/** Caller holds the image row lock across submission, so completion and rechecks cannot submit it twice. */
export async function submitImageCheck(
  tx: Tx,
  { storage, checker }: Omit<ImageModerationDeps, 'db'>,
  image: ImageRow,
  openid: string,
  submittedAt: Date,
): Promise<Pick<ImageRow, 'checkStatus' | 'traceId'>> {
  const url = storage.signedGet(image.objectKey);
  let traceId = image.traceId;
  try {
    traceId = await checker.submitImage(openid, url, image.purpose === 'avatar' ? 1 : 3);
  } catch {
    // Still checking; keep any existing attempt matchable and schedule another in 30 minutes.
  }
  const update = { checkStatus: 'checking', traceId } as const;
  await tx.update(images).set({ ...update, submittedAt }).where(eq(images.id, image.id));
  return update;
}

/** Retries incomplete checks. Use from the scheduler; stale trace IDs stop matching after a successful resubmission. */
export async function recheckPendingImages(deps: ImageModerationDeps, now = new Date()): Promise<number> {
  const { db } = deps;
  const due = and(eq(images.checkStatus, 'checking'), lte(images.submittedAt, new Date(now.getTime() - IMAGE_RECHECK_MS)));
  const candidates = await db.select({ id: images.id }).from(images).where(due);
  let submitted = 0;
  for (const { id } of candidates) {
    submitted += await db.transaction(async tx => {
      // Locks the image row only; MySQL's FOR UPDATE has no OF, and the owner row must stay free for profile edits.
      const [image] = await tx.select().from(images).where(and(eq(images.id, id), due)).for('update', { skipLocked: true });
      if (!image) return 0;
      const [owner] = await tx.select({ openid: users.openid }).from(users).where(eq(users.id, image.ownerId));
      const result = await submitImageCheck(tx, deps, image, owner!.openid, now);
      return Number(result.traceId !== image.traceId);
    });
  }
  return submitted;
}

/** Applies a definitive verdict exactly once, recomputing each referencing revision under its dish lock. */
export async function applyImageVerdict(db: Database, traceId: string, checkStatus: 'pass' | 'blocked') {
  await db.transaction(async tx => {
    // Locking the still-checking row first makes concurrent callbacks for one trace apply it exactly once.
    const [image] = await tx.select({ id: images.id, householdId: images.householdId }).from(images)
      .where(and(eq(images.traceId, traceId), eq(images.checkStatus, 'checking')))
      .for('update');
    if (!image) return;
    await tx.update(images).set({ checkStatus }).where(eq(images.id, image.id));
    if (!image.householdId) return;
    const householdId = image.householdId;
    const affected = await tx.select({ id: dishRevisions.id, dishId: dishRevisions.dishId })
      .from(dishRevisionImages).innerJoin(dishRevisions, eq(dishRevisions.id, dishRevisionImages.revisionId))
      .where(and(eq(dishRevisionImages.imageId, image.id), eq(dishRevisionImages.householdId, householdId)));
    if (affected.length === 0) return;
    // Every edit and verdict takes the dish lock after locking the involved image rows. Serialize
    // concurrent verdicts (including a shared image used in several dishes) in the same lock order.
    const rows = await tx.select({ id: dishes.id, latestRevisionId: dishes.latestRevisionId })
      .from(dishes).where(and(eq(dishes.householdId, householdId), inArray(dishes.id, affected.map(r => r.dishId))))
      .orderBy(dishes.id).for('update');
    const latestByDish = new Map(rows.map(dish => [dish.id, dish.latestRevisionId]));
    const statusesByRevision = new Map<string, ImageCheckStatus[]>();
    const checks = await tx.select({ revisionId: dishRevisionImages.revisionId, status: images.checkStatus })
      .from(dishRevisionImages).innerJoin(images, eq(images.id, dishRevisionImages.imageId))
      .where(and(eq(dishRevisionImages.householdId, householdId), inArray(dishRevisionImages.revisionId, affected.map(r => r.id))));
    for (const { revisionId, status } of checks) {
      const statuses = statusesByRevision.get(revisionId);
      if (statuses) statuses.push(status);
      else statusesByRevision.set(revisionId, [status]);
    }
    for (const rev of affected) {
      const status = deriveRevisionStatus(statusesByRevision.get(rev.id)!);
      await tx.update(dishRevisions).set({ status }).where(eq(dishRevisions.id, rev.id));
      if (status === 'approved' && latestByDish.get(rev.dishId) === rev.id) {
        await tx.update(dishes).set({ publishedRevisionId: rev.id }).where(eq(dishes.id, rev.dishId));
      }
    }
  });
}

/**
 * Scheduler job: deletes images older than a day that no revision or avatar references. The row stays
 * locked while the object is deleted, and revision saves and avatar changes share-lock the rows they
 * reference, so an image cannot gain a reference mid-delete. A failed object delete keeps the row for
 * the next run; an object already gone counts as deleted.
 */
export async function deleteUnusedImages(
  { db, storage }: { db: Database; storage: Pick<ObjectStorage, 'delete'> },
  now = new Date(),
): Promise<number> {
  const unused = and(
    lte(images.createdAt, new Date(now.getTime() - UNUSED_IMAGE_TTL_MS)),
    notExists(db.select({ one: sql`1` }).from(dishRevisionImages).where(eq(dishRevisionImages.imageId, images.id))),
    notExists(db.select({ one: sql`1` }).from(users).where(eq(users.avatarImageId, images.id))),
  );
  const candidates = await db.select({ id: images.id }).from(images).where(unused).limit(UNUSED_IMAGE_BATCH_SIZE);
  let deleted = 0;
  for (const { id } of candidates) {
    try {
      deleted += await db.transaction(async tx => {
        const [image] = await tx.select({ objectKey: images.objectKey }).from(images)
          .where(and(eq(images.id, id), unused))
          .for('update', { skipLocked: true });
        if (!image) return 0;
        await storage.delete(image.objectKey);
        await tx.delete(images).where(eq(images.id, id));
        return 1;
      });
    } catch {
      // Left for the next run.
    }
  }
  return deleted;
}
