import type { NotificationType } from '@family-meal/shared';
import { z } from 'zod';

/** Values every meal notification carries; see `mealPayload`. */
const MEAL_FIELDS = ['mealDate', 'mealSlot', 'mealTime', 'mealName'] as const;

/** Payload fields each notification type can feed into its template. */
const NOTIFICATION_FIELDS: Record<NotificationType, readonly string[]> = {
  order_rejected: [...MEAL_FIELDS, 'dishName', 'reason'],
  meal_time_changed: MEAL_FIELDS,
  meal_cancelled: [...MEAL_FIELDS, 'reason'],
  meal_served: MEAL_FIELDS,
  meal_claimed: MEAL_FIELDS,
};

/** Template keyword → payload field, e.g. `{ thing1: 'dishName', time2: 'mealTime' }`. */
export type TemplateFields = Record<NotificationType, Record<string, string>>;

const KEYWORD = /^(thing|time|date|phrase)\d+$/;

const fieldsOf = (type: NotificationType) =>
  z.record(z.string().regex(KEYWORD), z.enum(NOTIFICATION_FIELDS[type]))
    .refine(fields => {
      const entries = Object.entries(fields);
      if (!entries.length) return false;
      const sources = Object.values(fields);
      if (type === 'order_rejected' && !(sources.includes('dishName') && sources.includes('reason'))) return false;
      if (type === 'meal_time_changed' && !sources.includes('mealTime')) return false;
      return entries.every(([keyword, source]) => {
        if (keyword.startsWith('time')) return source === 'mealTime';
        if (keyword.startsWith('date')) return source === 'mealDate';
        if (keyword.startsWith('phrase')) return source === 'mealSlot';
        return true;
      });
    });
const fieldsSchema = z.object({
  order_rejected: fieldsOf('order_rejected'),
  meal_time_changed: fieldsOf('meal_time_changed'),
  meal_cancelled: fieldsOf('meal_cancelled'),
  meal_served: fieldsOf('meal_served'),
  meal_claimed: fieldsOf('meal_claimed'),
} satisfies Record<NotificationType, unknown>).strict();

/** Parses `WECHAT_TEMPLATE_FIELDS`; throws a message naming only the offending keys. */
export function parseTemplateFields(json: string): TemplateFields {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('WECHAT_TEMPLATE_FIELDS 不是合法 JSON');
  }
  const result = fieldsSchema.safeParse(raw);
  if (!result.success) {
    const paths = [...new Set(result.error.issues.map(issue => issue.path.join('.') || '(root)'))];
    throw new Error('WECHAT_TEMPLATE_FIELDS 无效：' + paths.join(', '));
  }
  return result.data;
}

export function templateData(fields: Record<string, string>, payload: Record<string, string>): Record<string, { value: string }> {
  return Object.fromEntries(Object.entries(fields).map(([keyword, source]) => {
    const value = payload[source];
    if (value === undefined) throw new Error(`Missing notification field: ${source}`);
    if (!keyword.startsWith('thing')) return [keyword, { value }];
    const chars = [...value];
    return [keyword, { value: chars.length > 20 ? chars.slice(0, 19).join('') + '…' : value }];
  }));
}
