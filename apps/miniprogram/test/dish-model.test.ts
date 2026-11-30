import { describe, expect, it } from 'vitest';
import { DISH_SORT_OPTIONS, orderRecencyFormatter, ratingSummary } from '../src/pages/dish/model';

describe('dish list presentation', () => {
  it('offers the sorts in design order, most recently ordered first', () => {
    expect(DISH_SORT_OPTIONS).toEqual([
      { value: 'recentlyOrdered', label: '最近常点' },
      { value: 'rating', label: '评分最高' },
      { value: 'newest', label: '最新上架' },
    ]);
  });

  it('counts calendar days in the household timezone, not elapsed hours', () => {
    // 2026-12-01 00:30 in Shanghai.
    const recency = orderRecencyFormatter('Asia/Shanghai', Date.parse('2026-11-30T16:30:00Z'));
    expect(recency('2026-11-30T16:10:00Z')).toBe('今天点过');
    expect(recency('2026-11-30T15:59:00Z')).toBe('1 天前点过');
    expect(recency('2026-11-27T20:00:00Z')).toBe('3 天前点过');
    expect(recency(null)).toBe('');
  });

  it('separates the average from the review count, and keeps the unrated text', () => {
    expect(ratingSummary({ average: 4.8, count: 12 })).toEqual({ average: '4.8', caption: ' · 12 条评价' });
    expect(ratingSummary({ average: 5, count: 1 })).toEqual({ average: '5.0', caption: ' · 1 条评价' });
    expect(ratingSummary(null)).toEqual({ average: '', caption: '暂无评价' });
  });
});
