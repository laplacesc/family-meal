import { z } from 'zod';
import { MEAL_SLOTS } from './constants';
import type { MealSlot } from './constants';
import { pageQuerySchema } from './pagination';
import type { Page } from './pagination';

/** HH:mm in the household timezone. */
export const mealTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** A calendar day `YYYY-MM-DD` in the household timezone. */
export const mealDateSchema = z.iso.date();

/** POST /meals and POST /meals/open */
export const initiateMealBodySchema = z.object({
  date: mealDateSchema,
  slot: z.enum(MEAL_SLOTS),
  time: mealTimeSchema.optional(),
});

/** POST /meals/:id/claim */
export const claimMealBodySchema = z.object({
  time: mealTimeSchema.optional(),
});

/** PUT /meals/:id/time */
export const changeMealTimeBodySchema = z.object({
  time: mealTimeSchema,
});

/** POST /meals/:id/items */
export const addOrderItemBodySchema = z.object({
  dishId: z.uuid(),
  note: z.string().trim().min(1).max(200).optional(),
});

/** POST /meals/:id/items/:itemId/reject */
export const rejectOrderItemBodySchema = z.object({
  reason: z.string().trim().min(1).max(200),
});

/** POST /meals/:id/cancel */
export const cancelMealBodySchema = z.object({
  reason: z.string().trim().min(1).max(200),
});

export type MealStatus = 'pending_claim' | 'open' | 'locked' | 'served' | 'cancelled' | 'expired';
export type OrderItemStatus = 'submitted' | 'accepted' | 'rejected' | 'withdrawn' | 'completed' | 'void';

export interface MealView {
  id: string;
  date: string;
  slot: MealSlot;
  /** ISO 8601 */
  expectedAt: string;
  status: MealStatus;
  initiatorId: string;
  cookId: string | null;
  cookNickname: string | null;
  cancelReason: string | null;
}

export interface OrderItemView {
  id: string;
  dishId: string;
  dishName: string;
  /** Signed cover URL (position 0 image, visible to the caller); null when the dish has no visible cover. */
  coverUrl: string | null;
  ordererId: string;
  ordererNickname: string | null;
  note: string | null;
  status: OrderItemStatus;
  rejectReason: string | null;
}

export interface MealDetail extends MealView {
  items: OrderItemView[];
}

export interface PrepOrderLine {
  ordererId: string;
  ordererNickname: string | null;
  note: string | null;
}

export interface PrepLine {
  dishId: string;
  dishName: string;
  portions: number;
  orders: PrepOrderLine[];
}

export interface PrepList {
  meal: MealView;
  lines: PrepLine[];
}

/** GET /meals?cursor=&limit= */
export const mealListQuerySchema = pageQuerySchema;

export interface MealListResponse extends Page {
  /**
   * First page (no cursor): every non-terminal meal (pending_claim/open/locked) ascending by expected_at,
   * then up to `limit` terminal meals newest first. Later pages hold only further terminal meals.
   */
  meals: MealView[];
}

/** A rejected order of the caller's, with the meal it belonged to. */
export interface HomeRejectedItem {
  id: string;
  dishName: string;
  rejectReason: string | null;
  meal: MealView;
}

/**
 * GET /meals/home: what the home screen highlights for the caller, since subscription messages may not
 * arrive (design.md, risks). Every list is bounded by the server.
 */
export interface HomeSummaryResponse {
  /** The earliest non-terminal meal, with the number of distinct dishes currently ordered (submitted/accepted). */
  next: (MealView & { dishCount: number }) | null;
  /** Non-terminal meals the caller cooks, ascending by expected time; at most `HOME_LIST_LIMIT`. */
  cooking: MealView[];
  /**
   * The caller's rejected items on meals expected within the last `HOME_REJECTED_WINDOW_DAYS` days or later,
   * served ones included; cancelled and expired meals are left out. Newest meal first, at most `HOME_LIST_LIMIT`.
   */
  rejected: HomeRejectedItem[];
  /** Published, listed dishes: the menu every member can order from, the same number for everyone. */
  listedDishCount: number;
}
