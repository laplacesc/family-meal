import { MEAL_SLOT_LABELS } from '@family-meal/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { households, memberships } from '../db/schema';
import type { Tx } from '../households/locking';
import { enqueueNotifications } from '../notifications/outbox';
import type { NotificationType } from '../notifications/outbox';
import { mealItemsKey } from './queries';
import type { MealRow } from './queries';
import { orderItems } from './schema';

/**
 * Display-ready values stored in the outbox. WeChat `date`/`time` keywords accept "2026年3月1日" and
 * "2026年3月1日 18:30"; `WECHAT_TEMPLATE_FIELDS` maps template keywords onto these names.
 */
function mealPayload(meal: Pick<MealRow, 'date' | 'slot' | 'expectedAt'>, timezone: string): Record<string, string> {
  const [year, month, day] = meal.date.split('-').map(Number);
  const date = `${year}年${month}月${day}日`;
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: timezone })
    .format(meal.expectedAt);
  const slot = MEAL_SLOT_LABELS[meal.slot];
  return { mealDate: date, mealSlot: slot, mealTime: `${date} ${time}`, mealName: `${month}月${day}日${slot}` };
}

export async function notifyMeal(
  tx: Tx,
  meal: MealRow,
  type: NotificationType,
  actorId: string | undefined,
  recipientIds: string[],
  data: Record<string, string> = {},
) {
  // Former members retain attribution in history but must not receive new household data.
  const recipients = recipientIds.filter(userId => userId !== actorId);
  if (!recipients.length) return;
  const active = await tx.select({ userId: memberships.userId, timezone: households.timezone }).from(memberships)
    .innerJoin(households, eq(households.id, memberships.householdId)).where(and(
      eq(memberships.householdId, meal.householdId), inArray(memberships.userId, recipients), isNull(memberships.leftAt),
    ));
  const first = active[0];
  if (!first) return;
  await enqueueNotifications(tx, {
    householdId: meal.householdId,
    mealId: meal.id,
    type,
    recipientIds: active.map(({ userId }) => userId),
    data: { ...mealPayload(meal, first.timezone), ...data },
  });
}

export async function ordererIds(tx: Tx, householdId: string, mealId: string): Promise<string[]> {
  const rows = await tx.selectDistinct({ id: orderItems.ordererId }).from(orderItems)
    .innerJoin(memberships, and(eq(memberships.householdId, orderItems.householdId), eq(memberships.userId, orderItems.ordererId)))
    .where(and(mealItemsKey(householdId, mealId), isNull(memberships.leftAt)));
  return rows.map(({ id }) => id);
}
