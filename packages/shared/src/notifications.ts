import { z } from 'zod';

export const NOTIFICATION_TYPES = [
  'order_rejected',
  'meal_time_changed',
  'meal_cancelled',
  'meal_served',
  'meal_claimed',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const subscriptionsBodySchema = z.object({
  accepted: z.array(z.enum(NOTIFICATION_TYPES)).max(NOTIFICATION_TYPES.length),
});

export type SubscriptionsBody = z.infer<typeof subscriptionsBodySchema>;
