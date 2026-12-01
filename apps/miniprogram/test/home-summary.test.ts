import type { MealView } from '@family-meal/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daysTogether, presentHome } from '../src/pages/index/summary';

const meal = (patch: Partial<MealView>): MealView => ({
  id: 'm', date: '2026-12-01', slot: 'dinner', expectedAt: '2026-12-01T10:30:00Z', status: 'open',
  initiatorId: 'me', cookId: null, cookNickname: null, cancelReason: null, ...patch,
});

describe('home summary', () => {
  // 2026-11-30 noon in Asia/Shanghai, so the fixture meals are tomorrow and later.
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-11-30T04:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('counts household days in the household timezone, starting at day 1', () => {
    // Created 2026-11-29 23:30 in Shanghai; "now" is 2026-11-30 noon there.
    expect(daysTogether('2026-11-29T15:30:00Z', 'Asia/Shanghai')).toBe(2);
    expect(daysTogether('2026-11-29T16:30:00Z', 'Asia/Shanghai')).toBe(1);
  });

  it('labels the next meal, my cooking meals and rejections, without passing a served meal off as its serving time', () => {
    const summary = presentHome({
      next: { ...meal({ id: 'a', cookId: 'mom', cookNickname: '妈妈' }), dishCount: 3 },
      cooking: [meal({ id: 'b', status: 'locked', cookId: 'me', date: '2026-12-02', expectedAt: '2026-12-02T10:30:00Z' })],
      rejected: [
        { id: 'z', dishName: '红烧肉', rejectReason: '没买到肉', meal: meal({ id: 'c', status: 'served', cookId: 'mom' }) },
        { id: 'y', dishName: '鱼', rejectReason: null, meal: meal({ id: 'a' }) },
      ],
      listedDishCount: 42,
    }, 'Asia/Shanghai');

    expect(summary.next).toEqual({ id: 'a', whenLabel: '12月1日晚饭 18:30 开饭', cookLabel: '妈妈掌勺', dishCount: 3 });
    expect(summary.cooking).toEqual([{ id: 'b', title: '12月2日晚饭 18:30', status: 'locked', statusLabel: '已截单' }]);
    expect(summary.rejected).toEqual([
      { id: 'z', mealId: 'c', dishName: '红烧肉', mealLabel: '12月1日晚饭 · 已开饭', reason: '没买到肉' },
      { id: 'y', mealId: 'a', dishName: '鱼', mealLabel: '12月1日晚饭 18:30', reason: '' },
    ]);
    expect(summary.dishCount).toBe(42);
  });

  it('marks an unclaimed next meal as waiting for a cook', () => {
    const summary = presentHome({ next: { ...meal({ status: 'pending_claim' }), dishCount: 0 }, cooking: [], rejected: [], listedDishCount: 0 }, 'Asia/Shanghai');
    expect(summary.next?.cookLabel).toBe('待认领');
  });
});
