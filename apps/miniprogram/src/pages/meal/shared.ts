import type { MealStatus, MealView, OrderItemStatus } from '@family-meal/shared';
import { SLOT_LABELS } from '../../services/format';

const statusLabels: Record<MealStatus, string> = {
  pending_claim: '待认领', open: '点单中', locked: '已截单', served: '已开饭', cancelled: '已取消', expired: '已过期',
};
export const itemStatusLabels: Record<OrderItemStatus, string | null> = {
  submitted: '待处理', accepted: '已接受', rejected: '已拒绝', withdrawn: '已撤回', completed: '已完成', void: null,
};

// Render wall-clock values in the household timezone, independent of the device's timezone.
function wallParts(instant: string | number, timezone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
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

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** `YYYY-MM-DD` → the pieces of the date block: day number, month, weekday. */
function dateParts(date: string) {
  const [year, month, day] = date.split('-').map(Number);
  if (!year || !month || !day) return { day: date, month: '', weekday: '' };
  return { day: String(day), month: `${month}月`, weekday: WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] };
}

export function presentMeal(meal: MealView, timezone: string) {
  const parts = dateParts(meal.date);
  return {
    ...meal,
    slotLabel: SLOT_LABELS[meal.slot],
    statusLabel: statusLabels[meal.status],
    timeLabel: mealTime(meal.expectedAt, timezone),
    cookLabel: meal.cookId ? `${meal.cookNickname ?? '家庭成员'}掌勺` : '厨师未定',
    dayLabel: parts.day,
    monthLabel: parts.month,
    weekdayLabel: parts.weekday,
  };
}
