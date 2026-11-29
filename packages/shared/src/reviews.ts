import { z } from 'zod';
import type { MealSlot } from './constants';

export const REVIEW_TEXT_MAX = 500;

/** POST /order-items/:id/review and PUT /reviews/:id. Blank text is stored as no text. */
export const reviewBodySchema = z.object({
  rating: z.number().int().min(1).max(5),
  text: z.string().trim().max(REVIEW_TEXT_MAX).optional(),
});
export type ReviewBody = z.input<typeof reviewBodySchema>;

/** POST → 201, PUT → 200, and the items of GET /dishes/:id/reviews → `{reviews: Review[]}` (newest first). */
export interface Review {
  id: string;
  dishId: string;
  orderItemId: string;
  author: { id: string; nickname: string | null };
  rating: number;
  text: string | null;
  /** The meal this portion was eaten at. */
  meal: { id: string; date: string; slot: MealSlot };
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601 */
  updatedAt: string;
}
