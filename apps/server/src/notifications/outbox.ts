import type { NotificationType } from '@family-meal/shared';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { Database } from '../db/client';
import { users } from '../db/schema';
import type { Tx } from '../households/locking';
import { WechatError } from '../providers/wechat';
import type { SubscribeSender } from '../providers/wechat';
import { notificationOutbox, subscriptionGrants } from './schema';
import { templateData } from './template-fields';
import type { TemplateFields } from './template-fields';

export type { NotificationType } from '@family-meal/shared';

/** Transactions that enqueued at least one notification; weak, so finished transactions are collected. */
const enqueuedIn = new WeakSet<Tx>();

/** True when `tx` enqueued notifications; check after commit to decide whether to send right away. */
export const hasEnqueued = (tx: Tx) => enqueuedIn.has(tx);

export async function enqueueNotifications(tx: Tx, input: {
  householdId: string;
  mealId: string;
  type: NotificationType;
  recipientIds: string[];
  data: Record<string, string>;
}): Promise<void> {
  const { householdId, mealId, type, recipientIds, data } = input;
  if (recipientIds.length === 0) return;
  const pagePath = `pages/meal/detail?id=${encodeURIComponent(mealId)}&householdId=${encodeURIComponent(householdId)}`;
  await tx.insert(notificationOutbox).values([...new Set(recipientIds)].map(userId => ({
    userId,
    householdId,
    mealId,
    templateType: type,
    payload: data,
    pagePath,
  })));
  enqueuedIn.add(tx);
}

const MAX_ATTEMPTS = 3;
/** Messages handled per scheduler tick; the rest wait for the next minute. */
export const OUTBOX_BATCH_SIZE = 100;

/** Runs under the scheduler's advisory lock; a pending message is tried once per tick. */
export async function sendOutboxJob({ db, sender, templates, fields, now }: {
  db: Database;
  sender: SubscribeSender;
  templates: Record<NotificationType, string>;
  fields: TemplateFields;
  now: Date;
}): Promise<void> {
  const rows = await db.select({ message: notificationOutbox, openid: users.openid })
    .from(notificationOutbox)
    .innerJoin(users, eq(users.id, notificationOutbox.userId))
    .where(eq(notificationOutbox.status, 'pending'))
    .orderBy(asc(notificationOutbox.id))
    .limit(OUTBOX_BATCH_SIZE);

  for (const { message, openid } of rows) {
    const row = eq(notificationOutbox.id, message.id);
    const templateId = templates[message.templateType];
    const grant = and(eq(subscriptionGrants.userId, message.userId), eq(subscriptionGrants.templateId, templateId));
    if (!message.grantReserved) {
      const reserved = await db.transaction(async tx => {
        const [debited] = await tx.update(subscriptionGrants)
          .set({ remaining: sql`${subscriptionGrants.remaining} - 1` })
          .where(and(grant, gt(subscriptionGrants.remaining, 0)));
        if (debited.affectedRows === 0) {
          await tx.update(notificationOutbox).set({ status: 'skipped', processedAt: now }).where(row);
          return false;
        }
        await tx.update(notificationOutbox).set({ grantReserved: true }).where(row);
        return true;
      });
      if (!reserved) continue;
    }

    let result: 'sent' | 'refused';
    try {
      result = await sender.send({
        openid,
        templateId,
        page: message.pagePath,
        data: templateData(fields[message.templateType], message.payload),
      });
    } catch (error) {
      if (error instanceof WechatError && error.retryable) {
        const attempts = message.attempts + 1;
        await db.update(notificationOutbox).set(attempts < MAX_ATTEMPTS
          ? { attempts }
          : { attempts, status: 'failed', processedAt: now }).where(row);
      } else {
        await db.update(notificationOutbox).set({ status: 'failed', processedAt: now }).where(row);
      }
      continue;
    }

    if (result === 'refused') {
      await db.transaction(async tx => {
        await tx.update(subscriptionGrants).set({ remaining: 0 }).where(grant);
        await tx.update(notificationOutbox).set({ status: 'skipped', processedAt: now }).where(row);
      });
    } else {
      await db.update(notificationOutbox).set({ status: 'sent', processedAt: now }).where(row);
    }
  }
}
