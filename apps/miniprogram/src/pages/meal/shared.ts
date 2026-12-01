import type { MealStatus, MealView, OrderItemStatus } from '@family-meal/shared';
import { MEAL_SLOT_LABELS } from '@family-meal/shared/constants';
import { wallClock } from '../../services/wall-clock';

const statusLabels: Record<MealStatus, string> = {
  pending_claim: '待认领', open: '点单中', locked: '已截单', served: '已开饭', cancelled: '已取消', expired: '已过期',
};
export const itemStatusLabels: Record<OrderItemStatus, string | null> = {
  submitted: '待处理', accepted: '已接受', rejected: '已拒绝', withdrawn: '已撤回', completed: '已完成', void: null,
};

const pad = (value: number) => String(value).padStart(2, '0');

export const today = (timezone: string) => {
  const { year, month, day } = wallClock(Date.now(), timezone);
  return `${year}-${pad(month)}-${pad(day)}`;
};
export const mealTime = (expectedAt: string, timezone: string) => {
  const { hour, minute } = wallClock(Date.parse(expectedAt), timezone);
  return `${pad(hour)}:${pad(minute)}`;
};

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** `YYYY-MM-DD` → the pieces of the date block: day number, month, weekday. */
function dateParts(date: string) {
  const [year, month, day] = date.split('-').map(Number);
  if (!year || !month || !day) return { day: date, month: '', weekday: '' };
  return { day: String(day), month: `${month}月`, weekday: WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] ?? '' };
}

/** A meal with the labels the meal pages render. */
export interface MealCard extends MealView {
  slotLabel: string;
  statusLabel: string;
  timeLabel: string;
  cookLabel: string;
  dayLabel: string;
  monthLabel: string;
  weekdayLabel: string;
}

export function presentMeal<T extends MealView>(meal: T, timezone: string): T & MealCard {
  const parts = dateParts(meal.date);
  return {
    ...meal,
    slotLabel: MEAL_SLOT_LABELS[meal.slot],
    statusLabel: statusLabels[meal.status],
    timeLabel: mealTime(meal.expectedAt, timezone),
    cookLabel: meal.cookId ? `${meal.cookNickname ?? '家庭成员'}掌勺` : '厨师未定',
    dayLabel: parts.day,
    monthLabel: parts.month,
    weekdayLabel: parts.weekday,
  };
}
