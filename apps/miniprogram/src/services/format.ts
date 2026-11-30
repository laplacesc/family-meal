import type { MealSlot } from '@family-meal/shared';

export const SLOT_LABELS: Record<MealSlot, string> = { breakfast: '早餐', lunch: '午餐', dinner: '晚餐' };

/** API and network errors carry a user-facing message; anything else gets the caller's fallback. */
export function errorMessage(error: unknown, fallback = '操作失败，请重试'): string {
  return error instanceof Error && error.message !== '' ? error.message : fallback;
}
