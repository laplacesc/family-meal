import type { DISH_SORTS, DishRating, DishRevisionStatus, DishStatus } from '@family-meal/shared';

export type DishSort = (typeof DISH_SORTS)[number];

export const DISH_SORT_OPTIONS = [
  { value: 'recentlyOrdered', label: '最近常点' },
  { value: 'rating', label: '评分最高' },
  { value: 'newest', label: '最新上架' },
] as const satisfies ReadonlyArray<{ value: DishSort; label: string }>;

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

/** Compare local calendar days, rather than elapsed 24-hour periods. */
export function orderRecencyFormatter(timezone: string, now = Date.now()) {
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const calendarDay = (instant: number) => {
    let year = 0, month = 0, day = 0;
    for (const part of format.formatToParts(instant)) {
      if (part.type === 'year') year = Number(part.value);
      else if (part.type === 'month') month = Number(part.value);
      else if (part.type === 'day') day = Number(part.value);
    }
    return Date.UTC(year, month - 1, day) / 86_400_000;
  };
  const today = calendarDay(now);
  return (iso: string | null): string => {
    if (iso === null) return '';
    const days = today - calendarDay(Date.parse(iso));
    return days <= 0 ? '今天点过' : `${days} 天前点过`;
  };
}

/** Only `average` is highlighted; an unrated dish shows the caption alone. */
export interface RatingSummary {
  average: string;
  caption: string;
}

export function ratingSummary(rating: DishRating | null): RatingSummary {
  return rating === null
    ? { average: '', caption: '暂无评价' }
    : { average: rating.average.toFixed(1), caption: ` · ${rating.count} 条评价` };
}

export function stars(rating: number): string {
  const full = Math.round(rating);
  return '★'.repeat(full) + '☆'.repeat(Math.max(0, 5 - full));
}
