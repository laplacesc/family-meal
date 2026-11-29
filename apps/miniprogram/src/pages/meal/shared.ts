import type { MealSlot, MealStatus, MealView, OrderItemStatus } from '@family-meal/shared';

export const slotLabels: Record<MealSlot, string> = { breakfast: '早餐', lunch: '午餐', dinner: '晚餐' };
const statusLabels: Record<MealStatus, string> = {
  pending_claim: '待认领', open: '点单中', locked: '已截单', served: '已开饭', cancelled: '已取消', expired: '已过期',
};
export const itemStatusLabels: Record<OrderItemStatus, string> = {
  submitted: '待处理', accepted: '已接受', rejected: '已拒绝', withdrawn: '已撤回', completed: '已完成', void: '已作废',
};

// Render wall-clock values in the household timezone, independent of the device's timezone.
function wallParts(instant: string | number, timezone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(instant));
  return Object.fromEntries(parts.map((part): [string, string] => [part.type, part.value]));
}

export const today = (timezone: string) => {
  const parts = wallParts(Date.now(), timezone);
  return `${parts.year}-${parts.month}-${parts.day}`;
};
export const mealTime = (expectedAt: string, timezone: string) => {
  const parts = wallParts(expectedAt, timezone);
  return `${parts.hour}:${parts.minute}`;
};

export function presentMeal(meal: MealView, timezone: string) {
  return {
    ...meal,
    slotLabel: slotLabels[meal.slot],
    statusLabel: statusLabels[meal.status],
    timeLabel: mealTime(meal.expectedAt, timezone),
    cookLabel: meal.cookId ? (meal.cookNickname ?? '家庭成员') : '还没有负责厨师',
  };
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
