import type { HomeSummaryResponse, MealStatus, MealView } from '@family-meal/shared';
import { MEAL_SLOT_LABELS } from '@family-meal/shared/constants';
import { wallClock } from '../../services/wall-clock';
import { mealTime, today } from '../meal/shared';

const STATUS_LABELS: Partial<Record<MealStatus, string>> = { pending_claim: '待认领', open: '点单中', locked: '已截单' };

export interface NextMealSummary {
  id: string;
  whenLabel: string;
  cookLabel: string;
  dishCount: number;
}

export interface CookMealRow {
  id: string;
  title: string;
  status: MealStatus;
  statusLabel: string;
}

export interface RejectedRow {
  id: string;
  mealId: string;
  dishName: string;
  mealLabel: string;
  reason: string;
}

export interface HomeSummary {
  next: NextMealSummary | null;
  cooking: CookMealRow[];
  rejected: RejectedRow[];
  dishCount: number;
}

function dayLabel(meal: MealView, timezone: string): string {
  const [, month, day] = meal.date.split('-').map(Number);
  return `${meal.date === today(timezone) ? '今天' : `${month}月${day}日`}${MEAL_SLOT_LABELS[meal.slot]}`;
}

/** The scheduled time for meals still ahead; the server records no actual serving time, so a served meal says so instead. */
function mealLabel(meal: MealView, timezone: string): string {
  return meal.status === 'served' ? `${dayLabel(meal, timezone)} · 已开饭` : `${dayLabel(meal, timezone)} ${mealTime(meal.expectedAt, timezone)}`;
}

/** Days since the household was created, counted in its own timezone; the creation day is day 1. */
export function daysTogether(createdAt: string, timezone: string): number {
  const dayNumber = (instant: number) => {
    const { year, month, day } = wallClock(instant, timezone);
    return Date.UTC(year, month - 1, day) / 86_400_000;
  };
  return dayNumber(Date.now()) - dayNumber(Date.parse(createdAt)) + 1;
}

/** Presents `GET /meals/home` for the home screen. */
export function presentHome(response: HomeSummaryResponse, timezone: string): HomeSummary {
  const { next } = response;
  return {
    next: next ? {
      id: next.id,
      whenLabel: `${mealLabel(next, timezone)} 开饭`,
      cookLabel: next.cookId ? `${next.cookNickname ?? '家庭成员'}掌勺` : '待认领',
      dishCount: next.dishCount,
    } : null,
    cooking: response.cooking.map(meal => ({
      id: meal.id, title: mealLabel(meal, timezone), status: meal.status, statusLabel: STATUS_LABELS[meal.status] ?? '',
    })),
    rejected: response.rejected.map(item => ({
      id: item.id,
      mealId: item.meal.id,
      dishName: item.dishName,
      mealLabel: mealLabel(item.meal, timezone),
      reason: item.rejectReason ?? '',
    })),
    dishCount: response.listedDishCount,
  };
}
