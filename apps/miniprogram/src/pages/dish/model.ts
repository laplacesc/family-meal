import type { DishRating, DishRevisionStatus, DishStatus, MealSlot } from '@family-meal/shared';

export type DishSort = 'newest' | 'rating' | 'recentlyOrdered';

export const DISH_SORT_OPTIONS: ReadonlyArray<{ value: DishSort; label: string }> = [
  { value: 'newest', label: '最新' },
  { value: 'rating', label: '评分' },
  { value: 'recentlyOrdered', label: '最近点单' },
];

export const DISH_STATUS_TEXT: Record<DishStatus, string> = {
  listed: '已上架',
  unlisted: '已下架',
  pending: '审核中',
  blocked: '未通过审核',
};

const REVISION_STATUS_TEXT: Record<Exclude<DishRevisionStatus, 'approved'>, string> = {
  pending: '有修改审核中',
  blocked: '有修改被拦截',
};

/** "approved" never labels a draft revision; guard it so callers can pass any revision status. */
export function revisionStatusText(status: DishRevisionStatus): string {
  return status === 'approved' ? '' : REVISION_STATUS_TEXT[status];
}

const SLOT_TEXT: Record<MealSlot, string> = {
  breakfast: '早餐',
  lunch: '午餐',
  dinner: '晚餐',
};

export function formatSlot(slot: MealSlot): string {
  return SLOT_TEXT[slot];
}

/** `YYYY-MM-DD` → `11月29日`; returns the input unchanged when it is not a calendar date. */
export function formatDate(date: string): string {
  const [, month, day] = date.split('-');
  const m = Number(month);
  const d = Number(day);
  if (!m || !d) return date;
  return `${m}月${d}日`;
}

/** ISO 8601 timestamp → `11月29日`; returns the input unchanged when unparseable. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

export function ratingText(rating: DishRating | null): string {
  if (rating === null) return '暂无评价';
  return `${rating.average.toFixed(1)} 分 · ${rating.count} 条`;
}

export function stars(rating: number): string {
  const full = Math.round(rating);
  return '★'.repeat(full) + '☆'.repeat(Math.max(0, 5 - full));
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
